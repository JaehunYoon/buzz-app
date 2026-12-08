import { expect, it, vi } from "vitest";
import type { RelayEvent } from "../relay/events";
import { foldMessages } from "../relay/fold";
import { createChannelWrites } from "../relay/channel-writes";
import {
  createOutbox,
  type OutgoingEvent,
  PublishRejected,
} from "../relay/outbox";
import { createRelaySession, type RelaySession } from "../relay/session";
import { keypair, signed } from "../relay/testing";
import type { ListenOptions } from "../speech/listen";
import type { Speech } from "../speech/service";
import { startHostedHuddleTranscript } from "./hosted-transcript";

it("commits microphone audio at a pause and updates a single transcript reply", async () => {
  vi.useFakeTimers({ now: 1000 });
  const controller = new AbortController();
  try {
    let options: ListenOptions | undefined;
    let first: ListenOptions | undefined;
    const commit = vi.fn();
    const cancel = vi.fn();
    const stop = vi.fn(() => first?.onState?.("idle"));
    const speech = {
      backend: () => "hosted",
      status: () => "ready",
      subscribe: () => () => {},
      listen: vi.fn((next: ListenOptions) => {
        options = next;
        if (!first) {
          first = next;
          next.onCallLimit?.(5);
          next.onState?.("listening");
        }
        return { stop, cancel, commit };
      }),
    } as unknown as Speech;
    const send = vi.fn((_event: unknown) => "transcript");
    const session = {
      outbox: { send, snapshot: () => [] },
      channelWrites: { delivered: async () => {} },
    } as unknown as RelaySession;
    const root = "a".repeat(64);
    const card = "b".repeat(64);
    const track = {
      enabled: false,
      clone: () => ({ enabled: false, stop: vi.fn() }),
    } as unknown as MediaStreamTrack;
    const report = vi.fn();
    const hosted = startHostedHuddleTranscript(
      speech,
      () => track,
      session,
      "https://community.example",
      { channelId: "design", root, parentId: card },
      controller.signal,
      () => true,
      () => true,
      report,
    );
    expect(options?.continuous?.track).toBe(track);
    expect(options?.community).toBe("https://community.example");
    for (let i = 0; i < 10; i++) hosted?.input(Array(960).fill(0.05));
    options?.continuous?.onItem("utterance", { delta: "Hello" });
    await vi.advanceTimersByTimeAsync(0);
    options?.continuous?.onItem("utterance", { delta: " there" });
    await vi.advanceTimersByTimeAsync(0);
    expect(commit).not.toHaveBeenCalled();
    for (let i = 0; i < 35; i++) hosted?.input(Array(960).fill(0));
    expect(commit).toHaveBeenCalledOnce();
    options?.continuous?.onItem("utterance", { final: "Hello there." });
    await vi.advanceTimersByTimeAsync(1000);

    expect(send.mock.calls.map((call) => call[0])).toEqual([
      {
        kind: 9,
        content: "Hello",
        tags: [
          ["h", "design"],
          ["buzz:message-source", "huddle-transcript"],
          ["e", root, "", "root"],
          ["e", card, "", "reply"],
        ],
      },
      {
        kind: 40003,
        content: "Hello there",
        tags: [
          ["h", "design"],
          ["e", "transcript"],
          ["buzz:message-source", "huddle-transcript"],
        ],
      },
      {
        kind: 40003,
        content: "Hello there.",
        tags: [
          ["h", "design"],
          ["e", "transcript"],
          ["buzz:message-source", "huddle-transcript"],
        ],
      },
    ]);
    expect(report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(speech.listen).toHaveBeenCalledTimes(2);
    expect(stop).not.toHaveBeenCalled();
    expect(track.enabled).toBe(true);
    expect(options?.continuous?.track.enabled).toBe(false);
    options?.onError?.("service_error", "Standby connection failed");
    options?.onState?.("idle");
    expect(track.enabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(speech.listen).toHaveBeenCalledTimes(3);
    expect(stop).not.toHaveBeenCalled();
    const replacement = options?.continuous?.track;
    expect(replacement?.enabled).toBe(false);
    for (let i = 0; i < 10; i++) hosted?.input(Array(960).fill(0.05));
    await vi.advanceTimersByTimeAsync(900);
    stop.mockImplementationOnce(() => {
      first?.onError?.("service_error", "Provider closed during renewal");
      first?.continuous?.onIncomplete?.();
      first?.onState?.("idle");
    });
    options?.onState?.("listening");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(track.enabled).toBe(false);
    expect(replacement?.enabled).toBe(true);
    expect(report).toHaveBeenCalledOnce();
    controller.abort();
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it.each([
  ["accepted", "Hello there"],
  ["rejected", "Hello there"],
  ["rejected", " "],
  ["stored before receipt", "Hello there"],
  ["retried", "Hello there"],
  ["retried", " "],
  ["retry seen before receipt", "Hello there"],
] as const)(
  "reconciles a stalled microphone transcript (%s, final: %s)",
  async (delivery, final) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const viewer = keypair();
    const relay = createRelaySession(null);
    const received: RelayEvent[] = [];
    let saved: readonly OutgoingEvent[] = [];
    const locks = new Map<string, Promise<unknown>>();
    let finishPartial!: () => void;
    const partial = new Promise<void>((resolve) => {
      finishPartial = resolve;
    });
    let finishRetry!: () => void;
    const retryReceipt = new Promise<void>((resolve) => {
      finishRetry = resolve;
    });
    let partialAttempts = 0;
    const journal = createOutbox(
      viewer.pubkey,
      {
        sign: async (event) => signed(viewer, event),
        async publish(event) {
          if (event.content === "Hello") {
            if (++partialAttempts === 1) {
              if (delivery === "stored before receipt") {
                received.push(event);
                await partial;
                return;
              }
              await partial;
              if (delivery !== "accepted")
                throw new PublishRejected("Write rejected");
            } else if (delivery === "retry seen before receipt") {
              await new Promise((resolve) => setTimeout(resolve, 5));
              received.push(event);
              journal.observe([event]);
              await retryReceipt;
              return;
            }
          }
          if (event.kind === 5) {
            const target = event.tags.find(([name]) => name === "e")?.[1];
            const index = received.findIndex(({ id }) => id === target);
            if (index >= 0) received.splice(index, 1);
          }
          received.push(event);
        },
      },
      {
        load: () => saved,
        save: (rows, options) => {
          if (options?.retired?.some((id) => locks.has(id)))
            throw new Error("This save is in progress in another window.");
          saved = rows;
        },
        lock(id, run) {
          const work = Promise.resolve(locks.get(id))
            .catch(() => {})
            .then(run)
            .finally(() => {
              if (locks.get(id) === work) locks.delete(id);
            });
          locks.set(id, work);
          return work;
        },
      },
      { timeoutMs: 40 },
    );
    const { outbox, local } = journal;
    const readRemote = vi.fn(
      async (filters: readonly { ids?: readonly string[] }[]) => {
        const events = received.filter((event) =>
          filters[0]?.ids?.includes(event.id),
        );
        journal.observe(events);
        return events;
      },
    );
    let options: ListenOptions | undefined;
    const speech = {
      backend: () => "hosted",
      subscribe: () => () => {},
      listen(next: ListenOptions) {
        options = next;
        next.onState?.("listening");
        return { cancel() {}, stop: () => next.onState?.("idle") };
      },
    } as unknown as Speech;
    const report = vi.fn();
    try {
      const hosted = startHostedHuddleTranscript(
        speech,
        () => ({}) as MediaStreamTrack,
        {
          ...relay.session,
          outbox,
          channelWrites: createChannelWrites(
            outbox,
            relay.session.channels,
            { read: async () => [] },
            controller.signal,
            local,
          ),
          readRemote,
        },
        "https://community.example",
        { channelId: "design" },
        controller.signal,
        () => true,
        () => true,
        report,
      );
      options?.continuous?.onItem("utterance", { delta: "Hello" });
      await vi.advanceTimersByTimeAsync(41);
      const original = outbox.snapshot()[0];
      expect(original?.delivery).toBe("unknown");
      if (!original) throw new Error("Expected a partial transcript");

      options?.continuous?.onItem("utterance", { final });
      let finished = false;
      const hangup = hosted?.finish().then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(10);
      if (delivery === "stored before receipt") {
        // Hangup has a three-second budget, and the original receipt is still pending.
        await vi.advanceTimersByTimeAsync(2990);
        expect(finished).toBe(true);
      } else {
        expect(received).toEqual([]);
        if (delivery === "retried" || delivery === "retry seen before receipt")
          outbox.retry(original.event.id);
        finishPartial();
        await vi.advanceTimersByTimeAsync(0);
        if (delivery === "retry seen before receipt") {
          await vi.advanceTimersByTimeAsync(2990);
          expect(finished).toBe(true);
        }
      }
      await hangup;
      const rows = foldMessages("design", viewer.pubkey, received);
      expect(rows.map((row) => row.content)).toEqual(
        final.trim() ? [final] : [],
      );
      expect(report).not.toHaveBeenCalled();
      if (delivery === "rejected" && !final.trim())
        expect(outbox.snapshot()).toHaveLength(0);
    } finally {
      finishPartial();
      finishRetry();
      controller.abort();
      journal.dispose();
      relay.dispose();
      vi.useRealTimers();
    }
  },
);

it("clears idle provider audio before committing speech and skips a silent final commit", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    let buffered = 0;
    const committed: number[] = [];
    const speech = {
      backend: () => "hosted",
      subscribe: () => () => {},
      listen(options: ListenOptions) {
        options.onState?.("listening");
        return {
          clear: () => {
            buffered = 0;
          },
          commit: () => {
            committed.push(buffered);
            buffered = 0;
          },
          stop: () => options.onState?.("idle"),
          cancel() {},
        };
      },
    } as unknown as Speech;
    const transcript = startHostedHuddleTranscript(
      speech,
      () => ({}) as MediaStreamTrack,
      { outbox: {} } as RelaySession,
      "https://community.example",
      { channelId: "design" },
      controller.signal,
      () => true,
      () => true,
      vi.fn(),
    );
    const input = (sample: number) => {
      buffered += 20;
      transcript?.input(Array(960).fill(sample));
      vi.advanceTimersByTime(20);
    };
    for (let i = 0; i < 3000; i++) input(0);
    for (let i = 0; i < 10; i++) input(0.05);
    for (let i = 0; i < 35; i++) input(0);
    await transcript?.finish();
    expect(committed).toEqual([860]);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it("leaves quietly when the hosted transcript is still starting", async () => {
  const controller = new AbortController();
  const report = vi.fn();
  const speech = {
    backend: () => "hosted",
    subscribe: () => () => {},
    listen(options: ListenOptions) {
      options.onState?.("starting");
      return { cancel: () => options.onState?.("idle") };
    },
  } as unknown as Speech;
  const transcript = startHostedHuddleTranscript(
    speech,
    () => ({}) as MediaStreamTrack,
    { outbox: {} } as RelaySession,
    "https://community.example",
    { channelId: "design" },
    controller.signal,
    () => true,
    () => true,
    report,
  );
  try {
    await transcript?.finish();
    expect(report).not.toHaveBeenCalled();
  } finally {
    controller.abort();
  }
});

it("bounds stalled relay writes and resumes after the outbox drains", async () => {
  const controller = new AbortController();
  try {
    let options: ListenOptions | undefined;
    const speech = {
      backend: () => "hosted",
      subscribe: () => () => {},
      listen(next: ListenOptions) {
        options = next;
        return { cancel() {} };
      },
    } as unknown as Speech;
    const stale = Array.from({ length: 8 }, (_, index) => ({
      delivery: index % 2 ? "failed" : "unknown",
      event: {
        id: `stale-${index}`,
        tags: [["buzz:message-source", "huddle-transcript"]],
      },
    }));
    let pending = [...stale];
    const send = vi.fn((input: { tags: string[][] }) => {
      const id = crypto.randomUUID();
      pending.push({ delivery: "sending", event: { ...input, id } });
      return id;
    });
    let online = false;
    const delivered = vi.fn(async (id: string) => {
      if (!online) throw new Error("relay offline");
      pending = pending.filter(({ event }) => event.id !== id);
    });
    const session = {
      outbox: { send, snapshot: () => pending },
      channelWrites: { delivered },
    } as unknown as RelaySession;
    const report = vi.fn();
    startHostedHuddleTranscript(
      speech,
      () => ({}) as MediaStreamTrack,
      session,
      "https://community.example",
      { channelId: "design" },
      controller.signal,
      () => true,
      () => true,
      report,
    );
    for (let i = 0; i < 260; i++)
      options?.continuous?.onItem(String(i), { final: `Utterance ${i}` });
    expect(
      pending.filter(({ delivery }) => delivery === "sending"),
    ).toHaveLength(8);
    expect(report).toHaveBeenCalled();
    const written = send.mock.calls.length;
    online = true;
    pending = [...stale];
    options?.continuous?.onItem("recovery", { final: "The relay is back." });
    expect(send).toHaveBeenCalledTimes(written + 1);
    expect(delivered).toHaveBeenCalledTimes(written + 1);
    expect(pending).toEqual(stale);
  } finally {
    controller.abort();
  }
});

it.each(["rejected", "expired", "expired without readback"] as const)(
  "bounds automatic transcript writes across repeated %s calls",
  async (mode) => {
    vi.useFakeTimers();
    const viewer = keypair();
    const relay = createRelaySession(null);
    const lifetime = new AbortController();
    const publishAttempts = vi.fn();
    let saved: readonly OutgoingEvent[] = [];
    const openOutbox = () =>
      createOutbox(
        viewer.pubkey,
        {
          sign: async (event) => signed(viewer, event),
          async publish(event, signal) {
            publishAttempts(event.content);
            if (mode === "rejected")
              throw new PublishRejected("Write rejected");
            await new Promise<never>((_, reject) => {
              if (signal?.aborted) reject(signal.reason);
              else
                signal?.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                });
            });
          },
        },
        {
          load: () => saved,
          save: (rows) => {
            saved = rows;
          },
        },
        { timeoutMs: 40 },
      );
    let journal = openOutbox();
    const canVerify = mode !== "expired without readback";
    let relayRecovered = canVerify;
    const readRemote = vi.fn(
      async (filters: readonly { ids?: readonly string[] }[]) => {
        if (!relayRecovered) throw new Error("Relay unavailable");
        const id = filters[0]?.ids?.[0];
        const receipt = journal.outbox
          .snapshot()
          .find(
            ({ event }) =>
              event.id === id && /utterance (?:0|1)$/.test(event.content),
          )?.signed;
        if (receipt) journal.observe([receipt]);
        return receipt ? [receipt] : [];
      },
    );
    const createSession = ({ outbox, local }: typeof journal) => ({
      ...relay.session,
      outbox,
      readRemote,
      channelWrites: createChannelWrites(
        outbox,
        relay.session.channels,
        { read: async () => [] },
        lifetime.signal,
        local,
      ),
    });
    let options: ListenOptions | undefined;
    const speech = {
      backend: () => "hosted",
      subscribe: () => () => {},
      listen(next: ListenOptions) {
        options = next;
        return { cancel() {} };
      },
    } as unknown as Speech;
    let call: AbortController | undefined;
    const dismissed = vi.fn();
    journal.outbox.observeDismiss(dismissed);
    try {
      for (let round = 0; round < 5; round++) {
        if (round === 4 && !canVerify) {
          journal.dispose();
          const unrelated = signed(viewer, {
            kind: 9,
            created_at: Math.floor(Date.now() / 1000),
            content: "An ordinary transcript with an uncertain receipt",
            tags: [
              ["h", "design"],
              ["buzz:message-source", "huddle-transcript"],
            ],
          });
          saved = [
            ...saved,
            { event: unrelated, signed: unrelated, delivery: "unknown" },
          ];
          journal = openOutbox();
          journal.outbox.observeDismiss(dismissed);
          await journal.outbox.ready();
          relayRecovered = true;
        }
        const { outbox, local } = journal;
        call = new AbortController();
        const hosted = startHostedHuddleTranscript(
          speech,
          () => ({}) as MediaStreamTrack,
          createSession(journal),
          "https://community.example",
          { channelId: "design" },
          call.signal,
          () => true,
          () => false,
          () => {},
        );
        for (let index = 0; index < 34; index++) {
          options?.continuous?.onItem(String(index), {
            final: `Call ${round}, utterance ${index}`,
          });
          await vi.advanceTimersByTimeAsync(100);
        }
        const pending = outbox.snapshot();
        if (relayRecovered) {
          expect(pending.length).toBeLessThanOrEqual(canVerify ? 8 : 9);
          if (mode !== "rejected") {
            expect(readRemote).toHaveBeenCalledWith(
              [
                {
                  ids: [expect.any(String)],
                  kinds: [9],
                  "#h": ["design"],
                  limit: 1,
                  consistency: "strong",
                },
              ],
              expect.anything(),
            );
            expect(
              local
                .snapshot()
                .some(
                  ({ event, delivery }) =>
                    delivery === "seen" &&
                    event.content.endsWith("utterance 0"),
                ),
            ).toBe(true);
          }
          expect(
            publishAttempts.mock.calls.some(
              ([content]) =>
                content.startsWith(`Call ${round}, utterance `) &&
                Number(content.split(" ").at(-1)) >= 20,
            ),
          ).toBe(true);
        } else {
          expect(pending).toHaveLength(Math.min(round + 1, 3) * 8);
        }
        expect(
          pending.every(
            ({ delivery }) =>
              delivery === (mode === "rejected" ? "failed" : "unknown"),
          ),
        ).toBe(true);
        if (round % 2 === 0) call.abort();
        else await hosted?.finish();
        if (relayRecovered) {
          await vi.waitFor(() =>
            expect(outbox.snapshot().map(({ event }) => event.content)).toEqual(
              canVerify
                ? []
                : ["An ordinary transcript with an uncertain receipt"],
            ),
          );
          if (mode !== "rejected") {
            expect(
              dismissed.mock.calls.some(([{ event }]) =>
                /utterance (?:0|1)$/.test(event.content),
              ),
            ).toBe(false);
          }
        }
        call.abort();
      }
      expect(() =>
        journal.outbox.send({
          kind: 9,
          content: "An ordinary chat message can still enter the outbox.",
          tags: [["h", "design"]],
        }),
      ).not.toThrow();
    } finally {
      call?.abort();
      lifetime.abort();
      journal.dispose();
      relay.dispose();
      vi.useRealTimers();
    }
  },
);
