import { streamVoiceTranscript } from "../agents/voice-transcript";
import type { ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { Listening, Speech } from "../speech/service";

const sampleRate = 48_000;
const idleClearMs = 1000;
// Listening.stop() gives the provider one second to deliver the last transcript.
const renewalLeadMs = 2_000;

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
) {
  const backend = speech.backend();
  const outbox = session.outbox;
  if (!outbox || !active()) return;
  const inputTrack = track();
  if (!inputTrack) {
    report("The microphone audio track is unavailable for transcription.");
    return;
  }
  let connection: Listening | undefined;
  let healthy = true;
  let ready = false;
  let renewing = false;
  let finished = false;
  let stopping: (() => void) | undefined;
  const writes = new Set<Promise<void>>();
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let voiced = 0;
  let silence = 0;
  let duration = 0;
  const flush = () => {
    if (ready) {
      if (voiced >= sampleRate * 0.12) connection?.commit?.();
      else connection?.clear?.();
    }
    voiced = silence = duration = 0;
  };
  // WebRTC delivers audio while idle, including silence from a muted track.
  const idle = setInterval(() => {
    if (ready && !voiced) connection?.clear?.();
  }, idleClearMs);
  const stopTimers = () => {
    clearInterval(idle);
    clearTimeout(renewal);
  };
  const fail = (error: unknown) => {
    stopTimers();
    healthy = ready = inputTrack.enabled = false;
    if (!signal.aborted) report(error);
  };
  const start = () => {
    if (signal.aborted || !active() || !healthy || finished) return;
    const utterances = new Map<
      string,
      ReturnType<typeof streamVoiceTranscript>
    >();
    let expiresAt: number | undefined;
    renewing = false;
    inputTrack.enabled = false;
    voiced = silence = duration = 0;
    connection = speech.listen({
      community,
      maxSeconds: 3600,
      onText() {},
      onEnd() {},
      onCallLimit(maxSeconds) {
        const limit = maxSeconds * 1000;
        expiresAt = Date.now() + limit;
        renewal = setTimeout(
          () => {
            if (!active() || signal.aborted) return;
            renewing = true;
            flush();
            ready = inputTrack.enabled = false;
            connection?.stop();
          },
          limit - Math.min(renewalLeadMs, limit / 2),
        );
      },
      continuous: {
        track: inputTrack,
        onIncomplete() {
          if (healthy && !signal.aborted && active())
            report(
              "Some microphone audio could not be transcribed before the speech connection closed.",
            );
        },
        onItem(id, update) {
          if (signal.aborted || !active() || !healthy) return;
          let line = utterances.get(id);
          if (!line) {
            if ("delta" in update && utterances.size >= 16) return;
            let absentOriginal: string | undefined;
            line = streamVoiceTranscript(
              destination,
              signal,
              live,
              async (event) => {
                signal.throwIfAborted();
                if (!active())
                  throw new Error("Huddle transcript destination unavailable");
                const input = {
                  ...event,
                  tags: event.tags?.map((tag) => [...tag]) ?? [],
                };
                let eventId: string;
                if (absentOriginal) {
                  if (!outbox.replace)
                    throw new Error(
                      "Couldn’t replace the earlier Huddle transcript.",
                    );
                  eventId = await outbox.replace(
                    input,
                    [absentOriginal],
                    active,
                  );
                } else eventId = outbox.send(input, undefined, active);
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
                } catch (error) {
                  if (event.kind !== 9 || !active()) throw error;
                  // A lost receipt can still leave a message visible. Preserve its ID.
                  throw new Error(
                    `Agent event ${eventId} unconfirmed; it may or may not have been accepted`,
                    { cause: error },
                  );
                }
                return {
                  id: eventId,
                  created_at: createdAt ?? Math.floor(Date.now() / 1000),
                };
              },
              async (id) => {
                signal.throwIfAborted();
                if (!active())
                  throw new Error("Huddle transcript destination unavailable");
                const filters = [
                  {
                    ids: [id],
                    kinds: [9],
                    "#h": [destination.channelId],
                    limit: 1,
                    consistency: "strong" as const,
                  },
                ];
                // The ordinary read projects optimistic outbox messages.
                if (!session.snapshotRead)
                  throw new Error(
                    "Couldn’t verify the original Huddle transcript.",
                  );
                const events = await session.snapshotRead(filters, {
                  signal,
                  priority: "foreground",
                });
                if (events.some((event) => event.id === id)) return true;
                const original = outbox
                  .snapshot()
                  .find((item) => item.event.id === id);
                if (
                  original?.delivery === "accepted" ||
                  original?.delivery === "seen"
                )
                  return true;
                absentOriginal = original?.event.id;
                return false;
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
              },
            );
            if ("delta" in update) utterances.set(id, line);
          }
          if ("delta" in update) line.append(update.delta);
          else {
            utterances.delete(id);
            const write = line.finish(update.final).then(() => {}, report);
            writes.add(write);
            void write.finally(() => writes.delete(write));
          }
        },
      },
      onError(_failure, error) {
        if (!renewing && !(expiresAt && Date.now() >= expiresAt)) fail(error);
      },
      onState(state) {
        ready = inputTrack.enabled =
          healthy && !finished && !renewing && state === "listening";
        if (state !== "idle") return;
        clearTimeout(renewal);
        const expected =
          renewing || (expiresAt && Date.now() >= expiresAt - renewalLeadMs);
        renewing = false;
        if (stopping) return stopping();
        if (finished || !healthy || signal.aborted) return;
        if (expected) queueMicrotask(start);
        else fail("The hosted transcription connection closed early.");
      },
    });
  };
  const unsubscribe = speech.subscribe(() => {
    if (!healthy || speech.backend() === backend) return;
    fail("The speech to text provider became unavailable.");
    connection?.cancel();
  });
  signal.addEventListener(
    "abort",
    () => {
      stopTimers();
      inputTrack.enabled = false;
      unsubscribe();
      connection?.cancel();
      stopping?.();
    },
    { once: true },
  );
  start();
  return {
    input(frame: number[]) {
      if (!ready) return;
      const loud =
        frame.reduce((energy, sample) => energy + sample * sample, 0) >
        frame.length * 0.009 ** 2;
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
      if ((ready || renewing) && connection) {
        await new Promise<void>((resolve) => {
          stopping = resolve;
          inputTrack.enabled = false;
          if (!renewing) connection?.stop();
        });
      } else connection?.cancel();
      await Promise.all(writes);
    },
  };
}
