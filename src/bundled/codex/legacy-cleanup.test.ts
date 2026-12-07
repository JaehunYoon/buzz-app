// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
  CLEANUP_PREFIX,
  STANDALONE_DAYS,
  STANDALONE_PREFIX,
  standaloneSessions,
} from "../../features/agents/standalone-sessions";
import { localStore } from "../../features/agents/store";
import { CLEANUP_DEADLINE_MS, LegacyCleanup } from "./legacy-cleanup";
import { Refused } from "./rpc";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  // Raced by every request; one left unsettled is never an unhandled rejection.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

const AGENT = "a".repeat(64);
const DAY = 86_400_000;
const memory = (items: Map<string, string>) =>
  localStore({
    get length() {
      return items.size;
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
  });
/** The ids still to clean up, oldest first. */
const left = (items: Map<string, string>) =>
  [...items]
    .filter(([key]) => key.startsWith(`${CLEANUP_PREFIX}codex:`))
    .flatMap(
      ([, text]) =>
        (JSON.parse(text) as { sessions: [string, number][] }).sessions,
    )
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => id);
/** Storage holding the sessions an earlier build kept, one a minute on
 * day 0, and now past keeping. */
async function kept(ids: string[]) {
  const items = new Map<string, string>();
  for (const [index, id] of ids.entries())
    await standaloneSessions(
      memory(items),
      "codex",
      AGENT,
      () => index * 60_000,
    ).add(id, "timer/daily");
  return items;
}
const later = () => (STANDALONE_DAYS + 1) * DAY;
/** A stand-in app-server of the pass's own: each `thread/delete` waits for
 * the test, unless `answer` settles it. */
function servers(answer?: (id: string) => Promise<unknown>) {
  const opened: {
    requests: { method: string; params: unknown; deadline?: number }[];
    closed: boolean;
  }[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<unknown>>>();
  const open = vi.fn(async () => {
    const server = { requests: [] as never[], closed: false };
    opened.push(server);
    const closing = deferred<never>();
    return {
      request: <T>(method: string, params?: unknown, deadline?: number) => {
        (server.requests as unknown[]).push({ method, params, deadline });
        const id = (params as { threadId: string }).threadId;
        const reply = answer?.(id) ?? pending.get(id)?.promise;
        let settled: Promise<unknown>;
        if (reply) settled = reply;
        else {
          const waiting = deferred<unknown>();
          pending.set(id, waiting);
          settled = waiting.promise;
        }
        return Promise.race([settled, closing.promise]) as Promise<T>;
      },
      close: vi.fn(async () => {
        server.closed = true;
        closing.reject(new Error("Codex connection closed"));
      }),
    };
  });
  return { open, opened, pending };
}
const deletes = (server?: {
  requests: { method: string; params: unknown }[];
}) =>
  (server?.requests ?? [])
    .filter(({ method }) => method === "thread/delete")
    .map(({ params }) => (params as { threadId: string }).threadId);

it("deletes at most a pass's limit, oldest first, on a server of its own that it closes, counting one Codex no longer has as done", async () => {
  const items = await kept(["a", "b", "c", "d"]);
  const { open, opened } = servers(async (id) => {
    if (id === "b") throw new Refused(`no rollout found for thread id ${id}`);
    return {};
  });
  const cleanup = new LegacyCleanup(memory(items), open, () => false, 3, later);
  await expect(cleanup.run()).resolves.toEqual({ deleted: 3, left: 1 });
  expect(open).toHaveBeenCalledTimes(1);
  expect(deletes(opened[0])).toEqual(["a", "b", "c"]);
  expect(opened[0]?.requests[0]?.deadline).toBe(CLEANUP_DEADLINE_MS);
  expect(opened[0]?.closed).toBe(true);
  expect(left(items)).toEqual(["d"]);
});

it("counts a delete as done only when Codex says that thread's rollout is absent, keeping one whose absence reply names another thread", async () => {
  const items = await kept(["a", "b", "c"]);
  const { open } = servers(async (id) => {
    if (id === "a") throw new Refused("no rollout found for thread id other");
    if (id === "b") throw new Refused("no rollout found");
    throw new Refused(`no rollout found for thread id ${id}`);
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const cleanup = new LegacyCleanup(
    memory(items),
    open,
    () => false,
    10,
    later,
  );
  await expect(cleanup.run()).resolves.toEqual({ deleted: 1, left: 2 });
  error.mockRestore();
  // Reopened, the two whose absence was not confirmed are still due.
  expect(left(items)).toEqual(["a", "b"]);
  expect(standaloneSessions(memory(items), "codex", "", later).due()).toBe(2);
});

it("keeps a refused delete's id for a later pass, which retries it", async () => {
  const items = await kept(["a", "b"]);
  let refusing = true;
  const { open, opened } = servers(async (id) => {
    if (refusing && id === "a") throw new Refused("database is locked");
    return {};
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const cleanup = new LegacyCleanup(
    memory(items),
    open,
    () => false,
    10,
    later,
  );
  await expect(cleanup.run()).resolves.toEqual({ deleted: 1, left: 1 });
  expect(error).toHaveBeenCalledWith(
    "A past one-off session was kept",
    expect.any(Refused),
  );
  error.mockRestore();
  expect(left(items)).toEqual(["a"]);
  refusing = false;
  await expect(cleanup.run()).resolves.toEqual({ deleted: 1, left: 0 });
  expect(deletes(opened[1])).toEqual(["a"]);
  expect(left(items)).toEqual([]);
});

it("starts no pass and opens no server while work runs or when nothing is due, and runs one pass at a time", async () => {
  const items = await kept(["a"]);
  const { open, pending } = servers();
  let busy = true;
  const cleanup = new LegacyCleanup(memory(items), open, () => busy, 10, later);
  expect(cleanup.run()).toBeUndefined();
  expect(open).not.toHaveBeenCalled();
  busy = false;
  const pass = cleanup.run();
  expect(pass).toBeDefined();
  await vi.waitFor(() => expect(pending.has("a")).toBe(true));
  // One pass at a time.
  expect(cleanup.run()).toBeUndefined();
  pending.get("a")?.resolve({});
  await expect(pass).resolves.toEqual({ deleted: 1, left: 0 });
  // Nothing left due: the next pass opens no server.
  await expect(cleanup.run()).resolves.toEqual({ deleted: 0, left: 0 });
  expect(open).toHaveBeenCalledTimes(1);
});

it("expires every agent's days past keeping with no one-off turn to run it, Usage on or off", async () => {
  const items = new Map<string, string>();
  await standaloneSessions(memory(items), "codex", AGENT, () => 0).record(
    "temporary",
    0,
    { lastAt: 1, gaps: [], observations: [] },
    "timer/daily",
  );
  const { open } = servers();
  const cleanup = new LegacyCleanup(
    memory(items),
    open,
    () => false,
    10,
    later,
  );
  await expect(cleanup.run()).resolves.toEqual({ deleted: 0, left: 0 });
  expect(
    [...items.keys()].filter((key) => key.startsWith(STANDALONE_PREFIX)),
  ).toEqual([]);
  expect(open).not.toHaveBeenCalled();
});

it("never deletes a one-off turn recorded in a form it cannot read, a newer build's, beside a turn recorded after a restart", async () => {
  const items = new Map<string, string>();
  items.set(
    `${STANDALONE_PREFIX}codex:${AGENT}:0`,
    JSON.stringify({
      version: 1,
      sessions: [["newer", 0, "timer/daily", { v: 2, turns: [] }]],
    }),
  );
  await standaloneSessions(memory(items), "codex", AGENT, () => 5).record(
    "valid",
    1,
    { lastAt: 2, gaps: [], observations: [] },
    "watch/pr",
  );
  const { open } = servers(async () => ({}));
  for (const now of [() => DAY, later])
    await expect(
      new LegacyCleanup(memory(items), open, () => false, 10, now).run(),
    ).resolves.toEqual({ deleted: 0, left: 0 });
  expect(open).not.toHaveBeenCalled();
  expect(left(items)).toEqual([]);
});

it("yields to work that starts mid-delete: closes its server, keeps that id and asks for no other, and a later pass retries it", async () => {
  const items = await kept(["a", "b"]);
  const { open, opened, pending } = servers();
  let busy = false;
  const cleanup = new LegacyCleanup(memory(items), open, () => busy, 10, later);
  const pass = cleanup.run();
  await vi.waitFor(() => expect(pending.has("a")).toBe(true));
  // A foreground turn arrives while Codex works on the delete.
  busy = true;
  cleanup.yield();
  await expect(pass).resolves.toEqual({ deleted: 0, left: 2 });
  expect(opened[0]?.closed).toBe(true);
  expect(deletes(opened[0])).toEqual(["a"]);
  expect(left(items)).toEqual(["a", "b"]);
  // Work still runs: no pass.
  expect(cleanup.run()).toBeUndefined();
  busy = false;
  // The cut-short delete may have finished in Codex: the retry finds no
  // rollout, which counts as done.
  pending.get("a")?.reject(new Refused("no rollout found for thread id a"));
  const next = cleanup.run();
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  await vi.waitFor(() => expect(pending.has("b")).toBe(true));
  pending.get("b")?.resolve({});
  await expect(next).resolves.toEqual({ deleted: 2, left: 0 });
  expect(deletes(opened[1])).toEqual(["a", "b"]);
});

it("stops between deletes once work runs, and once disposed opens nothing", async () => {
  const items = await kept(["a", "b", "c"]);
  let busy = false;
  const { open, opened } = servers(async (id) => {
    if (id === "a") busy = true;
    return {};
  });
  const cleanup = new LegacyCleanup(memory(items), open, () => busy, 10, later);
  await expect(cleanup.run()).resolves.toEqual({ deleted: 1, left: 2 });
  expect(deletes(opened[0])).toEqual(["a"]);
  busy = false;
  cleanup.dispose();
  expect(cleanup.run()).toBeUndefined();
  expect(open).toHaveBeenCalledTimes(1);
});
