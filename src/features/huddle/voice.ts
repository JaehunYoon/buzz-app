import { MESSAGE_SOURCE_TAG } from "../relay/contracts";
import { tag } from "../relay/events";
import { threadReference } from "../relay/thread-reference";
import { createPcmSender } from "./sender";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
  AgentVoiceConnection,
} from "../agents/service";
import { relayOrigin } from "../communities/destination";
import type { RelayData } from "../relay/service";
import type { HuddleBridge, HuddleDestination } from "./bridge";
import type { Huddles } from "./service";

type Seat = {
  call: string;
  agent: Agent;
  voice: RegisteredAgentType["voice"];
  route: string;
  stop(): Promise<void>;
  input(samples: number[], source?: string): void;
};

/** A local call or verified owner participation on another device supplies the call.
 * Membership is the room's signed roster; parent membership never seats an agent. */
export function createHuddleVoices(
  huddles: Pick<
    Huddles,
    "snapshot" | "subscribe" | "voiceListening" | "voiceThinking"
  > &
    Partial<
      Pick<
        Huddles,
        "openLocalPlayout"
        | "subscribeLocalMicrophone"
        | "trackVoiceTranscript"
        | "transcriptionSignal"
      >
    > & {
      voiceAgent?(): string | undefined;
      endedByOwner?(call: string): boolean;
    },
  agents: Pick<Agents, "snapshot" | "subscribe" | "types" | "reserveVoice">,
  relay: RelayData,
  bridge: HuddleBridge,
  report: (call: string, error: string) => void,
) {
  const seats = new Map<string, Seat>();
  let session = relay.snapshot().session;
  let offMembers = session.channels.subscribeList(sync);
  let disposed = false;
  let resolution: { call: string; ready: boolean } | undefined;
  function open(
    agent: Agent,
    voice: NonNullable<RegisteredAgentType["voice"]>,
    call: string,
    destination: HuddleDestination,
    room: string,
    transcriptDestination:
      | NonNullable<ReturnType<Huddles["snapshot"]>["transcriptDestination"]>
      | undefined,
    transcription: "off" | "room" | undefined,
    route: string,
    legacyDestination: ReturnType<Huddles["snapshot"]>["transcriptDestination"],
    launchConversation: ReturnType<Huddles["snapshot"]>["launchConversation"],
  ): Seat {
    const id = crypto.randomUUID();
    const callSession = session;
    const remoteCall = huddles.voiceAgent?.() === agent.pubkey;
    let ownerPresent = false;
    let singleOwnerDevice = false;
    let ownerLeft = false;
    const abort = new AbortController();
    let connection: AgentVoiceConnection | undefined;
    let stopLocalMicrophone: (() => void) | undefined;
    let opening: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    let starting: Promise<void> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let release: (() => void) | undefined;
    let localPlayout: ReturnType<Huddles["openLocalPlayout"]>;
    const fail = (error?: unknown) => {
      if (abort.signal.aborted) return;
      void stop();
      report(
        call,
        `${agent.name}: ${error instanceof Error ? error.message : error || "Voice disconnected"}. Leave and rejoin the Huddle to retry.`,
      );
    };
    const sender = createPcmSender(
      (samples) => bridge.send(id, samples),
      abort.signal,
      fail,
    );
    function input(samples: number[], source?: string) {
      if (abort.signal.aborted) return;
      try {
        if (source) connection?.input(samples, source);
        else connection?.input(samples);
      } catch (error) {
        fail(error);
      }
    }
    function stop() {
      if (closing) return closing;
      abort.abort();
      localPlayout?.close();
      stopLocalMicrophone?.();
      clearInterval(heartbeat);
      release?.();
      closing = Promise.allSettled([
        starting,
        Promise.resolve().then(() => connection?.close()),
        Promise.resolve(opening)
          .catch(() => {})
          .then(() => opening && bridge.close(id)),
      ]).then((results) => {
        for (const result of results)
          if (result.status === "rejected")
            report(call, `${agent.name}: ${String(result.reason)}`);
      });
      // Publishing re-enters sync: closing must already guard stop().
      huddles.voiceListening(call, agent.pubkey, false);
      huddles.voiceThinking(call, agent.pubkey, false);
      return closing;
    }
    // Start in a microtask so the seat is recorded before callbacks can re-enter sync.
    starting = Promise.resolve()
      .then(async () => {
        if (abort.signal.aborted) return;
        // Counted before the bridge opens, so a restart can't retire it then.
        release = agents.reserveVoice(agent.key);
        opening = bridge.open(
          id,
          destination,
          room,
          (event) => {
            if (abort.signal.aborted) return;
            if (event.type === "ended") {
              if (event.error) fail(event.error);
              else {
                ownerLeft = remoteCall && ownerPresent;
                void stop();
              }
              return;
            }
            if (event.type === "participants" || event.type === "connected") {
              if (!event.participants.includes(agent.owner)) {
                ownerLeft = remoteCall && ownerPresent;
                return void stop();
              }
              ownerPresent = true;
              // Native rosters retain one entry per device. The audio bridge
              // mixes relay frames by pubkey before emitting them to this seat.
              singleOwnerDevice =
                event.participants.indexOf(agent.owner) ===
                event.participants.lastIndexOf(agent.owner);
            }
            // Defense in depth; privacy tests count at the native decode site.
            if (
              event.type === "audio" &&
              event.peer === agent.owner &&
              (!singleOwnerDevice ||
                !stopLocalMicrophone ||
                huddles.snapshot().routing?.directAudio === false)
            )
              input(event.samples);
          },
          agent.pubkey,
        );
        await opening;
        if (abort.signal.aborted) return;
        localPlayout = huddles.openLocalPlayout?.(call, agent.pubkey);
        heartbeat = setInterval(() => {
          void bridge.touch(id).catch(fail);
        }, 5000);
        const participantKeys = () => {
          const current = huddles.snapshot();
          return current.id === call
            ? current.participants.filter((key) => key !== agent.pubkey)
            : [];
        };
        const profiles = callSession.profiles;
        const requested = new Set<string>();
        const loadNames = () => {
          const missing = participantKeys().filter(
            (key) => !profiles.snapshot().has(key) && !requested.has(key),
          );
          for (const key of missing) requested.add(key);
          if (missing.length)
            void profiles.ensure(missing, "background").catch(() => {});
        };
        loadNames();
        // Goose’s voice tools still use a channel-level destination.
        const workDestination =
          transcriptDestination?.root && agent.type === "buzz.goose/goose"
            ? undefined
            : (transcriptDestination ?? legacyDestination);
        const conversation = workDestination
          ? {
              channelId: workDestination.channelId,
              ...(workDestination.root && { root: workDestination.root }),
              ...(workDestination.parentId &&
                workDestination.parentId !== workDestination.root && {
                  parentId: workDestination.parentId,
                }),
            }
          : { channelId: room };
        // On a card join, verified metadata can supply the launch thread
        // before the local Huddle snapshot has finished updating.
        const launchRoot =
          launchConversation?.root ??
          (transcriptDestination?.root !== transcriptDestination?.parentId
            ? transcriptDestination?.root
            : undefined);
        const opened = await voice({
          agent,
          conversation,
          ...(launchConversation &&
            launchConversation.channelId === conversation.channelId && {
              launchConversation: {
                channelId: launchConversation.channelId,
                ...(launchRoot && { root: launchRoot }),
              },
            }),
          subscribeTypedMessages(listener) {
            const seen = new Set<string>();
            return callSession.subscribeLive(({ events }) => {
              for (const event of events) {
                if (
                  abort.signal.aborted ||
                  huddles.snapshot().id !== call ||
                  event.kind !== 9 ||
                  event.pubkey !== agent.owner ||
                  tag(event, "h") !== conversation.channelId ||
                  threadReference(event)?.rootId !== conversation.root ||
                  !event.content.trim() ||
                  seen.has(event.id)
                )
                  continue;
                const source = tag(event, MESSAGE_SOURCE_TAG);
                if (source !== undefined && source !== "typed") continue;
                seen.add(event.id);
                listener({
                  id: event.id,
                  speaker:
                    profiles.snapshot().get(event.pubkey)?.name ||
                    "Unnamed speaker",
                  text: event.content,
                });
              }
            });
          },
          participants: {
            snapshot: () => {
              const people = profiles.snapshot();
              const running = agents.snapshot().running;
              return participantKeys().map(
                (key) =>
                  running.find((other) => other.pubkey === key)?.name ||
                  people.get(key)?.name ||
                  "Unnamed participant",
              );
            },
            subscribe: (listener) => {
              const stopProfiles = profiles.subscribe(listener);
              const stopHuddle = huddles.subscribe(() => {
                loadNames();
                listener();
              });
              return () => {
                stopProfiles();
                stopHuddle();
              };
            },
          },
          ...(huddles.trackVoiceTranscript && {
            trackTranscriptFinal: (final) =>
              huddles.trackVoiceTranscript?.(call, final),
          }),
          ownerTranscriptDisabled: true,
          ...(!remoteCall &&
            huddles.transcriptionSignal && {
              transcriptionSignal: () => huddles.transcriptionSignal?.(call),
            }),
          ...(transcription === "off" && { transcriptDisabled: true }),
          ...(transcriptDestination && {
            transcriptDestination:
              transcription === "room"
                ? { channelId: room }
                : transcriptDestination,
            streamTranscript: () =>
              huddles.snapshot().routing?.liveTranscript === true,
          }),
          ...((transcriptDestination || legacyDestination) && {
            resumeOnClose: () => {
              const current = huddles.snapshot();
              const relayState = relay.snapshot();
              return (
                ((current.id === call && current.cleanHangup === true) ||
                  (remoteCall &&
                    (ownerLeft || huddles.endedByOwner?.(call) === true))) &&
                relayState.session === callSession &&
                relayState.scope === destination.scope &&
                relayState.status === "ready"
              );
            },
          }),
          signal: abort.signal,
          ended: fail,
          thinking: (active) => {
            if (!abort.signal.aborted)
              huddles.voiceThinking(call, agent.pubkey, active);
          },
          output: (samples) => {
            if (abort.signal.aborted) return Promise.resolve();
            // The owner's local copy avoids the relay round trip. The relay
            // still carries the same frames to every other device in the room.
            localPlayout?.play(samples);
            const current = huddles.snapshot();
            if (
              agent.type === "buzz.codex/codex" &&
              !remoteCall &&
              current.id === call &&
              current.phase === "connected" &&
              current.routing?.agentCrossTalk === true &&
              current.participants.includes(agent.pubkey) &&
              current.listening?.includes(agent.pubkey)
            )
              for (const seat of seats.values())
                if (
                  seat.agent.pubkey !== agent.pubkey &&
                  seat.agent.type === agent.type &&
                  seat.call === call &&
                  current.participants.includes(seat.agent.pubkey)
                )
                  seat.input(samples, agent.pubkey);
            return sender.send(samples);
          },
        });
        if (abort.signal.aborted) await opened.close();
        else {
          connection = opened;
          stopLocalMicrophone = huddles.subscribeLocalMicrophone?.(
            call,
            (samples) => {
              if (singleOwnerDevice) input(samples);
            },
          );
          huddles.voiceListening(call, agent.pubkey, true);
        }
      })
      .catch(fail);
    return {
      call,
      agent,
      voice,
      route,
      stop,
      input,
    };
  }
  function sync() {
    if (disposed) return;
    const current = relay.snapshot();
    if (session !== current.session) {
      offMembers();
      session = current.session;
      resolution = undefined;
      offMembers = session.channels.subscribeList(sync);
    }
    const call = huddles.snapshot();
    const destination = call.destination;
    const room = call.room;
    const types = agents.types();
    const connected =
      bridge.available &&
      call.phase === "connected" &&
      call.id &&
      room &&
      destination &&
      current.status === "ready" &&
      !current.cached &&
      current.scope === destination.scope &&
      current.viewer === destination.viewer &&
      call.participants.includes(destination.viewer);
    if (!connected || resolution?.call !== call.id) resolution = undefined;
    const candidates =
      connected && agents.snapshot().status === "ready"
        ? agents
            .snapshot()
            .running.filter(
              (agent) =>
                (!huddles.voiceAgent?.() ||
                  agent.pubkey === huddles.voiceAgent()) &&
                agent.place === "here" &&
                agent.owner === destination.viewer &&
                relayOrigin(agent.relay) ===
                  relayOrigin(destination.relayUrl) &&
                types.some(
                  (type) =>
                    type.key === agent.type &&
                    type.voice &&
                    (type.voiceReady?.() ?? true),
                ),
            )
        : [];
    if (connected && candidates.length && !resolution) {
      const pending = { call: call.id, ready: false };
      resolution = pending;
      // Resolve only for voice candidates. A failure leaves seats closed and
      // retries on the next notification, never from the rejection itself.
      void session.channels.resolve?.([room], { consistency: "strong" }).then(
        () => {
          if (resolution !== pending) return;
          pending.ready = true;
          sync();
        },
        () => {
          if (resolution === pending) resolution = undefined;
        },
      );
    }
    // relay/discovery.ts projects members from verified relay-authored 39002 p tags.
    const channel = room ? session.channels.get?.(room) : undefined;
    const available =
      connected &&
      (!session.channels.resolve || resolution?.ready) &&
      channel &&
      !channel.pending &&
      !channel.cached &&
      !channel.archived &&
      !channel.readOnly &&
      (!huddles.voiceAgent?.() ||
        (channel.huddle === true &&
          channel.parentChannelId === destination?.channelId));
    const parentId = channel?.parentChannelId;
    const proof =
      channel?.huddle === true &&
      parentId !== undefined &&
      parentId === destination?.channelId;
    const transcriptDestination = proof ? channel.huddleTranscript : undefined;
    // Older creation receipts establish the parent but do not authorize transcripts.
    const transcription =
      proof && transcriptDestination ? channel.huddleTranscription : "off";
    const parent = proof ? session.channels.get?.(parentId) : undefined;
    const legacyDestination = (agent: Agent) =>
      proof &&
      !transcriptDestination &&
      channel.huddleTranscription === undefined &&
      agent.type === "buzz.codex/codex" &&
      parent &&
      !parent.archived &&
      !parent.cached &&
      parent.members?.includes(agent.pubkey) &&
      parent.members.includes(agent.owner)
        ? {
            channelId: parentId,
            ...(call.launchConversation?.channelId === parentId &&
              call.launchConversation.root && {
                root: call.launchConversation.root,
              }),
          }
        : undefined;
    const routeFor = (legacy: ReturnType<typeof legacyDestination>) =>
      JSON.stringify([
        transcription,
        transcriptDestination?.channelId ?? legacy?.channelId,
        transcriptDestination?.root ?? legacy?.root,
        transcriptDestination?.parentId,
      ]);
    const running = available
      ? candidates.filter(
          (agent) =>
            channel.members?.includes(agent.pubkey) &&
            (!transcriptDestination ||
              (parent?.members?.includes(agent.pubkey) &&
                !parent.archived &&
                !parent.cached)),
        )
      : [];
    for (const [key, seat] of seats) {
      const agent = running.find((agent) => agent.pubkey === key);
      if (
        !agent ||
        seat.call !== call.id ||
        seat.route !== routeFor(legacyDestination(agent)) ||
        agent.key !== seat.agent.key ||
        agent.protectionRevision !== seat.agent.protectionRevision ||
        types.find((type) => type.key === agent.type)?.voice !== seat.voice
      ) {
        // Keep closing seats reserved: native permits only one connection per agent.
        void seat.stop().then(() => {
          if (seats.get(key) !== seat) return;
          seats.delete(key);
          sync();
        });
      }
    }
    if (!available) return;
    for (const agent of running) {
      const voice = types.find((type) => type.key === agent.type)?.voice;
      if (voice && !seats.has(agent.pubkey)) {
        const legacy = legacyDestination(agent);
        seats.set(
          agent.pubkey,
          open(
            agent,
            voice,
            call.id,
            destination,
            room,
            transcriptDestination,
            transcription,
            routeFor(legacy),
            legacy,
            call.launchConversation,
          ),
        );
      }
    }
  }
  const stops = [
    huddles.subscribe(sync),
    agents.subscribe(sync),
    relay.subscribe(sync),
  ];
  sync();
  return async () => {
    disposed = true;
    offMembers();
    for (const stop of stops) stop();
    await Promise.all([...seats.values()].map((seat) => seat.stop()));
    seats.clear();
  };
}
