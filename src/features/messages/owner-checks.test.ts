import { afterEach, expect, it, vi } from "vitest";
import { ownerChecks } from "./owner-checks";

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
});

it("asks nothing and waits for nothing when no check is pending", async () => {
  const onWait = vi.fn();
  // At once, not in a promise, so a send with nothing to check runs as before.
  expect(
    ownerChecks(
      { ownerPending: () => undefined },
      ["a"],
      new AbortController().signal,
      { onWait },
    ),
  ).toEqual({ waited: false, unfinished: [] });
  expect(onWait).not.toHaveBeenCalled();
});

it("waits only for the keys asked about, and for a newer head's check after the first", async () => {
  const checks = new Map([["a", [deferred(), deferred()]]]);
  const asked: string[] = [];
  const profiles = {
    ownerPending: (key: string) => {
      asked.push(key);
      return checks.get(key)?.[0]?.promise;
    },
  };
  const onWait = vi.fn();
  const done = ownerChecks(profiles, ["a", "b"], new AbortController().signal, {
    onWait,
  });
  expect(onWait).toHaveBeenCalledTimes(1);
  // A newer head replaced the first while it was being checked.
  const first = checks.get("a")?.shift();
  first?.resolve();
  await vi.waitFor(() =>
    expect(asked.filter((key) => key === "a")).toHaveLength(2),
  );
  checks.get("a")?.shift()?.resolve();
  await expect(done).resolves.toEqual({ waited: true, unfinished: [] });
  expect(onWait).toHaveBeenCalledTimes(1);
  expect(new Set(asked)).toEqual(new Set(["a", "b"]));
});

it("names the keys whose check could not finish", async () => {
  const a = deferred();
  const b = deferred();
  const pending = new Map([
    ["a", a.promise],
    ["b", b.promise],
  ]);
  const done = ownerChecks(
    { ownerPending: (key) => pending.get(key) },
    ["a", "b"],
    new AbortController().signal,
  );
  a.resolve();
  b.reject(new Error("check failed"));
  await expect(done).resolves.toEqual({ waited: true, unfinished: ["b"] });
});

it("gives up after the timeout, naming the keys still being checked", async () => {
  vi.useFakeTimers();
  const pending = deferred();
  const done = ownerChecks(
    { ownerPending: () => pending.promise },
    ["a"],
    new AbortController().signal,
    { timeoutMs: 1_000 },
  );
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(done).resolves.toEqual({ waited: true, unfinished: ["a"] });
});

it("rejects with the attempt's reason once it aborts", async () => {
  const attempt = new AbortController();
  const done = ownerChecks(
    { ownerPending: () => deferred().promise },
    ["a"],
    attempt.signal,
  );
  attempt.abort(new Error("cancelled"));
  await expect(done).rejects.toThrow("cancelled");
});
