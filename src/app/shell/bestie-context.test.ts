import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenAttempt } from "../../features/navigation/controller";
import type { RelaySession } from "../../features/relay/session";
import { type BestieFocusRequest, bestieFocusRequests } from "./bestie-context";

const request = (id: string) => {
  const controller = new AbortController();
  const signal = controller.signal;
  const listeners = vi.spyOn(signal, "addEventListener");
  const removed = vi.spyOn(signal, "removeEventListener");
  const value: BestieFocusRequest = {
    attempt: { id, signal } as unknown as OpenAttempt,
    session: {} as RelaySession,
    channelId: "dm",
    inScope: () => true,
    cancelled: () => false,
    expires: performance.now() + 1000,
  };
  /** Its abort listener is still attached. */
  const listening = () =>
    listeners.mock.calls.filter(([type]) => type === "abort").length >
    removed.mock.calls.filter(([type]) => type === "abort").length;
  return { value, controller, listening };
};

afterEach(() => {
  bestieFocusRequests.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("bestieFocusRequests", () => {
  it("a cleared request lets go of its expiry timer and abort listener", () => {
    vi.useFakeTimers();
    const before = vi.getTimerCount();
    const a = request("a");
    bestieFocusRequests.post(a.value);
    expect(vi.getTimerCount()).toBe(before + 1);
    expect(a.listening()).toBe(true);
    bestieFocusRequests.clear(a.value);
    expect(bestieFocusRequests.snapshot()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(before);
    expect(a.listening()).toBe(false);
  });

  it("a request posted while the last is announced replaces it, and only it keeps a timer and listener", () => {
    vi.useFakeTimers();
    const before = vi.getTimerCount();
    const a = request("a");
    const b = request("b");
    const unsubscribe = bestieFocusRequests.subscribe(() => {
      if (bestieFocusRequests.snapshot() === a.value)
        bestieFocusRequests.post(b.value);
    });
    bestieFocusRequests.post(a.value);
    unsubscribe();
    bestieFocusRequests.clear(a.value);
    expect(bestieFocusRequests.snapshot()).toBe(b.value);
    expect(vi.getTimerCount()).toBe(before + 1);
    expect(a.listening()).toBe(false);
    expect(b.listening()).toBe(true);
    // B still clears itself when its attempt is aborted.
    b.controller.abort();
    expect(bestieFocusRequests.snapshot()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(before);
  });

  it("a request still clears itself when it expires", () => {
    vi.useFakeTimers();
    const a = request("a");
    bestieFocusRequests.post(a.value);
    vi.advanceTimersByTime(1000);
    expect(bestieFocusRequests.snapshot()).toBeUndefined();
    expect(a.listening()).toBe(false);
  });
});
