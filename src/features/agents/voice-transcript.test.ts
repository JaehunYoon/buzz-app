import { expect, it, vi } from "vitest";
import type { AgentEventTemplate } from "./native";
import { streamVoiceTranscript } from "./voice-transcript";

it("updates one transcript during speech and gives the final edit a newer relay timestamp", async () => {
  vi.useFakeTimers({ now: 1_000 });
  try {
    const events: (AgentEventTemplate & { created_at: number })[] = [];
    const transcript = streamVoiceTranscript(
      {
        channelId: "conversation",
        root: "a".repeat(64),
        parentId: "b".repeat(64),
      },
      new AbortController().signal,
      () => true,
      async (event) => {
        const created_at = Math.floor(Date.now() / 1_000);
        events.push({ ...event, created_at });
        return { id: String(events.length), created_at };
      },
      async () => false,
    );
    transcript.append("One");
    await vi.advanceTimersByTimeAsync(0);
    transcript.append(" two");
    await vi.advanceTimersByTimeAsync(0);
    transcript.append(" three");
    transcript.append(" four");
    await vi.advanceTimersByTimeAsync(1_000);
    const done = transcript.finish("One two three four.");
    await vi.advanceTimersByTimeAsync(1_000);
    await done;

    expect(events).toEqual([
      {
        kind: 9,
        tags: [
          ["h", "conversation"],
          ["buzz:message-source", "huddle-transcript"],
          ["e", "a".repeat(64), "", "root"],
          ["e", "b".repeat(64), "", "reply"],
        ],
        content: "One",
        created_at: 1,
      },
      ...["One two", "One two three four", "One two three four."].map(
        (content, index) => ({
          kind: 40003,
          tags: [
            ["h", "conversation"],
            ["e", "1"],
          ],
          content,
          created_at: index + 1,
        }),
      ),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["Hello", "Hello there"])(
  "publishes the final transcript as a message after an unconfirmed partial (%s)",
  async (text) => {
    const id = "a".repeat(64);
    const publish = vi
      .fn<
        (
          event: AgentEventTemplate,
        ) => Promise<{ id: string; created_at: number }>
      >()
      .mockRejectedValueOnce(
        new Error(
          `Agent event ${id} unconfirmed; it may or may not have been accepted`,
        ),
      )
      .mockResolvedValueOnce({ id: "b".repeat(64), created_at: 2 });
    const transcript = streamVoiceTranscript(
      { channelId: "conversation" },
      new AbortController().signal,
      () => true,
      publish,
      async () => false,
    );
    transcript.append("Hello");
    await expect(transcript.finish(text)).resolves.toBe("b".repeat(64));
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 9, content: text }),
    );
  },
);

it("edits the relay-confirmed original after a lost partial receipt", async () => {
  const id = "a".repeat(64);
  const publish = vi
    .fn<
      (event: AgentEventTemplate) => Promise<{ id: string; created_at: number }>
    >()
    .mockRejectedValueOnce(
      new Error(
        `Agent event ${id} unconfirmed; it may or may not have been accepted`,
      ),
    )
    .mockResolvedValueOnce({ id: "b".repeat(64), created_at: 2 });
  const transcript = streamVoiceTranscript(
    { channelId: "conversation" },
    new AbortController().signal,
    () => true,
    publish,
    async (original: string) => original === id,
  );
  transcript.append("Hello");
  await expect(transcript.finish("Hello there")).resolves.toBe(id);
  expect(publish).toHaveBeenLastCalledWith({
    kind: 40003,
    content: "Hello there",
    tags: [
      ["h", "conversation"],
      ["e", id],
    ],
  });
});

it("cancels a buffered partial when partial transcripts are switched off and still applies the final", async () => {
  vi.useFakeTimers({ now: 1_000 });
  try {
    let live = true;
    const publish = vi.fn(async (_event: AgentEventTemplate) => ({
      id: "a".repeat(64),
      created_at: Math.floor(Date.now() / 1000),
    }));
    const transcript = streamVoiceTranscript(
      { channelId: "conversation" },
      new AbortController().signal,
      () => live,
      publish,
      async () => false,
    );
    transcript.append("One");
    await vi.advanceTimersByTimeAsync(0);
    transcript.append(" two");
    await vi.advanceTimersByTimeAsync(0);
    transcript.append(" three");
    live = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(publish).toHaveBeenCalledTimes(2);
    await transcript.finish("One two three.");
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 40003,
        content: "One two three.",
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("corrects an unconfirmed partial edit even when the final repeats the acknowledged text", async () => {
  vi.useFakeTimers({ now: 1000 });
  try {
    const id = "a".repeat(64);
    let visible = "";
    let latest = -1;
    const transcript = streamVoiceTranscript(
      { channelId: "conversation" },
      new AbortController().signal,
      () => true,
      async (event) => {
        const created_at = Math.floor(Date.now() / 1000);
        if (event.kind === 9 || created_at > latest) {
          visible = event.content;
          latest = event.kind === 9 ? -1 : created_at;
        }
        if (event.content === "Hello there")
          throw new Error(
            `Agent event ${"b".repeat(64)} unconfirmed; it may or may not have been accepted`,
          );
        return { id, created_at };
      },
      async () => true,
    );
    transcript.append("Hello");
    await vi.advanceTimersByTimeAsync(0);
    transcript.append(" there");
    await vi.advanceTimersByTimeAsync(0);
    expect(visible).toBe("Hello there");
    const done = transcript.finish("Hello");
    await vi.advanceTimersByTimeAsync(1000);
    await expect(done).resolves.toBe(id);
    expect(visible).toBe("Hello");
  } finally {
    vi.useRealTimers();
  }
});

it("retracts an in-flight partial when the provider finishes with silence", async () => {
  const id = "a".repeat(64);
  let complete!: (value: { id: string; created_at: number }) => void;
  const publish = vi
    .fn(async (_event: AgentEventTemplate) => ({ id, created_at: 1 }))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
  const transcript = streamVoiceTranscript(
    { channelId: "conversation" },
    new AbortController().signal,
    () => true,
    publish,
    async () => false,
  );
  transcript.append("Provisional words");
  const final = transcript.finish(" ");
  complete({ id, created_at: 1 });
  await expect(final).resolves.toBeUndefined();
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: 5,
      tags: expect.arrayContaining([["e", id]]),
    }),
  );
});
