import { addChannelMember } from "../channel-members/members";
import { endLastHumanHuddle } from "./ending";
import { startHostedHuddleTranscript } from "./hosted-transcript";
import type { Speech } from "../speech/service";
import { createPcmSender } from "./sender";
import { viewerMember } from "../relay/membership";
import type { ChannelSummary } from "../relay/contracts";
import type { AudioSettingsState } from "./audio-settings";
import { createHuddleRequests } from "./requests";
import { discoverHuddles, readHuddleDiscovery } from "./discovery";
import { huddleLifecycleBody, huddleRoom } from "./lifecycle";
import type { RelayData, RelaySnapshot } from "../relay/service";
import {
  huddleCreatesCard,
  type HuddleBridge,
  type HuddleDestination,
  type HuddleTranscription,
  type HuddleUpdate,
} from "./bridge";
import type { HuddleAudio, OpenHuddleAudio } from "./audio";
import type { Context } from "@deepseek-ai/cordis";

export type HuddleRoutingOption = "liveTranscript";
type HuddleRouting = Record<HuddleRoutingOption, boolean>;

export type HuddleSnapshot = Readonly<{
  id?: string;
  level?: number;
  audioSettings?: AudioSettingsState;
  routing?: HuddleRouting;
  speakers?: Readonly<Record<string, number>>;
  requester?: string;
  phase: "idle" | "incoming" | "connecting" | "connected" | "leaving" | "error";
  destination?: HuddleDestination;
  launchConversation?: Readonly<{ channelId: string; root?: string }>;
  room?: string;
  transcriptDestination?: ChannelSummary["huddleTranscript"];
  muted: boolean;
  transcriptionEnabled?: boolean;
  transcriptionAvailable?: boolean;
  participants: readonly string[];
  listening?: readonly string[];
  thinking?: readonly string[];
  error?: string;
  transcriptError?: string;
  cleanHangup?: true;
}>;
type TranscriptDestination = NonNullable<ChannelSummary["huddleTranscript"]>;
export type HuddleJoinTranscription = Readonly<{
  mode: Exclude<HuddleTranscription, "off">;
  destination: TranscriptDestination;
  defaultOn?: boolean;
}>;

function joinTranscription(
  room: string,
  channel: ChannelSummary | undefined,
  parent: string,
): HuddleJoinTranscription | undefined {
  if (
    !channel?.huddle ||
    channel.cached ||
    channel.parentChannelId !== parent ||
    !channel.huddleTranscript
  )
    return;
  return channel.huddleTranscription === "room"
    ? { mode: "room", destination: { channelId: room }, defaultOn: true }
    : {
        mode: "origin",
        destination: channel.huddleTranscript,
        defaultOn: channel.huddleTranscription !== "off",
      };
}
type Attempt = {
  id: string;
  connection: RelaySnapshot;
  abort: AbortController;
  transcriptAbort: AbortController;
  setTranscription?: (enabled: boolean) => void;
  finishingTranscript?: true;
  drainingRoster?: true;
  finalTranscriptError?: string;
  voiceTranscripts?: Set<Promise<void>>;
  audio?: HuddleAudio;
  hostedTranscript?: ReturnType<typeof startHostedHuddleTranscript>;
  opening?: Promise<void>;
  admissions?: readonly string[];
  heartbeat?: ReturnType<typeof setInterval>;
  stopAccess?: () => void;
  stopAudioSettings?: () => void;
  sender: ReturnType<typeof createPcmSender>;
};
const idle: HuddleSnapshot = { phase: "idle", muted: false, participants: [] };
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Call lifetime belongs to the plugin activation, never to its mounted panel. */
export function createHuddles(
  relay: RelayData,
  bridge: HuddleBridge,
  openAudio: OpenHuddleAudio,
  dmAgent?: (
    connection: RelaySnapshot,
    destination: HuddleDestination,
  ) => string | readonly string[] | undefined,
  speech?: Speech,
) {
  const canTranscribe = () => {
    const status = speech?.status();
    return (
      status !== undefined &&
      status !== "unavailable" &&
      status !== "needs-setup"
    );
  };
  const routing: HuddleRouting = {
    liveTranscript: true,
  };
  for (const option of Object.keys(routing) as HuddleRoutingOption[]) {
    try {
      routing[option] = localStorage.getItem(`buzz.huddle.${option}`) !== "off";
    } catch {
      // A call can still run when browser storage is unavailable.
    }
  }
  let snapshot: HuddleSnapshot = { ...idle, routing: { ...routing } };
  let requests: ReturnType<typeof createHuddleRequests> | undefined;
  let current: Attempt | undefined;
  let disposed = false;
  const speakers = new Map<
    string,
    { level: number; heard: number; measured: number }
  >();
  let activityTimer: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const unavailable = new Set<string>();
  const update = (next: HuddleSnapshot) => {
    snapshot = { ...next, routing: { ...routing } };
    if (next.phase !== "incoming") requests?.resetSelection();
    for (const listener of listeners) listener();
    requests?.refresh();
  };
  const stopSpeech = speech?.subscribe(() => {
    const available = canTranscribe();
    if (current?.setTranscription) {
      if (!available) current.setTranscription(false);
      update({ ...snapshot, transcriptionAvailable: available });
    } else update(snapshot);
  });
  const activitySnapshot = () => {
    const levels = Object.fromEntries(
      [...speakers]
        .filter(([, value]) => value.level > 0)
        .map(([key, value]) => [key, value.level]),
    );
    return { speakers: levels, level: Math.max(0, ...Object.values(levels)) };
  };
  const publishActivity = () => {
    const next = activitySnapshot();
    const previous = snapshot.speakers ?? {};
    if (
      Object.keys(previous).length !== Object.keys(next.speakers).length ||
      Object.entries(next.speakers).some(
        ([key, level]) => previous[key] !== level,
      )
    )
      update({ ...snapshot, ...next });
  };
  const resetActivity = () => {
    clearInterval(activityTimer);
    activityTimer = undefined;
    speakers.clear();
  };
  const activity = (peer: string, samples: readonly number[]) => {
    if (
      snapshot.phase !== "connected" ||
      !snapshot.participants.includes(peer) ||
      (snapshot.muted && peer === snapshot.destination?.viewer)
    )
      return;
    const now = performance.now();
    const previous = speakers.get(peer);
    if (previous) previous.heard = now;
    if (previous && now - previous.measured < 100) return;
    const rms = Math.sqrt(
      samples.reduce((sum, n) => sum + n * n, 0) / (samples.length || 1),
    );
    const level = Number.isFinite(rms)
      ? Math.min(1, Math.round(rms * 30) / 5)
      : 0;
    speakers.set(peer, { level, heard: now, measured: now });
    if (!activityTimer) {
      publishActivity();
      activityTimer = setInterval(() => {
        const now = performance.now();
        for (const [peer, state] of speakers)
          if (now - state.heard >= 220) speakers.delete(peer);
        publishActivity();
        if (!speakers.size) {
          clearInterval(activityTimer);
          activityTimer = undefined;
        }
      }, 100);
    }
  };
  const valid = (attempt: Attempt) =>
    !disposed && current === attempt && !attempt.abort.signal.aborted;
  async function leave(error?: string, remote = false) {
    if (closing) return closing;
    if (snapshot.phase === "incoming" && snapshot.room) {
      requests?.dismiss(snapshot.room);
      return;
    }
    if (!error && snapshot.phase === "connecting" && snapshot.room)
      requests?.dismiss(snapshot.room);
    const failedRoom = snapshot.room;
    const previous = current;
    const ending =
      !error && !remote && snapshot.phase === "connected"
        ? snapshot
        : undefined;
    let transcript: Promise<unknown> | undefined;
    const voiceFinals =
      ending && !disposed ? [...(previous?.voiceTranscripts ?? [])] : [];
    if (previous && ending && !disposed) {
      previous.finishingTranscript = true;
      transcript = previous.hostedTranscript?.finish();
      if (!transcript && !voiceFinals.length) previous.transcriptAbort.abort();
    } else previous?.transcriptAbort.abort();
    if (previous && ending) previous.drainingRoster = true;
    current = undefined;
    resetActivity();
    previous?.abort.abort();
    previous?.stopAudioSettings?.();
    previous?.audio?.close();
    clearInterval(previous?.heartbeat);
    previous?.stopAccess?.();
    if (!previous) {
      update(
        error
          ? {
              ...idle,
              phase: "error",
              error,
              ...(failedRoom ? { room: failedRoom } : {}),
            }
          : idle,
      );
      return;
    }
    update({
      ...snapshot,
      ...activitySnapshot(),
      phase: "leaving",
      ...(ending && !disposed && { cleanHangup: true }),
      participants: [],
      ...(ending && { cleanHangup: true as const }),
    });
    const waitForTranscript = async (
      final: Promise<unknown>,
      timeoutMessage: string,
    ) => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          final,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(
              () => reject(new Error(timeoutMessage)),
              3000,
            );
          }),
        ]);
      } catch (failure) {
        previous.finalTranscriptError ??= message(failure);
      } finally {
        clearTimeout(deadline);
      }
    };
    closing = Promise.resolve().then(async () => {
      try {
        await Promise.all([
          transcript &&
            waitForTranscript(
              transcript,
              "The microphone transcript did not finish before hangup.",
            ).finally(() => {
              delete previous.finishingTranscript;
            }),
          voiceFinals.length &&
            waitForTranscript(
              Promise.allSettled(voiceFinals).then((results) => {
                const failed = results.find(
                  (result) => result.status === "rejected",
                );
                if (failed) throw failed.reason;
              }),
              "An agent transcript did not finish before hangup.",
            ),
        ]);
        previous.transcriptAbort.abort();
        // A command that was dispatched may arrive after Cancel; close its exact ID.
        if (previous.opening) {
          await previous.opening.catch(() => {});
          await bridge.close(previous.id);
        }
        delete previous.drainingRoster;
        if (ending?.room && ending.destination && previous.admissions)
          await endLastHumanHuddle(
            previous.connection.session,
            ending.destination,
            ending.room,
            previous.admissions,
            () => {
              const next = relay.snapshot();
              return (
                !disposed &&
                next.status === "ready" &&
                next.session === previous.connection.session &&
                next.scope === previous.connection.scope
              );
            },
          );
        const transcriptError = previous.finalTranscriptError;
        update(
          error
            ? {
                ...idle,
                phase: "error",
                error,
                ...(failedRoom ? { room: failedRoom } : {}),
              }
            : transcriptError
              ? { ...idle, transcriptError }
              : idle,
        );
      } catch (failure) {
        update({ ...idle, phase: "error", error: message(failure) });
      } finally {
        delete previous.drainingRoster;
        closing = undefined;
        requests?.refresh();
      }
    });
    return closing;
  }
  const unsubscribe = relay.subscribe(() => {
    if (current && relay.snapshot() !== current.connection) {
      const next = relay.snapshot();
      if (
        (next.status !== "ready" && next.status !== "connecting") ||
        next.session !== current.connection.session ||
        next.scope !== current.connection.scope
      )
        void leave(
          "The connection changed. Join the Huddle again when connected.",
        );
    }
  });
  function autoInvite(destination: HuddleDestination) {
    const connection = relay.snapshot();
    if (
      connection.scope !== destination.scope ||
      connection.viewer !== destination.viewer
    )
      return [];
    const result = dmAgent?.(connection, destination);
    return typeof result === "string" ? [result] : (result ?? []);
  }
  async function connect(
    destination: HuddleDestination,
    room?: string,
    discover = false,
    consent?: HuddleJoinTranscription,
    confirmedInvitees?: readonly string[],
  ) {
    if (disposed || current || closing) return;
    const connection = relay.snapshot();
    // The originating DM stays private. Explicit room members can join using
    // its verified parent marker without access to the original conversation.
    const member = (channel: ChannelSummary | undefined) =>
      !!channel &&
      !channel.archived &&
      !channel.readOnly &&
      !channel.cached &&
      viewerMember(channel, destination.viewer);
    // Admission through a parent must never become room-only admission merely
    // because the audio join subsequently adds the viewer to the temporary room.
    const parentChannel = connection.session.channels
      .list()
      .channels.find((channel) => channel.id === destination.channelId);
    const parentAdmission = member(parentChannel);
    const accessible = () => {
      const channels = connection.session.channels.list().channels;
      const parent = channels.find((c) => c.id === destination.channelId);
      const invited = room ? channels.find((c) => c.id === room) : undefined;
      if (parent?.archived || invited?.archived) return "denied";
      if (parentAdmission)
        return parent ? (member(parent) ? "allowed" : "denied") : "unknown";
      if (!invited) return "unknown";
      return member(invited) &&
        invited.huddle &&
        invited.parentChannelId === destination.channelId
        ? "allowed"
        : "denied";
    };
    if (
      !bridge.available ||
      connection.status !== "ready" ||
      connection.scope !== destination.scope ||
      connection.viewer !== destination.viewer ||
      accessible() !== "allowed"
    ) {
      update({
        ...idle,
        phase: "error",
        error: "Connect to this channel before starting a Huddle.",
      });
      return;
    }
    const incoming =
      snapshot.phase === "incoming" &&
      snapshot.room === room &&
      snapshot.destination?.scope === destination.scope &&
      snapshot.destination.channelId === destination.channelId
        ? snapshot
        : undefined;
    const id = crypto.randomUUID();
    const abort = new AbortController();
    const attempt: Attempt = {
      id,
      connection,
      abort,
      transcriptAbort: new AbortController(),
      sender: createPcmSender(
        (samples) => bridge.send(id, samples),
        abort.signal,
        (error) => {
          if (valid(attempt)) void leave(message(error));
        },
      ),
    };
    current = attempt;
    // Only a fresh start invites; joining someone else's room never adds a listener.
    const keys = discover
      ? autoInvite(destination).filter(
          (key) => !confirmedInvitees || confirmedInvitees.includes(key),
        )
      : [];
    let invited = false;
    let inviteError: string | undefined;
    const seated = (roomId: string, key: string) =>
      !!connection.session.channels.get?.(roomId)?.members?.includes(key);
    // Clear only this invitation's warning, once the room roster shows the agent.
    const confirmInvite = () => {
      const roomId = snapshot.room;
      if (!inviteError || snapshot.error !== inviteError) return;
      if (!roomId || !keys.every((key) => seated(roomId, key))) return;
      inviteError = undefined;
      const { error: _invite, ...rest } = snapshot;
      update(rest);
    };
    const inviteAgent = async (roomId: string) => {
      if (room || !keys.length || invited) return;
      invited = true;
      const reportInviteError = (error: unknown) => {
        if (!valid(attempt) || keys.every((key) => seated(roomId, key))) return;
        inviteError = `Couldn’t add the agent: ${message(error)}. Use Huddle options → Add someone to retry.`;
        update({ ...snapshot, error: inviteError });
      };
      try {
        await connection.session.channels.resolve?.([roomId]);
        if (!valid(attempt)) return;
        const channel = connection.session.channels.get?.(roomId);
        if (
          !channel?.huddle ||
          channel.parentChannelId !== destination.channelId
        )
          throw new Error("Couldn’t verify the Huddle room");
        for (const key of keys) {
          if (!valid(attempt)) return;
          if (seated(roomId, key)) continue;
          try {
            if (!autoInvite(destination).includes(key))
              throw new Error("An agent is no longer available for voice");
            await addChannelMember(
              connection.session,
              roomId,
              key,
              attempt.abort.signal,
            );
          } catch (error) {
            reportInviteError(error);
          }
        }
      } catch (error) {
        reportInviteError(error);
      }
    };
    let retryTranscript: (() => void) | undefined;
    attempt.stopAccess = connection.session.channels.subscribeList(() => {
      const list = connection.session.channels.list();
      if (
        valid(attempt) &&
        (accessible() === "denied" ||
          (accessible() === "unknown" &&
            list.status === "ready" &&
            list.coverage !== "partial"))
      )
        void leave("You no longer have access to this channel.");
      else if (valid(attempt)) {
        confirmInvite();
        retryTranscript?.();
      }
    });
    update({
      ...idle,
      phase: "connecting",
      id: attempt.id,
      destination,
      launchConversation: {
        channelId: destination.channelId,
        ...(destination.root && { root: destination.root }),
      },
      ...(room ? { room } : {}),
      ...(incoming
        ? { requester: incoming.requester, participants: incoming.participants }
        : {}),
    });
    const wantsTranscript =
      parentAdmission &&
      canTranscribe() &&
      (room
        ? !!consent
        : destination.transcription !== undefined &&
          destination.transcription !== "off");
    let transcriptLookupFailed = false;
    let transcriptLookupPending = false;
    const transcriptError = (error: unknown) => {
      if (attempt.finishingTranscript)
        attempt.finalTranscriptError ??= message(error);
      else if (valid(attempt))
        update({ ...snapshot, transcriptError: message(error) });
    };
    const initializeTranscript = (roomId: string) => {
      if (
        !valid(attempt) ||
        transcriptLookupPending ||
        attempt.hostedTranscript
      )
        return;
      transcriptLookupPending = true;
      retryTranscript = undefined;
      void (async () => {
        await connection.session.channels.resolve?.([roomId], {
          consistency: "strong",
          signal: attempt.abort.signal,
        });
        if (!valid(attempt)) return;
        const metadata = connection.session.channels.get?.(roomId);
        if (!metadata || metadata.cached)
          throw new Error(
            "The Huddle’s transcript destination is unavailable.",
          );
        const origin =
          metadata.parentChannelId === destination.channelId
            ? metadata.huddleTranscript
            : undefined;
        if (!origin) {
          if (wantsTranscript)
            transcriptError(
              "The Huddle’s transcript destination is unavailable.",
            );
          return;
        }
        const { root: _launchRoot, ...place } = destination;
        const { transcriptError: previousError, ...call } = snapshot;
        update({
          ...call,
          ...(previousError &&
            !transcriptLookupFailed && { transcriptError: previousError }),
          destination: {
            ...place,
            ...(origin.root &&
              origin.root !== origin.parentId && { root: origin.root }),
          },
          transcriptDestination: origin,
        });
        transcriptLookupFailed = false;
        const policy = joinTranscription(
          roomId,
          metadata,
          destination.channelId,
        );
        const approved =
          policy &&
          (room
            ? consent?.mode === policy.mode &&
              consent.destination.channelId === policy.destination.channelId &&
              consent.destination.root === policy.destination.root &&
              consent.destination.parentId === policy.destination.parentId
            : (destination.transcription ?? "origin") === policy.mode);
        if (!policy || !parentAdmission) return;
        const startTranscription = () => {
          const controller = attempt.transcriptAbort;
          const track = attempt.audio?.transcriptionTrack;
          const transcriptionFailed = (error: unknown) => {
            if (!controller.signal.aborted) {
              attempt.setTranscription?.(false);
              transcriptError(error);
            }
          };
          if (!speech || !track) {
            transcriptionFailed(
              "Microphone transcription is unavailable on this device.",
            );
            return;
          }
          const canTranscribe = () => {
            const active = relay.snapshot();
            return (
              !disposed &&
              !controller.signal.aborted &&
              (valid(attempt) || attempt.finishingTranscript === true) &&
              (active.status === "ready" || active.status === "connecting") &&
              active.session === connection.session &&
              active.scope === connection.scope &&
              accessible() === "allowed"
            );
          };
          const hosted = startHostedHuddleTranscript(
            speech,
            track,
            connection.session,
            destination.relayUrl,
            policy.destination,
            controller.signal,
            canTranscribe,
            () => routing.liveTranscript,
            transcriptError,
            transcriptionFailed,
          );
          if (controller.signal.aborted) return;
          if (hosted) attempt.hostedTranscript = hosted;
          else
            transcriptionFailed(
              "The Huddle’s transcript destination is unavailable.",
            );
        };
        attempt.setTranscription = (enabled) => {
          if (
            snapshot.transcriptionEnabled === enabled ||
            !valid(attempt) ||
            (enabled && !canTranscribe())
          )
            return;
          if (enabled) attempt.transcriptAbort = new AbortController();
          else {
            attempt.transcriptAbort.abort();
            delete attempt.hostedTranscript;
          }
          const { transcriptError: _previous, ...call } = snapshot;
          update({ ...call, transcriptionEnabled: enabled });
          if (enabled) startTranscription();
        };
        update({
          ...snapshot,
          transcriptionAvailable: canTranscribe(),
          transcriptionEnabled: false,
        });
        if (approved) attempt.setTranscription(true);
      })()
        .catch((error: unknown) => {
          if (!valid(attempt) || !canTranscribe() || !parentAdmission) return;
          if (!transcriptLookupFailed) {
            const retry = setTimeout(() => {
              attempt.abort.signal.removeEventListener("abort", cancel);
              retryTranscript?.();
            }, 1000);
            const cancel = () => clearTimeout(retry);
            attempt.abort.signal.addEventListener("abort", cancel, {
              once: true,
            });
          }
          transcriptLookupFailed = true;
          retryTranscript = () => initializeTranscript(roomId);
          if (wantsTranscript)
            transcriptError(
              `Couldn’t verify microphone transcription: ${message(error)} Leave and rejoin if it does not recover.`,
            );
        })
        .finally(() => {
          transcriptLookupPending = false;
          if (valid(attempt)) void inviteAgent(roomId);
        });
    };
    const receive = (event: HuddleUpdate) => {
      if (
        (valid(attempt) || attempt.drainingRoster) &&
        (event.type === "participants" || event.type === "connected")
      )
        attempt.admissions = event.participants;
      if (!valid(attempt)) return;
      if (event.type === "ended") {
        // The relay intentionally reports archived/inaccessible rooms as
        // "not a member"; do not claim to know which admission rule failed.
        if (
          room &&
          event.error &&
          /not a member|huddle has ended|channel is archived/.test(event.error)
        ) {
          if (unavailable.size >= 100) unavailable.clear();
          unavailable.add(`${destination.scope}:${room}`);
          requests?.dismiss(room);
        }
        void leave(event.error ?? undefined, true);
        return;
      }
      if (event.type === "audio") {
        activity(event.peer, event.samples);
        attempt.audio?.play(event.peer, event.samples);
        return;
      }
      // Native roster snapshots are unordered. Keep arrival order for the stack;
      // a participant who leaves and returns is a new arrival.
      const present = new Set([destination.viewer, ...event.participants]);
      const participants = snapshot.participants.filter((key) =>
        present.has(key),
      );
      for (const key of participants) present.delete(key);
      participants.push(...present);
      attempt.audio?.participants(participants);
      for (const peer of speakers.keys())
        if (!participants.includes(peer)) speakers.delete(peer);
      if (event.type === "connected") requests?.dismiss(event.room);
      update({
        ...snapshot,
        participants,
        ...activitySnapshot(),
        ...(event.type === "connected"
          ? { phase: "connected", room: event.room }
          : {}),
      });
      if (event.type === "connected") initializeTranscript(event.room);
    };
    try {
      if (discover) {
        const rooms = await discoverHuddles(
          connection.session,
          destination.channelId,
          attempt.abort.signal,
        );
        if (!valid(attempt)) return;
        room = rooms.find(
          (candidate) =>
            candidate.root === destination.root &&
            !unavailable.has(`${destination.scope}:${candidate.id}`),
        )?.id;
        if (room && destination.transcription !== undefined)
          throw new Error(
            "A Huddle is already active here. Use Join to choose whether to transcribe.",
          );
      }
      const audio = await openAudio(
        (samples) => {
          if (
            !valid(attempt) ||
            snapshot.phase !== "connected" ||
            snapshot.muted
          )
            return;
          activity(destination.viewer, samples);
          attempt.hostedTranscript?.input(samples);
          void attempt.sender.send(samples);
        },
        () => {
          if (valid(attempt))
            void leave(
              "The microphone disconnected. Check your device and join again.",
            );
        },
        attempt.abort.signal,
      );
      if (!valid(attempt)) {
        audio.close();
        return;
      }
      attempt.audio = audio;
      if (audio.settings) {
        const settings = audio.settings;
        const syncSettings = () => {
          if (valid(attempt))
            update({ ...snapshot, audioSettings: settings.snapshot() });
        };
        attempt.stopAudioSettings = settings.subscribe(syncSettings);
        syncSettings();
      }
      const threadTranscripts = huddleCreatesCard(parentChannel?.channelType);
      attempt.opening = bridge.open(
        attempt.id,
        threadTranscripts && !room
          ? { ...destination, threadTranscripts }
          : destination,
        room,
        receive,
      );
      await attempt.opening;
      if (valid(attempt))
        attempt.heartbeat = setInterval(() => {
          void bridge.touch(attempt.id).catch((error) => {
            if (valid(attempt)) void leave(message(error));
          });
        }, 5000);
    } catch (error) {
      if (valid(attempt)) await leave(message(error));
    }
  }
  if (bridge.available)
    requests = createHuddleRequests(
      relay,
      () =>
        !disposed &&
        !current &&
        !closing &&
        ["idle", "error", "incoming"].includes(snapshot.phase),
      (request) => {
        if (request)
          update({
            ...idle,
            ...(snapshot.room === request.room && snapshot.error
              ? { error: snapshot.error }
              : {}),
            phase: "incoming",
            id: request.room,
            room: request.room,
            requester: request.creator,
            destination: request.destination,
            participants: [request.creator],
          });
        else if (snapshot.phase === "incoming") update(idle);
      },
    );
  // Seat presentation for this call only; old calls and inactive phases are ignored.
  const voiceSeat =
    (field: "listening" | "thinking") =>
    (id: string, key: string, active: boolean) => {
      if (snapshot.id !== id || (active && snapshot.phase !== "connected"))
        return;
      const keys = snapshot[field] ?? [];
      if (keys.includes(key) === active) return;
      update({
        ...snapshot,
        [field]: active ? [...keys, key] : keys.filter((peer) => peer !== key),
      });
    };
  return {
    snapshot: () => snapshot,
    canTranscribe,
    setRouting(option: HuddleRoutingOption, enabled: boolean) {
      if (routing[option] === enabled) return;
      routing[option] = enabled;
      try {
        localStorage.setItem(`buzz.huddle.${option}`, enabled ? "on" : "off");
      } catch {
        // The change still applies for this app session.
      }
      update(snapshot);
    },
    transcriptionSignal(call: string) {
      if (snapshot.id === call && snapshot.transcriptionEnabled)
        return current?.transcriptAbort.signal;
    },
    setTranscription(enabled: boolean) {
      if (snapshot.phase === "connected") current?.setTranscription?.(enabled);
    },
    voiceListening: voiceSeat("listening"),
    voiceThinking: voiceSeat("thinking"),
    trackVoiceTranscript(call: string, final: Promise<void>) {
      if (current?.id !== call || snapshot.phase !== "connected") return;
      current.voiceTranscripts ??= new Set();
      const pending = current.voiceTranscripts;
      pending.add(final);
      const remove = () => pending.delete(final);
      void final.then(remove, remove);
    },
    remoteVoiceError(error: string) {
      if (snapshot.phase !== "idle" && snapshot.phase !== "error") return;
      update({ ...idle, phase: "error", error });
    },
    dismissTranscriptError(call?: string) {
      if (snapshot.id !== call || !snapshot.transcriptError) return;
      const { transcriptError: _previous, ...rest } = snapshot;
      update(rest);
    },
    voiceError(call: string, error?: string) {
      if (snapshot.id !== call) return;
      const { error: _previous, ...rest } = snapshot;
      update(error ? { ...rest, error } : rest);
    },
    canJoin(scope: string, room: string) {
      return !unavailable.has(`${scope}:${room}`);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async joinTranscription(
      destination: HuddleDestination,
      room: string,
      signal: AbortSignal,
    ) {
      if (!canTranscribe()) return;
      const connection = relay.snapshot();
      const { session } = connection;
      if (
        connection.scope !== destination.scope ||
        connection.viewer !== destination.viewer
      )
        return;
      let policy: HuddleJoinTranscription | undefined;
      try {
        await session.channels.resolve?.([room], {
          consistency: "strong",
          signal,
        });
        policy = joinTranscription(
          room,
          session.channels.get?.(room),
          destination.channelId,
        );
      } catch {
        // A first-time joiner may not have access to the private room yet.
      }
      signal.throwIfAborted();
      // First-time participants can read the creator's start in the parent
      // before audio admission makes the private room's metadata readable.
      const start = policy
        ? undefined
        : (await readHuddleDiscovery(session, destination.channelId, signal))
            .filter(
              (event) =>
                event.kind === 48100 &&
                huddleRoom(event) === room &&
                event.tags.some(
                  ([tag, id]) => tag === "h" && id === destination.channelId,
                ),
            )
            .sort(
              (a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id),
            )[0];
      signal.throwIfAborted();
      const latest = relay.snapshot();
      if (
        latest.session !== session ||
        latest.scope !== destination.scope ||
        !canTranscribe()
      )
        return;
      const parent = session.channels
        .list()
        .channels.find((channel) => channel.id === destination.channelId);
      if (
        !parent ||
        parent.cached ||
        parent.archived ||
        parent.readOnly ||
        !viewerMember(parent, destination.viewer)
      )
        return;
      if (policy) return policy;
      const body = start && huddleLifecycleBody(start);
      if (
        typeof body?.transcription_default_on !== "boolean" ||
        typeof body.transcripts_in_origin !== "boolean"
      )
        return;
      const { thread_root: root, card_id: card } = body;
      const eventId = /^[0-9a-f]{64}$/;
      if (
        (root != null && (typeof root !== "string" || !eventId.test(root))) ||
        (card != null && (typeof card !== "string" || !eventId.test(card)))
      )
        return;
      const thread = root ?? card;
      // This only displays the choice. Activation still requires an exact
      // match against the verified room metadata after audio admission.
      return {
        defaultOn: body.transcription_default_on,
        ...(body.transcripts_in_origin
          ? {
              mode: "origin" as const,
              destination: {
                channelId: destination.channelId,
                ...(thread && { root: thread }),
                ...(card && { parentId: card }),
              },
            }
          : { mode: "room" as const, destination: { channelId: room } }),
      };
    },
    autoInvite,
    join: (
      destination: HuddleDestination,
      room?: string,
      consent?: HuddleJoinTranscription,
    ) => connect(destination, room, false, consent),
    start: (
      destination: HuddleDestination,
      confirmedInvitees?: readonly string[],
    ) => connect(destination, undefined, true, undefined, confirmedInvitees),
    mute() {
      if (!current || snapshot.phase !== "connected") return;
      const muted = !snapshot.muted;
      if (muted) {
        current.sender.clear();
        current.hostedTranscript?.flush();
      }
      current.audio?.mute(muted);
      if (muted && snapshot.destination)
        speakers.delete(snapshot.destination.viewer);
      update({ ...snapshot, muted, ...activitySnapshot() });
    },
    refreshAudioSettings() {
      if (snapshot.phase === "connected")
        void current?.audio?.settings?.refresh();
    },
    selectAudioDevice(kind: "input" | "output", id: string) {
      if (snapshot.phase === "connected")
        void current?.audio?.settings?.select(kind, id);
    },
    leave,
    async dispose() {
      disposed = true;
      requests?.dispose();
      unsubscribe();
      stopSpeech?.();
      await leave();
      listeners.clear();
    },
  };
}
export type Huddles = ReturnType<typeof createHuddles>;

/** Read-only call phase of this document for other plugins, such as a music
 * player that pauses for a Huddle. No destination, roster, audio or controls. */
export type HuddleStatus = Readonly<{
  version: 1;
  phase(): HuddleSnapshot["phase"];
  subscribe(listener: () => void): () => void;
}>;
/** Provided while Huddles is active; unloading Huddles withdraws it. */
export function provideHuddleStatus(
  ctx: Context,
  huddles: Pick<Huddles, "snapshot" | "subscribe">,
) {
  ctx.provide(
    "huddleStatus",
    Object.freeze({
      version: 1,
      phase: () => huddles.snapshot().phase,
      subscribe: (listener: () => void) => huddles.subscribe(listener),
    }) satisfies HuddleStatus,
  );
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Optional: consumers read it with `ctx.inject(["huddleStatus"], …)`. */
    huddleStatus?: HuddleStatus;
  }
}
