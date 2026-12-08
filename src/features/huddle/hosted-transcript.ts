import { streamVoiceTranscript } from "../agents/voice-transcript";
import { MESSAGE_SOURCE_TAG, type ChannelSummary } from "../relay/contracts";
import { isHostedTranscriptWrite } from "../relay/outbox";
import type { RelaySession } from "../relay/session";
import type { Listening, Speech } from "../speech/service";

const sampleRate = 48_000;
const idleClearMs = 1000;
const pendingTranscriptLimit = 8;
const sessionTranscriptLimit = 24;
const backlogRetryMs = 2_000;
const transcriptSource = "huddle-transcript";
const transcriptBacklog = new Error(
  "Some microphone audio could not be saved. Transcription will resume when the send queue has room. You can also clear failed sends in their conversation.",
);
// Give the next connection time to negotiate while the current one still hears.
const renewalLeadMs = 22_000;
const renewalRetryMs = 1_000;

type SpeechFeed = {
  track: MediaStreamTrack;
  connection?: Listening;
  renewal?: ReturnType<typeof setTimeout>;
  expiresAt?: number;
  retried?: true;
  failure?: string;
  ready: boolean;
  drained?: () => void;
};

export function startHostedHuddleTranscript(
  speech: Speech,
  track: () => MediaStreamTrack | undefined,
  session: RelaySession,
  community: string,
  destination: NonNullable<ChannelSummary["huddleTranscript"]>,
  signal: AbortSignal,
  active: () => boolean,
  live: () => boolean,
  report: (error: unknown) => void,
  fatal = report,
) {
  const backend = speech.backend();
  const outbox = session.outbox;
  if (!active()) return;
  if (!outbox) {
    fatal("The Huddle’s transcript destination is unavailable.");
    return;
  }
  const inputTrack = track();
  if (!inputTrack) {
    fatal("The microphone audio track is unavailable for transcription.");
    return;
  }
  const ownedWrites = new Set<string>();
  const completedWrites = new Set<string>();
  const retiringWrites = new Set<string>();
  const forgetWrite = (id: string) => {
    ownedWrites.delete(id);
    completedWrites.delete(id);
  };
  const retireWrite = async (id: string) => {
    if (retiringWrites.has(id)) return;
    const outgoing = () =>
      outbox.snapshot().find((item) => item.event.id === id);
    const item = outgoing();
    if (!item || item.delivery === "seen" || item.delivery === "accepted") {
      forgetWrite(id);
      return;
    }
    if (item.delivery !== "failed" && item.delivery !== "unknown") return;
    retiringWrites.add(id);
    try {
      const owned = ownedWrites.has(id);
      const mayDiscard = owned || isHostedTranscriptWrite(item);
      if (item.delivery === "unknown" || (!owned && mayDiscard)) {
        const channel = item.event.tags.find(([name]) => name === "h")?.[1];
        if (!channel) return;
        const readback = async () => {
          const events = await session.readRemote(
            [
              {
                ids: [id],
                kinds: [item.event.kind],
                "#h": [channel],
                limit: 1,
                consistency: "strong",
              },
            ],
            { signal: AbortSignal.timeout(2_000), priority: "background" },
          );
          return (
            !events.some((event) => event.id === id) &&
            outgoing()?.delivery === item.delivery
          );
        };
        if (mayDiscard) await outbox.dismiss(id, undefined, readback);
        else await readback();
      } else if (mayDiscard) {
        await outbox.dismiss(
          id,
          undefined,
          async () => outgoing()?.delivery === "failed",
        );
      }
      if (!outgoing()) forgetWrite(id);
    } catch {
      // Keep the journal entry when verification or durable removal fails.
    } finally {
      retiringWrites.delete(id);
    }
  };
  const retireWrites = () => Promise.all([...ownedWrites].map(retireWrite));
  let reportedBacklog = false;
  let nextBacklogRecovery = 0;
  const hasWriteCapacity = (replacing?: string) => {
    const pending = outbox
      .snapshot()
      .filter(
        ({ event, delivery }) =>
          delivery !== "seen" &&
          event.id !== replacing &&
          event.tags.some(
            ([tag, value]) =>
              tag === MESSAGE_SOURCE_TAG && value === transcriptSource,
          ),
      );
    const current = pending.filter(
      ({ event, delivery }) =>
        ownedWrites.has(event.id) ||
        delivery === "sending" ||
        delivery === "accepted",
    );
    // Missing receipts can survive a disconnect. Bound them across calls as
    // well so transcription cannot consume the shared outbox.
    const sessionFull = pending.length >= sessionTranscriptLimit;
    const available = current.length < pendingTranscriptLimit && !sessionFull;
    if (!available) {
      if (!reportedBacklog) report(transcriptBacklog);
      if (Date.now() >= nextBacklogRecovery) {
        nextBacklogRecovery = Date.now() + backlogRetryMs;
        for (const { event, delivery } of pending) {
          if (delivery !== "failed" && delivery !== "unknown") continue;
          if (
            completedWrites.has(event.id) ||
            (sessionFull && !ownedWrites.has(event.id))
          )
            void retireWrite(event.id);
        }
      }
    }
    reportedBacklog = !available;
    return available;
  };
  let current: SpeechFeed | undefined;
  let standby: SpeechFeed | undefined;
  const feeds = new Set<SpeechFeed>();
  const drains = new Set<Promise<void>>();
  const writes = new Set<Promise<void>>();
  let healthy = true;
  let finished = false;
  let waitingForRenewal = false;
  let voiced = 0;
  let silence = 0;
  let duration = 0;
  const flush = () => {
    if (current?.ready) {
      if (voiced >= sampleRate * 0.12) current.connection?.commit?.();
      else current.connection?.clear?.();
    }
    voiced = silence = duration = 0;
  };
  // WebRTC delivers audio while idle, including silence from a muted track.
  const idle = setInterval(() => {
    if (current?.ready && !voiced) current.connection?.clear?.();
  }, idleClearMs);
  const stopTimers = () => {
    clearInterval(idle);
    for (const feed of feeds) clearTimeout(feed.renewal);
  };
  const retire = (feed: SpeechFeed) => {
    if (!feeds.delete(feed)) return;
    clearTimeout(feed.renewal);
    feed.track.enabled = false;
    if (feed.track !== inputTrack) feed.track.stop();
    feed.drained?.();
  };
  const cancel = (feed: SpeechFeed) => {
    retire(feed);
    feed.connection?.cancel();
  };
  const drain = (feed: SpeechFeed) => {
    clearTimeout(feed.renewal);
    feed.track.enabled = false;
    const done = new Promise<void>((resolve) => {
      feed.drained = resolve;
    });
    drains.add(done);
    void done.then(() => drains.delete(done));
    feed.connection?.stop();
  };
  const fail = (error: unknown) => {
    stopTimers();
    healthy = false;
    for (const feed of feeds) cancel(feed);
    current = standby = undefined;
    if (!signal.aborted) fatal(error);
  };
  const renew = (feed: SpeechFeed, delay: number) => {
    feed.renewal = setTimeout(() => {
      if (feed === current && !standby) start(true);
    }, delay);
  };
  const start = (replacement = false) => {
    if (signal.aborted || !active() || !healthy || finished) return;
    const feed: SpeechFeed = {
      track: replacement ? inputTrack.clone() : inputTrack,
      ready: false,
    };
    feed.track.enabled = false;
    feeds.add(feed);
    if (replacement) standby = feed;
    else current = feed;
    const utterances = new Map<
      string,
      {
        transcript: ReturnType<typeof streamVoiceTranscript>;
        writes: Set<string>;
      }
    >();
    feed.connection = speech.listen({
      community,
      maxSeconds: 3600,
      onText() {},
      onEnd() {},
      onCallLimit(maxSeconds) {
        const limit = maxSeconds * 1000;
        feed.expiresAt = Date.now() + limit;
        renew(feed, limit - Math.min(renewalLeadMs, limit / 2));
      },
      continuous: {
        track: feed.track,
        onIncomplete() {
          if (healthy && !signal.aborted && active())
            report(
              "Some microphone audio could not be transcribed before the speech connection closed.",
            );
        },
        onItem(id, update) {
          if (!feeds.has(feed) || signal.aborted || !active() || !healthy)
            return;
          let line = utterances.get(id);
          if (!line) {
            if (!hasWriteCapacity()) return;
            if ("delta" in update && utterances.size >= 16) return;
            let absentOriginal: string | undefined;
            const lineWrites = new Set<string>();
            const transcript = streamVoiceTranscript(
              destination,
              signal,
              live,
              async (event) => {
                signal.throwIfAborted();
                if (!active())
                  throw new Error("Huddle transcript destination unavailable");
                if (!hasWriteCapacity(absentOriginal)) throw transcriptBacklog;
                const tags = event.tags?.map((tag) => [...tag]) ?? [];
                if (event.kind !== 9)
                  tags.push([MESSAGE_SOURCE_TAG, transcriptSource]);
                const input = { ...event, tags };
                let eventId: string;
                const replaced = absentOriginal;
                if (replaced) {
                  if (!outbox.replace)
                    throw new Error(
                      "Couldn’t replace the earlier Huddle transcript.",
                    );
                  eventId = await outbox.replace(input, [replaced], active);
                  forgetWrite(replaced);
                  lineWrites.delete(replaced);
                } else eventId = outbox.send(input, undefined, active);
                ownedWrites.add(eventId);
                lineWrites.add(eventId);
                const createdAt = outbox
                  .snapshot()
                  .find((item) => item.event.id === eventId)?.event.created_at;
                try {
                  await session.channelWrites.delivered(
                    eventId,
                    active,
                    false,
                    false,
                  );
                  forgetWrite(eventId);
                  lineWrites.delete(eventId);
                } catch (error) {
                  if (event.kind !== 9 || !active()) throw error;
                  // A lost receipt can still leave a message visible. Preserve its ID.
                  throw new Error(
                    `Agent event ${eventId} unconfirmed; it may or may not have been accepted`,
                    { cause: error },
                  );
                } finally {
                  if (signal.aborted) void retireWrite(eventId);
                }
                return {
                  id: eventId,
                  created_at: createdAt ?? Math.floor(Date.now() / 1000),
                };
              },
              async (id) => {
                const pending = () =>
                  outbox.snapshot().find((item) => item.event.id === id);
                const confirmed = (item: ReturnType<typeof pending>) =>
                  item?.delivery === "accepted" || item?.delivery === "seen";
                const filters = [
                  {
                    ids: [id],
                    kinds: [9],
                    "#h": [destination.channelId],
                    limit: 1,
                    consistency: "strong" as const,
                  },
                ];
                let waited = false;
                for (;;) {
                  signal.throwIfAborted();
                  if (!active())
                    throw new Error(
                      "Huddle transcript destination unavailable",
                    );
                  const before = pending();
                  if (confirmed(before)) return true;
                  // The ordinary read projects optimistic outbox messages.
                  const events = await session.readRemote(filters, {
                    signal,
                    priority: "foreground",
                  });
                  const original = pending();
                  if (
                    confirmed(original) ||
                    events.some((event) => event.id === id)
                  )
                    return true;
                  if (
                    waited &&
                    before === original &&
                    original?.delivery !== "sending"
                  ) {
                    absentOriginal = original?.event.id;
                    return false;
                  }
                  if (original?.delivery === "sending") {
                    // Retry can still be signing or waiting for a publication slot.
                    const delivered = await session.channelWrites
                      .delivered(id, active, false, false)
                      .then(
                        () => true,
                        () => false,
                      );
                    if (delivered) return true;
                  }
                  signal.throwIfAborted();
                  // The receipt deadline can elapse before native publication settles.
                  await outbox.waitForPublication?.(id);
                  waited = true;
                }
              },
              async (id) => {
                signal.throwIfAborted();
                if (!active())
                  throw new Error("Huddle transcript destination unavailable");
                if (absentOriginal !== id) return;
                await outbox.dismiss(id);
                if (outbox.snapshot().some((item) => item.event.id === id))
                  throw new Error(
                    "Couldn’t discard the earlier Huddle transcript.",
                  );
                forgetWrite(id);
                lineWrites.delete(id);
              },
            );
            line = { transcript, writes: lineWrites };
            if ("delta" in update) utterances.set(id, line);
          }
          if ("delta" in update) line.transcript.append(update.delta);
          else {
            utterances.delete(id);
            const { transcript, writes: lineWrites } = line;
            const write = transcript
              .finish(update.final)
              .then(
                () => {},
                (error: unknown) => {
                  if (error !== transcriptBacklog) report(error);
                },
              )
              .finally(() => {
                for (const id of lineWrites)
                  if (ownedWrites.has(id)) completedWrites.add(id);
              });
            writes.add(write);
            void write.finally(() => writes.delete(write));
          }
        },
      },
      onError(_failure, error) {
        if (feed === standby) {
          feed.failure = error;
        } else if (
          feed === current &&
          !standby &&
          !(feed.expiresAt && Date.now() >= feed.expiresAt)
        ) {
          fail(error);
        }
      },
      onState(state) {
        if (!feeds.has(feed)) return;
        if (state === "listening" && healthy && !finished) {
          if (feed === standby) {
            const previous = current;
            flush();
            if (previous) previous.track.enabled = false;
            current = feed;
            standby = undefined;
            waitingForRenewal = false;
            feed.ready = feed.track.enabled = true;
            if (previous) drain(previous);
          } else if (feed === current) {
            feed.ready = feed.track.enabled = true;
          }
        }
        if (state !== "idle") return;
        retire(feed);
        if (feed === standby) {
          standby = undefined;
          if (finished) return;
          if (!current) {
            fail(feed.failure ?? "Couldn’t renew hosted transcription.");
          } else if (
            !current.retried &&
            current.expiresAt &&
            current.expiresAt > Date.now() + renewalRetryMs
          ) {
            current.retried = true;
            renew(current, renewalRetryMs);
          }
          return;
        }
        if (feed !== current) return;
        current = undefined;
        const hadBufferedSpeech = voiced > 0;
        voiced = silence = duration = 0;
        if (finished || !healthy || signal.aborted) return;
        if (standby || (feed.expiresAt && Date.now() >= feed.expiresAt)) {
          waitingForRenewal = !hadBufferedSpeech;
          if (hadBufferedSpeech)
            report(
              "Some microphone audio could not be transcribed during speech connection renewal.",
            );
          if (!standby) queueMicrotask(() => start(true));
        } else fail("The hosted transcription connection closed early.");
      },
    });
  };
  const unsubscribe = speech.subscribe(() => {
    if (!healthy || speech.backend() === backend) return;
    fail("The speech to text provider became unavailable.");
  });
  signal.addEventListener(
    "abort",
    () => {
      stopTimers();
      unsubscribe();
      for (const feed of feeds) cancel(feed);
      current = standby = undefined;
      void retireWrites();
    },
    { once: true },
  );
  start();
  return {
    input(frame: number[]) {
      if (!current?.ready && !waitingForRenewal) return;
      const loud =
        frame.reduce((energy, sample) => energy + sample * sample, 0) >
        frame.length * 0.009 ** 2;
      if (!current?.ready) {
        if (loud) {
          waitingForRenewal = false;
          report(
            "Some microphone audio could not be transcribed during speech connection renewal.",
          );
        }
        return;
      }
      if (loud) {
        voiced += frame.length;
        silence = 0;
      } else if (voiced) silence += frame.length;
      if (!voiced) return;
      duration += frame.length;
      // Leave up to one second of idle audio ahead of this utterance.
      if (silence >= sampleRate * 0.65 || duration >= sampleRate * 18) flush();
    },
    flush,
    async finish() {
      finished = true;
      stopTimers();
      flush();
      if (standby) cancel(standby);
      standby = undefined;
      if (current?.ready) drain(current);
      else if (current) cancel(current);
      await Promise.all(drains);
      await Promise.all(writes);
      await retireWrites();
    },
  };
}
