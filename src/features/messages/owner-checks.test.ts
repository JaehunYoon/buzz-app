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

it("waits for a key that comes to need a check during the wait", async () => {
  const a = deferred();
  const b = deferred();
  let keys = ["a"];
  const pending = new Map([
    ["a", a.promise],
    ["b", b.promise],
  ]);
  let settled = false;
  const done = ownerChecks(
    {
      ownerPending: (key) =>
        key === "a" && settled ? undefined : pending.get(key),
    },
    () => keys,
    new AbortController().signal,
  );
  // While "a" is checked, "b" becomes one Send must ask about.
  keys = ["a", "b"];
  settled = true;
  a.resolve();
  let result: unknown;
  void Promise.resolve(done).then((value) => {
    result = value;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(result).toBeUndefined();
  pending.delete("b");
  b.resolve();
  await expect(done).resolves.toEqual({ waited: true, unfinished: [] });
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

it("gives up on a stream of newer heads, naming only keys still being checked", async () => {
  // Each read finds a newer head with a check that settles at once; "b"'s
  // single check settles in the first round.
  let bAsked = 0;
  const profiles = {
    ownerPending: (key: string) =>
      key === "a" || !bAsked++ ? Promise.resolve() : undefined,
  };
  await expect(
    ownerChecks(profiles, ["a", "b"], new AbortController().signal),
  ).resolves.toEqual({ waited: true, unfinished: ["a"] });
});

it("observes a check it reads only to give up, so its failure is never unhandled", async () => {
  let asked = 0;
  const late = deferred();
  // Four heads that settle, then a fifth whose check it doesn't wait for.
  const profiles = {
    ownerPending: () => (asked++ < 4 ? Promise.resolve() : late.promise),
  };
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    await expect(
      ownerChecks(profiles, ["a"], new AbortController().signal),
    ).resolves.toEqual({ waited: true, unfinished: ["a"] });
    late.reject(new Error("check failed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", unhandled);
  }
});

it("checks once more after the last round, so a settled stream reads checked", async () => {
  let asked = 0;
  // Four heads in a row, then none: the fourth round's check settles.
  const profiles = {
    ownerPending: () => (asked++ < 4 ? Promise.resolve() : undefined),
  };
  await expect(
    ownerChecks(profiles, ["a"], new AbortController().signal),
  ).resolves.toEqual({ waited: true, unfinished: [] });
});

it("keeps one deadline across newer heads", async () => {
  vi.useFakeTimers();
  // The first head's check settles after 600 ms; the next never does.
  const settled = new Promise<void>((resolve) => setTimeout(resolve, 600));
  let asked = 0;
  const done = ownerChecks(
    { ownerPending: () => (asked++ ? deferred().promise : settled) },
    ["a"],
    new AbortController().signal,
    { timeoutMs: 1_000 },
  );
  let result: unknown;
  void Promise.resolve(done).then((value) => {
    result = value;
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(result).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(result).toEqual({ waited: true, unfinished: ["a"] });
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
