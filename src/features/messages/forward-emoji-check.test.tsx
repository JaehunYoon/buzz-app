// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import { FORWARD_EMOJI_FRESH_MS } from "../relay/emoji-directory";
import { confirmForwardEmoji, settleEmojiCheck } from "./resolve-forward";
import type { ChannelMessage } from "../relay/contracts";
import { useForwardEmojiCheck } from "./use-forward-emoji-check";

/** A stand-in catalog: verify() starts a read; change() publishes its result. */
function catalog(initial: object = { status: "idle" }) {
  let state = initial;
  const listeners = new Set<() => void>();
  const emoji = {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    verify: vi.fn(async () => {}),
    change(next: object) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
  };
  return { emoji, session: { emoji } as unknown as RelaySession };
}
const ready = () => ({ status: "ready", verifiedAt: Date.now() });

it("huddle composer: waits for a cold catalog to load before answering, then resolves", async () => {
  const { emoji, session } = catalog();
  let done = false;
  const settled = settleEmojiCheck(session, new AbortController().signal).then(
    () => {
      done = true;
    },
  );
  expect(emoji.verify).toHaveBeenCalledOnce();
  await Promise.resolve();
  expect(done).toBe(false);
  // A transient failure keeps waiting under the catalog's own retries.
  emoji.change({ status: "error", error: "offline", transient: true });
  await Promise.resolve();
  expect(done).toBe(false);
  emoji.change(ready());
  await settled;
  expect(done).toBe(true);
});
it("huddle composer: a permanent failure or a fresh catalog answers at once; abort throws", async () => {
  const failed = catalog({ status: "error", error: "denied" });
  await settleEmojiCheck(failed.session, new AbortController().signal);
  const fresh = catalog(ready());
  await settleEmojiCheck(fresh.session, new AbortController().signal);
  // A stale confirmation is not settled: it waits for the new check.
  const stale = catalog({ status: "ready", verifiedAt: 0 });
  const controller = new AbortController();
  const waiting = settleEmojiCheck(stale.session, controller.signal);
  controller.abort();
  await expect(waiting).rejects.toThrow();
});
it("huddle composer: with no bound, a late result still arrives", async () => {
  vi.useFakeTimers();
  try {
    const { emoji, session } = catalog();
    let done = false;
    const settled = settleEmojiCheck(
      session,
      new AbortController().signal,
    ).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(done).toBe(false);
    emoji.change(ready());
    await settled;
    expect(done).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
it("queued follow-up: gives up after its bound and lets forwardProblem report", async () => {
  vi.useFakeTimers();
  try {
    const { session } = catalog();
    const settled = settleEmojiCheck(session, new AbortController().signal, {
      timeoutMs: 1000,
    });
    vi.advanceTimersByTime(1000);
    await expect(settled).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
it("dialog and attached composer: verify once per opened forward, re-render on catalog change", () => {
  const { emoji, session } = catalog();
  let renders = 0;
  const { rerender } = renderHook(
    ({ has }) => {
      renders++;
      useForwardEmojiCheck(session, has);
    },
    { initialProps: { has: true } },
  );
  rerender({ has: true });
  expect(emoji.verify).toHaveBeenCalledOnce();
  const before = renders;
  act(() => emoji.change(ready()));
  expect(renders).toBeGreaterThan(before);
  expect(emoji.verify).toHaveBeenCalledOnce();
  const none = catalog();
  renderHook(() => useForwardEmojiCheck(none.session, false));
  expect(none.emoji.verify).not.toHaveBeenCalled();
});
it("an open forward re-verifies once its confirmation goes stale", () => {
  vi.useFakeTimers();
  try {
    const { emoji, session } = catalog(ready());
    renderHook(() => useForwardEmojiCheck(session, true));
    expect(emoji.verify).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(FORWARD_EMOJI_FRESH_MS - 1);
    expect(emoji.verify).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(2);
    expect(emoji.verify).toHaveBeenCalledTimes(2);
    // Each new confirmation schedules the next recheck.
    act(() => emoji.change(ready()));
    vi.advanceTimersByTime(FORWARD_EMOJI_FRESH_MS + 1);
    expect(emoji.verify).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
it("a forward with only externally hosted emoji never waits on the catalog", async () => {
  const { emoji, session } = catalog({
    status: "error",
    error: "offline",
    transient: true,
  });
  const checks = vi.fn(() => false);
  Object.assign(session, { messages: { forwardChecksEmoji: checks } });
  const row = {} as ChannelMessage;
  await confirmForwardEmoji(
    session,
    row,
    "Author",
    new AbortController().signal,
  );
  expect(checks).toHaveBeenCalledWith(row, "Author");
  expect(emoji.verify).not.toHaveBeenCalled();
  // Relay-hosted emoji wait for this check's fresh read.
  checks.mockReturnValue(true);
  let done = false;
  const waiting = confirmForwardEmoji(
    session,
    row,
    "Author",
    new AbortController().signal,
  ).then(() => {
    done = true;
  });
  await Promise.resolve();
  expect(emoji.verify).toHaveBeenCalledOnce();
  expect(done).toBe(false);
  emoji.change(ready());
  await waiting;
  expect(done).toBe(true);
});
it("a Send's check starts its own read, even while a preview read is out", async () => {
  const { emoji, session } = catalog();
  Object.assign(session, { messages: { forwardChecksEmoji: () => true } });
  void confirmForwardEmoji(
    session,
    {} as ChannelMessage,
    "Author",
    new AbortController().signal,
    true,
  );
  expect(emoji.verify).toHaveBeenCalledWith(true);
});
