// @vitest-environment node
import { expect, it, vi } from "vitest";
import { PROMPTS_BUDGET, sessionPrompts } from "./session-prompts";
import {
  removeStandaloneSessions,
  STANDALONE_DAYS,
  STANDALONE_PREFIX,
  standaloneSessions,
} from "./standalone-sessions";
import { localStore } from "./store";

const AGENT = "a".repeat(64);
const OTHER = "b".repeat(64);
const DAY = 86_400_000;
/** Agent storage over `items`; a second over the same items is the store
 * after a restart. */
const memory = (items = new Map<string, string>()) => {
  return localStore({
    get length() {
      return items.size;
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
  });
};

it("keeps each one-off turn's session once, with when it started", async () => {
  const storage = memory();
  let now = 1_000;
  const sessions = standaloneSessions(storage, "pi", AGENT, () => now);
  await sessions.add("s1");
  now = 2_000;
  await sessions.add("s2");
  await sessions.add("s1");
  expect(sessions.list()).toEqual([
    { id: "s1", at: 1_000 },
    { id: "s2", at: 2_000 },
  ]);
  // Each agent type and agent keeps its own.
  expect(standaloneSessions(storage, "claude-code", AGENT).list()).toEqual([]);
  expect(standaloneSessions(storage, "pi", OTHER).list()).toEqual([]);
});

it("outlasts the saved prompts dropping its sessions", async () => {
  const storage = memory();
  const prompts = sessionPrompts(storage, "pi", AGENT);
  await prompts.save("once", [], { at: 1, title: "", conversation: null });
  await standaloneSessions(storage, "pi", AGENT).add("once");
  for (const later of ["l1", "l2", "l3"])
    await prompts.save(later, [
      { label: "", text: later.repeat(PROMPTS_BUDGET / 6) },
    ]);
  expect(prompts.sessions().map(({ id }) => id)).not.toContain("once");
  expect(
    standaloneSessions(storage, "pi", AGENT)
      .list()
      .map(({ id }) => id),
  ).toEqual(["once"]);
});

it("keeps a session for as long as Usage reads back, then drops its day", async () => {
  const storage = memory();
  let now = 0;
  const sessions = standaloneSessions(storage, "pi", AGENT, () => now);
  await sessions.add("old");
  now = STANDALONE_DAYS * DAY;
  expect(sessions.list().map(({ id }) => id)).toEqual(["old"]);
  now += 1;
  expect(sessions.list()).toEqual([]);
  // Its day's value stays until all of that day is past keeping.
  await sessions.add("late");
  expect(storage.get(`${STANDALONE_PREFIX}pi:${AGENT}:0`)).not.toBeNull();
  now = (STANDALONE_DAYS + 1) * DAY;
  await sessions.add("new");
  expect(storage.get(`${STANDALONE_PREFIX}pi:${AGENT}:0`)).toBeNull();
  expect(
    JSON.parse(
      storage.get(`${STANDALONE_PREFIX}pi:${AGENT}:${STANDALONE_DAYS + 1}`) ??
        "",
    ),
  ).toEqual({ version: 1, sessions: [["new", now]] });
  expect(sessions.list().map(({ id }) => id)).toEqual(["late", "new"]);
});

it("keeps every session in the window, however often turns run", async () => {
  // One timer at its shortest interval, a minute, for 30 days: far past any
  // fixed count, and its oldest start must still be counted.
  const storage = memory();
  const start = 100 * DAY;
  const minutes = 30 * 1_440;
  for (let day = 0; day < 30; day += 1)
    await storage.set(
      `${STANDALONE_PREFIX}pi:${AGENT}:${100 + day}`,
      JSON.stringify({
        version: 1,
        sessions: Array.from({ length: 1_440 }, (_, minute) => [
          `s${day * 1_440 + minute}`,
          start + (day * 1_440 + minute) * 60_000,
        ]),
      }),
    );
  const sessions = standaloneSessions(
    storage,
    "pi",
    AGENT,
    () => start + minutes * 60_000,
  );
  await sessions.add("newest");
  const ids = sessions.list().map(({ id }) => id);
  expect(ids).toHaveLength(minutes + 1);
  expect(ids[0]).toBe("s0");
  expect(ids.at(-1)).toBe("newest");
  // Each turn rewrites only its own day's value.
  for (const key of storage.keys())
    expect(storage.get(key)?.length ?? 0).toBeLessThan(200_000);
});

it("keeps a saved turn key when another session joins its day", async () => {
  const storage = memory();
  let now = 5 * DAY;
  const key = `${STANDALONE_PREFIX}pi:${AGENT}:5`;
  await storage.set(
    key,
    JSON.stringify({ version: 1, sessions: [["s1", now, "timer/daily"]] }),
  );
  const sessions = standaloneSessions(storage, "pi", AGENT, () => now);
  now += 1;
  await sessions.add("s2");
  expect(sessions.list()).toEqual([
    { id: "s1", at: 5 * DAY, wake: "timer/daily" },
    { id: "s2", at: now },
  ]);
  expect(JSON.parse(storage.get(key) ?? "").sessions[0]).toEqual([
    "s1",
    5 * DAY,
    "timer/daily",
  ]);
});

it("drops damaged entries and reads a damaged value or key as none", async () => {
  const storage = memory();
  const now = Date.now();
  const key = `${STANDALONE_PREFIX}pi:${AGENT}:${Math.floor(now / DAY)}`;
  await storage.set(
    `${STANDALONE_PREFIX}pi:${AGENT}:soon`,
    JSON.stringify({ version: 1, sessions: [["bad key", now]] }),
  );
  await storage.set(
    key,
    JSON.stringify({
      version: 1,
      sessions: [
        ["ok", now],
        ["", 1],
        ["x".repeat(257), 1],
        [3, 1],
        ["t", "soon"],
      ],
    }),
  );
  expect(
    standaloneSessions(storage, "pi", AGENT)
      .list()
      .map(({ id }) => id),
  ).toEqual(["ok"]);
  await storage.set(key, "{");
  expect(standaloneSessions(storage, "pi", AGENT).list()).toEqual([]);
});

it("logs a failed save rather than throwing", async () => {
  const storage = memory();
  const failing = {
    ...storage,
    set: async () => {
      throw new Error("full");
    },
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      standaloneSessions(failing, "pi", AGENT).add("s"),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});

it("removes a membership's sessions of every agent type, and only its", async () => {
  const storage = memory();
  await standaloneSessions(storage, "pi", AGENT).add("p");
  await standaloneSessions(storage, "claude-code", AGENT).add("c");
  await standaloneSessions(storage, "pi", OTHER).add("o");
  await removeStandaloneSessions(storage, AGENT);
  expect(standaloneSessions(storage, "pi", AGENT).list()).toEqual([]);
  expect(standaloneSessions(storage, "claude-code", AGENT).list()).toEqual([]);
  expect(
    standaloneSessions(storage, "pi", OTHER)
      .list()
      .map(({ id }) => id),
  ).toEqual(["o"]);
});

it("keeps the key of the turn that started a session, alongside ones without", async () => {
  const storage = memory();
  let now = 1_000;
  const sessions = standaloneSessions(storage, "goose", AGENT, () => now);
  await sessions.add("s1", "timer/daily");
  now = 2_000;
  await sessions.add("s2");
  expect(sessions.list()).toEqual([
    { id: "s1", at: 1_000, wake: "timer/daily" },
    { id: "s2", at: 2_000 },
  ]);
});

it("keeps a session whose saved turn key is damaged, without its key", async () => {
  const storage = memory();
  // Midday UTC, so every entry and the later add share one day's value.
  const at = Date.UTC(2026, 0, 15, 12);
  const key = `${STANDALONE_PREFIX}goose:${AGENT}:${Math.floor(at / DAY)}`;
  const saved = [
    ["good", at, "watch/pr"],
    ["number", at + 1, 7],
    ["long", at + 2, "x".repeat(300)],
    ["extra", at + 3, "timer/a", "more"],
  ];
  await storage.set(key, JSON.stringify({ version: 1, sessions: saved }));
  const sessions = standaloneSessions(storage, "goose", AGENT, () => at + 4);
  // Each still counts; a key that is not a short string reads as none.
  expect(sessions.list()).toEqual([
    { id: "good", at, wake: "watch/pr" },
    { id: "number", at: at + 1 },
    { id: "long", at: at + 2 },
    { id: "extra", at: at + 3, wake: "timer/a" },
  ]);
  // A later turn rewrites the day with every entry as it was saved.
  await sessions.add("next");
  expect(JSON.parse(storage.get(key) ?? "").sessions).toEqual([
    ...saved,
    ["next", at + 4],
  ]);
});

it("keeps a one-off turn's recorded usage with its session, replaced when recorded again", async () => {
  const storage = memory();
  const at = Date.UTC(2026, 0, 15, 12);
  const sessions = standaloneSessions(storage, "codex", AGENT, () => at + 9);
  const usage = {
    lastAt: at + 5,
    gaps: [],
    observations: [
      {
        at: at + 1,
        model: "gpt-a",
        tokens: { input: 900, output: 20, cacheRead: 100, cacheWrite: 0 },
      },
      { at: at + 2, model: "gpt-b", tokens: { output: 7 } },
    ],
  };
  await sessions.record("t1", at, usage, "timer/daily");
  // An entry saved before usage was recorded, as a kept thread's.
  await sessions.add("kept", "watch/pr");
  expect(sessions.list()).toEqual([
    { id: "t1", at, wake: "timer/daily", usage },
    { id: "kept", at: at + 9, wake: "watch/pr" },
  ]);
  // A late subagent's response: the record is replaced, never doubled.
  const later = {
    lastAt: at + 8,
    gaps: ["child"],
    observations: [
      ...usage.observations,
      { at: at + 8, model: "gpt-c", tokens: { input: 1, output: 1 } },
    ],
  };
  await sessions.record("t1", at, later, "timer/daily");
  expect(sessions.list().filter(({ id }) => id === "t1")).toEqual([
    { id: "t1", at, wake: "timer/daily", usage: later },
  ]);
  // A damaged record reads as none, and the session still lists.
  const key = `${STANDALONE_PREFIX}codex:${AGENT}:${Math.floor(at / DAY)}`;
  await storage.set(
    key,
    JSON.stringify({
      version: 1,
      sessions: [["t2", at, null, { v: 1, last: at, obs: [["x"]] }]],
    }),
  );
  expect(sessions.list()).toEqual([{ id: "t2", at }]);
});

it("expires the days past keeping with nothing added, every agent's of the type", async () => {
  const storage = memory();
  let now = 0;
  await standaloneSessions(storage, "codex", AGENT, () => now).add("a");
  await standaloneSessions(storage, "codex", OTHER, () => now).add("o");
  await standaloneSessions(storage, "pi", AGENT, () => now).add("p");
  now = (STANDALONE_DAYS + 1) * DAY;
  const dropped: string[][] = [];
  // As while Usage is off: no turn is recorded, and what is past still goes.
  await standaloneSessions(storage, "codex", AGENT, () => now).expire(
    async (ids) => void dropped.push(ids),
  );
  expect(dropped.flat().sort()).toEqual(["a", "o"]);
  expect(
    storage.keys().filter((key) => key.startsWith(STANDALONE_PREFIX)),
  ).toEqual([`${STANDALONE_PREFIX}pi:${AGENT}:0`]);
});

it("keeps a past day of kept sessions through a failed drop and a restart, until a drop succeeds", async () => {
  const items = new Map<string, string>();
  let now = 0;
  const sessions = standaloneSessions(memory(items), "codex", AGENT, () => now);
  // Kept by an earlier build, which recorded no usage, on the same day as a
  // turn whose usage was recorded.
  await sessions.add("old", "timer/daily");
  await sessions.add("older");
  await sessions.record(
    "temporary",
    0,
    { lastAt: 1, gaps: [], observations: [] },
    "timer/daily",
  );
  now = (STANDALONE_DAYS + 2) * DAY;
  // Recorded usage only: its day goes with no drop.
  await sessions.record("only usage", DAY, {
    lastAt: DAY,
    gaps: [],
    observations: [],
  });
  const dropped: string[][] = [];
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await sessions.expire(async (ids) => {
    dropped.push(ids);
    throw new Error("busy");
  });
  expect(error).toHaveBeenCalledTimes(1);
  error.mockRestore();
  // Only the kept sessions stay for the retry; the recorded usage is gone.
  const day = () =>
    JSON.parse(items.get(`${STANDALONE_PREFIX}codex:${AGENT}:0`) ?? "null")
      ?.sessions;
  expect(day()).toEqual([
    ["old", 0, "timer/daily"],
    ["older", 0],
  ]);
  expect(items.has(`${STANDALONE_PREFIX}codex:${AGENT}:1`)).toBe(false);
  expect(sessions.list()).toEqual([]);
  // After a restart, the next turn tries again with the same ids.
  const restarted = standaloneSessions(
    memory(items),
    "codex",
    AGENT,
    () => now,
  );
  await restarted.expire(async (ids) => void dropped.push(ids));
  expect(dropped).toEqual([
    ["old", "older"],
    ["old", "older"],
  ]);
  expect(
    [...items.keys()].filter((key) => key.startsWith(STANDALONE_PREFIX)),
  ).toEqual([]);
});

it("keeps a removed agent's Codex days until another Codex agent's turn expires them", async () => {
  const storage = memory();
  let now = 0;
  const removed = standaloneSessions(storage, "codex", AGENT, () => now);
  await removed.add("theirs");
  await standaloneSessions(storage, "pi", AGENT, () => now).add("pi");
  await removeStandaloneSessions(storage, AGENT);
  // Codex deletes what the kept sessions left, so their record stays for
  // it; the same agent's Pi day goes at once.
  expect(removed.list().map(({ id }) => id)).toEqual(["theirs"]);
  expect(storage.get(`${STANDALONE_PREFIX}pi:${AGENT}:0`)).toBeNull();
  now = (STANDALONE_DAYS + 1) * DAY;
  const dropped: string[][] = [];
  await standaloneSessions(storage, "codex", OTHER, () => now).expire(
    async (ids) => void dropped.push(ids),
  );
  expect(dropped).toEqual([["theirs"]]);
  expect(storage.get(`${STANDALONE_PREFIX}codex:${AGENT}:0`)).toBeNull();
});
