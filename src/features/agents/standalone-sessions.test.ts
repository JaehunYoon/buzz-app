// @vitest-environment node
import { expect, it, vi } from "vitest";
import { PROMPTS_BUDGET, sessionPrompts } from "./session-prompts";
import {
  removeStandaloneSessions,
  STANDALONE_DAYS,
  STANDALONE_PREFIX,
  standaloneEnds,
  standaloneSessions,
} from "./standalone-sessions";
import { fileStore } from "./state";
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
});

it("keeps a turn's last record until its replacement is saved, in its value or a later one, and lists a retry once", async () => {
  const at = Date.UTC(2026, 0, 15, 12);
  const key = `${STANDALONE_PREFIX}codex:${AGENT}:${Math.floor(at / DAY)}`;
  const usage = (input: number) => ({
    lastAt: at + 2,
    gaps: [],
    observations: [{ at: at + 1, model: "gpt-a", tokens: { input } }],
  });
  /** The native files; a save `refuse` picks fails once, as a full disk. */
  const disk = new Map<string, string>();
  let refuse: ((key: string, value: string | null) => boolean) | undefined;
  /** Opened as after a restart, over what was saved. */
  const opened = () =>
    standaloneSessions(
      fileStore(new Map(disk), async (key, value) => {
        if (refuse?.(key, value)) {
          refuse = undefined;
          throw new Error("disk full");
        }
        if (value === null) disk.delete(key);
        else disk.set(key, value);
      }),
      "codex",
      AGENT,
      () => at + 9,
    );
  const listed = () =>
    opened()
      .list()
      .map(({ id, usage }) => [id, usage?.observations[0]?.tokens.input])
      .sort();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await opened().record("known", at, usage(1), "timer/known");
  await opened().record("neighbor", at, usage(2), "watch/neighbor");
  // The retry's save fails: the turn keeps what was saved of it.
  refuse = () => true;
  await opened().record("known", at, usage(3), "timer/known");
  expect(listed()).toEqual([
    ["known", 1],
    ["neighbor", 2],
  ]);
  // Moved to a later value: one whose save fails leaves the earlier one, and
  // once saved, so is the turn, even when its earlier copy stays.
  const [known, neighbor] = JSON.parse(disk.get(key) ?? "null").sessions;
  disk.set(key, JSON.stringify({ version: 1, sessions: [known] }));
  disk.set(`${key}:1`, JSON.stringify({ version: 1, sessions: [neighbor] }));
  refuse = (found) => found === `${key}:1`;
  await opened().record("known", at, usage(4), "timer/known");
  expect(listed()).toEqual([
    ["known", 1],
    ["neighbor", 2],
  ]);
  refuse = (found) => found === key;
  await opened().record("known", at, usage(5), "timer/known");
  expect(listed()).toEqual([
    ["known", 5],
    ["neighbor", 2],
  ]);
  await opened().record("known", at, usage(6), "timer/known");
  expect(listed()).toEqual([
    ["known", 6],
    ["neighbor", 2],
  ]);
  // Each failed save was logged, never thrown.
  expect(error).toHaveBeenCalled();
  error.mockRestore();
});

it("reads a turn an earlier build recorded in its form, with its times, unknown counts, gaps and key, until its record ends", async () => {
  const items = new Map<string, string>();
  const at = Date.UTC(2026, 0, 15, 12);
  // As 0908e5f21d's `record` saved this turn.
  items.set(
    `${STANDALONE_PREFIX}codex:${AGENT}:20468`,
    '{"version":1,"sessions":[["earlier",1768478400000,"timer/daily",{"v":1,"last":1768478400005,"obs":[[1768478400001,"gpt-a",900,20,100,0],[1768478400002,"gpt-b",null,7,null,null]],"gaps":["child"]}]]}',
  );
  let now = at + 9;
  const sessions = standaloneSessions(memory(items), "codex", AGENT, () => now);
  await sessions.record(
    "later",
    at + 3,
    { lastAt: at + 4, gaps: [], observations: [] },
    "watch/pr",
  );
  expect(sessions.list()).toEqual([
    {
      id: "earlier",
      at,
      wake: "timer/daily",
      usage: {
        lastAt: at + 5,
        gaps: ["child"],
        observations: [
          {
            at: at + 1,
            model: "gpt-a",
            tokens: { input: 900, output: 20, cacheRead: 100, cacheWrite: 0 },
          },
          { at: at + 2, model: "gpt-b", tokens: { output: 7 } },
        ],
      },
    },
    {
      id: "later",
      at: at + 3,
      wake: "watch/pr",
      usage: { lastAt: at + 4, gaps: [], observations: [] },
    },
  ]);
  // It ends with its record.
  now = standaloneEnds(at) + 1;
  expect(sessions.list().map(({ id }) => id)).toEqual(["later"]);
});

it("reads a turn an earlier build recorded with a model or gap too long to save now, each cut to 256 characters, leaving what it saved as it is", async () => {
  const items = new Map<string, string>();
  const at = Date.UTC(2026, 0, 15, 12);
  const key = `${STANDALONE_PREFIX}codex:${AGENT}:20468`;
  // As 0908e5f21d's `record` saved a 257-character model and a
  // 300-character gap.
  const text = JSON.stringify({
    version: 1,
    sessions: [
      [
        "earlier",
        at,
        "timer/daily",
        {
          v: 1,
          last: at + 5,
          obs: [[at + 1, "m".repeat(257), 900, 20, 100, 0]],
          gaps: ["g".repeat(300)],
        },
      ],
    ],
  });
  items.set(key, text);
  const sessions = standaloneSessions(memory(items), "codex", AGENT, () => at);
  expect(sessions.list()).toEqual([
    {
      id: "earlier",
      at,
      wake: "timer/daily",
      usage: {
        lastAt: at + 5,
        gaps: ["g".repeat(256)],
        observations: [
          {
            at: at + 1,
            model: "m".repeat(256),
            tokens: { input: 900, output: 20, cacheRead: 100, cacheWrite: 0 },
          },
        ],
      },
    },
  ]);
  await sessions.expire();
  expect(items.get(key)).toBe(text);
});

it("records a turn whose model or gap is too long to save with its tokens, each cut to 256 characters", async () => {
  const items = new Map<string, string>();
  const at = Date.UTC(2026, 0, 15, 12);
  const tokens = { input: 900, output: 20, cacheRead: 100, cacheWrite: 0 };
  await standaloneSessions(memory(items), "codex", AGENT, () => at + 9).record(
    "t1",
    at,
    {
      lastAt: at + 5,
      gaps: ["g".repeat(300)],
      observations: [
        { at: at + 1, model: "m".repeat(257), tokens },
        { at: at + 2, model: "gpt-a", tokens: { output: 7 } },
      ],
    },
    "timer/daily",
  );
  expect(
    standaloneSessions(memory(items), "codex", AGENT, () => at + 9).list(),
  ).toEqual([
    {
      id: "t1",
      at,
      wake: "timer/daily",
      usage: {
        lastAt: at + 5,
        gaps: ["g".repeat(256)],
        observations: [
          { at: at + 1, model: "m".repeat(256), tokens },
          { at: at + 2, model: "gpt-a", tokens: { output: 7 } },
        ],
      },
    },
  ]);
});

it("leaves a record it cannot read, a newer build's or a damaged one, as it is until its day is past keeping, unlisted, beside a turn recorded after a restart", async () => {
  const items = new Map<string, string>();
  const at = Date.UTC(2026, 0, 15, 12);
  const key = `${STANDALONE_PREFIX}codex:${AGENT}:${Math.floor(at / DAY)}`;
  const newer = ["newer", at, "timer/daily", { v: 2, turns: [[1, 2]] }];
  const damaged = ["damaged", at + 1, null, { v: 1, last: 5, obs: [["x"]] }];
  items.set(key, JSON.stringify({ version: 1, sessions: [newer, damaged] }));
  let now = at + 9;
  const opened = () =>
    standaloneSessions(memory(items), "codex", AGENT, () => now);
  const usage = (output: number) => ({
    lastAt: at + 5,
    gaps: [],
    observations: [{ at: at + 3, model: "gpt-a", tokens: { output } }],
  });
  await opened().record("valid", at + 2, usage(1), "watch/pr");
  // Reopened, as after a restart, and recorded again, as on a retry.
  await opened().record("valid", at + 2, usage(2), "watch/pr");
  expect(opened().list()).toEqual([
    { id: "valid", at: at + 2, wake: "watch/pr", usage: usage(2) },
  ]);
  const stored = () =>
    (JSON.parse(items.get(key) ?? "null") as { sessions: unknown[] } | null)
      ?.sessions;
  expect(stored()).toEqual([newer, damaged, expect.anything()]);
  // On its last day kept it stays, and once past keeping its day goes.
  now = at + (STANDALONE_DAYS - 1) * DAY;
  await opened().expire();
  expect(stored()).toEqual([newer, damaged, expect.anything()]);
  now = at + (STANDALONE_DAYS + 1) * DAY;
  await opened().expire();
  expect(items.has(key)).toBe(false);
});

it("expires every agent's days past keeping by their keys alone, reading none", async () => {
  const items = new Map<string, string>();
  const storage = memory(items);
  let now = 0;
  await standaloneSessions(storage, "codex", AGENT, () => now).add("a");
  await standaloneSessions(storage, "codex", OTHER, () => now).record("u", 0, {
    lastAt: 1,
    gaps: [],
    observations: [],
  });
  await standaloneSessions(storage, "pi", AGENT, () => now).add("p");
  now = DAY;
  for (const agent of [AGENT, OTHER])
    await standaloneSessions(storage, "codex", agent, () => now).record(
      "recent",
      DAY,
      { lastAt: DAY + 1, gaps: [], observations: [] },
    );
  // As while Usage is off, or as Buzz opens: no turn is recorded, and what
  // is past still goes, without a value read.
  now = (STANDALONE_DAYS + 1) * DAY;
  const get = vi.fn(storage.get);
  await standaloneSessions(
    { ...storage, get },
    "codex",
    AGENT,
    () => now,
  ).expire();
  expect(get).not.toHaveBeenCalled();
  expect(
    storage.keys().filter((key) => key.startsWith(STANDALONE_PREFIX)),
  ).toEqual([
    `${STANDALONE_PREFIX}pi:${AGENT}:0`,
    `${STANDALONE_PREFIX}codex:${AGENT}:1`,
    `${STANDALONE_PREFIX}codex:${OTHER}:1`,
  ]);
});

/** Agent storage over `items` that refuses a value past the native store's
 * 4 MiB, as `src-tauri/src/agent_state.rs` does. */
const NATIVE_BYTES = 4_194_304;
const capped = (items = new Map<string, string>()) => {
  const store = memory(items);
  return {
    ...store,
    set: async (key: string, value: string | null) => {
      if (
        value !== null &&
        new TextEncoder().encode(value).length > NATIVE_BYTES
      )
        throw new Error("value too large");
      await store.set(key, value);
    },
  };
};
const largest = (items: Map<string, string>) =>
  Math.max(
    ...[...items.values()].map((text) => new TextEncoder().encode(text).length),
  );

it("spreads a busy day's recorded usage over values the native store takes, and lists its last turn after a restart", async () => {
  const items = new Map<string, string>();
  const at = Date.UTC(2026, 0, 15);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const sessions = standaloneSessions(capped(items), "codex", AGENT, () => at);
  // Each turn's 2,000 short responses, about 40 KB recorded: 120 of them
  // are past one value's 4 MiB.
  const observations = Array.from({ length: 2_000 }, (_, index) => ({
    at: at + index,
    model: "gpt-5.2",
    tokens: { input: 1_000 + index, output: 20, cacheRead: 300, cacheWrite: 0 },
  }));
  for (let turn = 0; turn < 120; turn++)
    await sessions.record(
      `turn-${turn}`,
      at + turn,
      { lastAt: at + turn, gaps: [], observations },
      "timer/minute",
    );
  // Recorded again, as when a late spawned agent reports: replaced in its
  // value, not doubled.
  await sessions.record(
    "turn-3",
    at + 3,
    { lastAt: at + 9, gaps: [], observations: observations.slice(0, 1) },
    "timer/minute",
  );
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
  const total = [...items.values()].reduce((sum, text) => sum + text.length, 0);
  expect(total).toBeGreaterThan(NATIVE_BYTES);
  expect(largest(items)).toBeLessThanOrEqual(NATIVE_BYTES);
  const reopened = standaloneSessions(capped(items), "codex", AGENT, () => at);
  const listed = reopened.list();
  expect(listed).toHaveLength(120);
  expect(listed.at(-1)).toEqual({
    id: "turn-119",
    at: at + 119,
    wake: "timer/minute",
    usage: { lastAt: at + 119, gaps: [], observations },
  });
  expect(listed.find(({ id }) => id === "turn-3")?.usage?.lastAt).toBe(at + 9);
  // A build that predates the parts reads only the day's own value, which
  // holds what it did before: the day's first turns.
  const own = JSON.parse(
    items.get(`${STANDALONE_PREFIX}codex:${AGENT}:${Math.floor(at / DAY)}`) ??
      "null",
  );
  expect(own.sessions[0][0]).toBe("turn-0");
  // Past keeping, every part of the day goes.
  await standaloneSessions(
    capped(items),
    "codex",
    AGENT,
    () => at + (STANDALONE_DAYS + 1) * DAY,
  ).expire();
  expect([...items.keys()]).toEqual([]);
});

it("adds a one-off turn's session to its day's own value, however big, where a build that predates the parts reads it", async () => {
  const items = new Map<string, string>();
  const at = Date.UTC(2026, 0, 15);
  const key = `${STANDALONE_PREFIX}pi:${AGENT}:${Math.floor(at / DAY)}`;
  // A busy day, past one part.
  const sessions = Array.from({ length: 20_000 }, (_, index) => [
    `run-${index}-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b`,
    at + index,
    "watch/deploys",
  ]);
  items.set(key, JSON.stringify({ version: 1, sessions }));
  await standaloneSessions(capped(items), "pi", AGENT, () => at + 30_000).add(
    "latest",
    "watch/deploys",
  );
  expect([...items.keys()]).toEqual([key]);
  expect(JSON.parse(items.get(key) ?? "null").sessions.at(-1)).toEqual([
    "latest",
    at + 30_000,
    "watch/deploys",
  ]);
});
