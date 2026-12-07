// @vitest-environment node
import { expect, it, vi } from "vitest";
import { PROMPTS_BUDGET, sessionPrompts } from "./session-prompts";
import {
  CLEANUP_PREFIX,
  removeStandaloneSessions,
  STANDALONE_DAYS,
  STANDALONE_PREFIX,
  standaloneEnds,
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
  // Nothing of it is to clean up, and it ends with its record.
  await sessions.expire();
  expect(sessions.due()).toBe(0);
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

it("leaves a record it cannot read, a newer build's or a damaged one, as it is until its day is past keeping, unlisted and never to clean up, beside a turn recorded after a restart", async () => {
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
  const drop = vi.fn(async () => {});
  // On its last day kept, and once past keeping, nothing is due to clean
  // up: it is no earlier build's kept thread.
  for (const day of [STANDALONE_DAYS - 1, STANDALONE_DAYS + 1]) {
    now = at + day * DAY;
    await opened().expire();
    expect(opened().due()).toBe(0);
    await expect(opened().cleanup(drop)).resolves.toEqual({
      deleted: 0,
      left: 0,
    });
    if (day < STANDALONE_DAYS)
      expect(stored()).toEqual([newer, damaged, expect.anything()]);
  }
  expect(drop).not.toHaveBeenCalled();
  expect(cleanupIds(items)).toBeUndefined();
  expect(items.has(key)).toBe(false);
});

/** The ids still to clean up, in every value of the cleanup record. */
const cleanupIds = (items: Map<string, string>) => {
  const ids = [...items]
    .filter(([key]) => key.startsWith(`${CLEANUP_PREFIX}codex:`))
    .flatMap(
      ([, text]) =>
        (JSON.parse(text) as { sessions: [string, number][] }).sessions,
    )
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => id);
  return ids.length ? ids : undefined;
};

it("notes a kept session saved after an earlier note into a value it read then, as an earlier build's turn does", async () => {
  const items = new Map<string, string>();
  const storage = memory(items);
  let now = 0;
  const sessions = standaloneSessions(storage, "codex", AGENT, () => now);
  await sessions.record("u", 0, { lastAt: 1, gaps: [], observations: [] });
  await sessions.expire();
  expect(cleanupIds(items)).toBeUndefined();
  // Into the same day's value.
  now = 5;
  await sessions.add("a");
  now = (STANDALONE_DAYS + 1) * DAY;
  await sessions.expire();
  expect(cleanupIds(items)).toEqual(["a"]);
});

it("expires every agent's days past keeping, noting the kept sessions to clean up first", async () => {
  const items = new Map<string, string>();
  const storage = memory(items);
  let now = 0;
  await standaloneSessions(storage, "codex", AGENT, () => now).add("a");
  await standaloneSessions(storage, "codex", OTHER, () => now).add("o");
  await standaloneSessions(storage, "codex", OTHER, () => now).record("u", 0, {
    lastAt: 1,
    gaps: [],
    observations: [],
  });
  await standaloneSessions(storage, "pi", AGENT, () => now).add("p");
  now = (STANDALONE_DAYS + 1) * DAY;
  // As while Usage is off, or as Buzz opens: no turn is recorded, and what
  // is past still goes.
  await standaloneSessions(storage, "codex", AGENT, () => now).expire();
  expect(
    storage.keys().filter((key) => key.startsWith(STANDALONE_PREFIX)),
  ).toEqual([`${STANDALONE_PREFIX}pi:${AGENT}:0`]);
  // Recorded usage left nothing to clean up.
  expect(cleanupIds(items)).toEqual(["a", "o"]);
});

it("cleans up each kept session once past keeping, keeping one whose drop fails through a restart", async () => {
  const items = new Map<string, string>();
  let now = 0;
  const sessions = standaloneSessions(memory(items), "codex", AGENT, () => now);
  await sessions.add("old", "timer/daily");
  now = 3 * DAY;
  await sessions.add("recent");
  now = (STANDALONE_DAYS + 1) * DAY;
  const dropped: string[] = [];
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await sessions.expire();
  await sessions.cleanup(async (id) => {
    dropped.push(id);
    throw new Error("busy");
  });
  expect(error).toHaveBeenCalledTimes(1);
  error.mockRestore();
  // Only what is past keeping is dropped; a refused one stays.
  expect(dropped).toEqual(["old"]);
  expect(cleanupIds(items)).toEqual(["old", "recent"]);
  // After a restart, a later pass tries it again.
  const restarted = standaloneSessions(
    memory(items),
    "codex",
    AGENT,
    () => now,
  );
  await restarted.cleanup(async (id) => void dropped.push(id));
  expect(dropped).toEqual(["old", "old"]);
  expect(cleanupIds(items)).toEqual(["recent"]);
  expect(restarted.list().map(({ id }) => id)).toEqual(["recent"]);
});

it("cleans up at most a pass's limit, oldest first, stops before the next once told to, and leaves the rest due for a later pass", async () => {
  const items = new Map<string, string>();
  let now = 0;
  const sessions = standaloneSessions(memory(items), "codex", AGENT, () => now);
  for (const id of ["a", "b", "c", "d", "e"]) {
    await sessions.add(id);
    now += 1;
  }
  now = (STANDALONE_DAYS + 1) * DAY;
  await sessions.expire();
  expect(sessions.due()).toBe(5);
  const dropped: string[] = [];
  // A pass of two deletes the two oldest, and says what is left.
  await expect(
    sessions.cleanup(async (id) => void dropped.push(id), { limit: 2 }),
  ).resolves.toEqual({ deleted: 2, left: 3 });
  expect(dropped).toEqual(["a", "b"]);
  expect(cleanupIds(items)).toEqual(["c", "d", "e"]);
  expect(sessions.due()).toBe(3);
  // Told to stop while a delete runs: that delete's id is kept, as it was
  // never confirmed, and no other is asked for.
  let stopping = false;
  await expect(
    sessions.cleanup(
      async (id) => {
        dropped.push(id);
        stopping = true;
        throw new Error("Codex connection closed");
      },
      { stop: () => stopping },
    ),
  ).resolves.toEqual({ deleted: 0, left: 3 });
  expect(dropped).toEqual(["a", "b", "c"]);
  expect(cleanupIds(items)).toEqual(["c", "d", "e"]);
  // Told to stop before it starts, a pass asks for none.
  await expect(
    sessions.cleanup(async (id) => void dropped.push(id), {
      stop: () => true,
    }),
  ).resolves.toEqual({ deleted: 0, left: 3 });
  expect(dropped).toHaveLength(3);
  // A later pass, after a restart, takes up where it stopped.
  const restarted = standaloneSessions(
    memory(items),
    "codex",
    AGENT,
    () => now,
  );
  await expect(
    restarted.cleanup(async (id) => void dropped.push(id)),
  ).resolves.toEqual({ deleted: 3, left: 0 });
  expect(dropped).toEqual(["a", "b", "c", "c", "d", "e"]);
  expect(cleanupIds(items)).toBeUndefined();
  expect(restarted.due()).toBe(0);
});

it("gives every due session a turn within a pass's limit, those refused least recently last, through a reopening", async () => {
  const items = new Map<string, string>();
  let now = 0;
  const ids = Array.from({ length: 12 }, (_, index) => `s${index + 1}`);
  for (const id of ids) {
    await standaloneSessions(memory(items), "codex", AGENT, () => now).add(id);
    now += 1;
  }
  now = (STANDALONE_DAYS + 1) * DAY;
  const reopened = () =>
    standaloneSessions(memory(items), "codex", AGENT, () => now);
  await reopened().expire();
  // The ten oldest always refuse; the other two would succeed.
  const refusing = new Set(ids.slice(0, 10));
  const asked: string[][] = [];
  const pass = async () => {
    const tried: string[] = [];
    asked.push(tried);
    const result = await reopened().cleanup(
      async (id) => {
        tried.push(id);
        if (refusing.has(id)) throw new Error("database is locked");
      },
      { limit: 10 },
    );
    now += 60_000;
    return result;
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(pass()).resolves.toEqual({ deleted: 0, left: 12 });
  expect(asked[0]).toEqual(ids.slice(0, 10));
  // Reopened, the two never tried go first, then those refused longest ago.
  await expect(pass()).resolves.toEqual({ deleted: 2, left: 10 });
  expect(asked[1]).toEqual(["s11", "s12", ...ids.slice(0, 8)]);
  await expect(pass()).resolves.toEqual({ deleted: 0, left: 10 });
  expect(asked[2]).toEqual(["s9", "s10", ...ids.slice(0, 8)]);
  error.mockRestore();
  // Refused ids all stay for retry, and one that then succeeds goes.
  expect(cleanupIds(items)).toEqual(ids.slice(0, 10));
  refusing.delete("s9");
  await expect(pass()).resolves.toEqual({ deleted: 1, left: 9 });
  expect(asked[3]).toEqual(["s9", "s10", ...ids.slice(0, 8)]);
  expect(cleanupIds(items)).toEqual(
    ids.slice(0, 10).filter((id) => id !== "s9"),
  );
  // Once none is left, nothing of where the passes reached is kept either.
  refusing.clear();
  await expect(pass()).resolves.toEqual({ deleted: 9, left: 0 });
  expect([...items.keys()].filter((key) => key.includes("cleanup"))).toEqual(
    [],
  );
});

it("keeps where passes reached in one small value however many are refused, so ids behind 76,260 refused ones still clear after a reopening", async () => {
  const items = new Map<string, string>();
  const ids = Array.from(
    { length: 76_262 },
    (_, index) =>
      `0199a1b2-c3d4-7e5f-8a9b-${String(index + 1).padStart(12, "0")}`,
  );
  // An earlier build's ids to clean up, all of one day long past keeping,
  // in the parts the native store takes.
  const per = 15_000;
  for (let part = 0; part * per < ids.length; part++)
    items.set(
      `${CLEANUP_PREFIX}codex:0${part ? `:${part}` : ""}`,
      JSON.stringify({
        version: 1,
        sessions: ids
          .slice(part * per, (part + 1) * per)
          .map((id, index) => [id, part * per + index]),
      }),
    );
  // The record of when each was refused that the build before kept: 76,250
  // of them, as big as the native store takes, so its next write failed.
  const REFUSED = "buzz.standalone-refused.v1:codex";
  items.set(
    REFUSED,
    JSON.stringify({
      version: 1,
      sessions: ids
        .slice(0, 76_250)
        .map((id, index) => [id, 1_796_000_000_000 + index]),
    }),
  );
  expect(new TextEncoder().encode(items.get(REFUSED)).length).toBe(4_193_776);
  const now = (STANDALONE_DAYS + 1) * DAY;
  const reopened = () =>
    standaloneSessions(capped(items), "codex", AGENT, () => now);
  // Opened on this build, it is reclaimed.
  await reopened().expire();
  expect(items.has(REFUSED)).toBe(false);
  // Every id but the last two refuses, every time.
  const deletable = new Set(ids.slice(-2));
  const asked: string[] = [];
  const drop = async (id: string) => {
    asked.push(id);
    if (!deletable.has(id)) throw new Error("database is locked");
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  // Passes, each after a reopening, until the two come round.
  let passes = 0;
  while (reopened().due() > ids.length - 2 && passes < 7_700) {
    await reopened().cleanup(drop, { limit: 5_000 });
    passes++;
    expect(largest(items)).toBeLessThanOrEqual(NATIVE_BYTES);
  }
  // No value was ever refused for its size.
  expect(
    error.mock.calls.filter(
      ([text]) => text !== "A past one-off session was kept",
    ),
  ).toEqual([]);
  error.mockRestore();
  expect(passes).toBe(16);
  expect(asked.filter((id) => deletable.has(id))).toEqual(ids.slice(-2));
  // The refused ones all stay for retry, and where the passes reached takes
  // one small value.
  expect(reopened().due()).toBe(ids.length - 2);
  const reached = [...items].filter(
    ([key]) =>
      key.startsWith("buzz.standalone-cleanup") &&
      !key.startsWith(CLEANUP_PREFIX),
  );
  expect(reached).toHaveLength(1);
  // One id and its start: 72 bytes here.
  expect(reached[0]?.[1]).toBe(
    JSON.stringify({ version: 1, sessions: [[ids[3_737], 3_737]] }),
  );
  expect(new TextEncoder().encode(reached[0]?.[1] ?? "").length).toBe(72);
});

it("keeps a kept session to clean up through an agent's removal, here or on a build that predates the cleanup record", async () => {
  const items = new Map<string, string>();
  const storage = memory(items);
  let now = 0;
  await standaloneSessions(storage, "codex", AGENT, () => now).add("theirs");
  await standaloneSessions(storage, "codex", OTHER, () => now).add("mine");
  // Buzz opens and notes them; then an earlier build removes one agent the
  // way it did, every standalone day of that agent, and this one the other.
  await standaloneSessions(storage, "codex", AGENT, () => now).expire();
  for (const key of storage.keys())
    if (
      key.startsWith(STANDALONE_PREFIX) &&
      key.slice(STANDALONE_PREFIX.length).split(":")[1] === AGENT
    )
      await storage.set(key, null);
  await removeStandaloneSessions(storage, OTHER);
  expect(
    storage.keys().filter((key) => key.startsWith(STANDALONE_PREFIX)),
  ).toEqual([]);
  now = (STANDALONE_DAYS + 1) * DAY;
  const dropped: string[] = [];
  await standaloneSessions(memory(items), "codex", OTHER, () => now).cleanup(
    async (id) => void dropped.push(id),
  );
  // Both started at once, so they go by id.
  expect(dropped).toEqual(["mine", "theirs"]);
  expect(cleanupIds(items)).toBeUndefined();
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

it("notes a month of an earlier build's minute timers to clean up in values the native store takes, then expires and cleans up only the past day", async () => {
  const items = new Map<string, string>();
  const start = Date.UTC(2026, 0, 1);
  // Two one-minute timers' kept threads, as an earlier build saved them, for
  // 32 days; the first day also holds a turn whose usage was recorded.
  const fresh: string[] = [];
  for (let day = 0; day < STANDALONE_DAYS; day++) {
    const sessions: unknown[] = [];
    for (let minute = 0; minute < 1_440; minute++)
      for (const timer of ["timer/one", "timer/two"]) {
        const id = `${timer.slice(6)}-${day}-${minute}-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b`;
        sessions.push([id, start + day * DAY + minute * 60_000, timer]);
        if (day > 0) fresh.push(id);
      }
    // A busier day: twelve more such timers' worth, past one value of ids.
    if (day === 5)
      for (let index = 0; index < 17_280; index++) {
        const id = `busy-${index}-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b`;
        sessions.push([id, start + day * DAY + index, "timer/busy"]);
        fresh.push(id);
      }
    if (day === 0)
      sessions.push([
        "recorded",
        start + 1,
        "timer/one",
        { v: 1, last: start + 2, obs: [[start + 2, "gpt-5.2", 1, 1, 0, 0]] },
      ]);
    items.set(
      `${STANDALONE_PREFIX}codex:${AGENT}:${Math.floor(start / DAY) + day}`,
      JSON.stringify({ version: 1, sessions }),
    );
  }
  const now = start + (STANDALONE_DAYS + 1) * DAY;
  const sessions = standaloneSessions(capped(items), "codex", AGENT, () => now);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await sessions.expire();
  expect(error).not.toHaveBeenCalled();
  // Every id an earlier build kept is noted, in values the store took.
  expect(cleanupIds(items)).toHaveLength(STANDALONE_DAYS * 2_880 + 17_280);
  expect(largest(items)).toBeLessThanOrEqual(NATIVE_BYTES);
  const busy = Math.floor(start / DAY) + 5;
  expect(items.has(`${CLEANUP_PREFIX}codex:${busy}:1`)).toBe(true);
  // The past mixed day is gone, its recorded usage with it.
  expect(
    items.has(`${STANDALONE_PREFIX}codex:${AGENT}:${Math.floor(start / DAY)}`),
  ).toBe(false);
  expect(sessions.list().map(({ id }) => id)).not.toContain("recorded");
  // Only the past day's ids are deleted; a refused one stays, and the rest.
  const dropped: string[] = [];
  await sessions.cleanup(async (id) => {
    dropped.push(id);
    if (id.startsWith("two-0-0-")) throw new Error("busy");
  });
  expect(error).toHaveBeenCalledTimes(1);
  error.mockRestore();
  expect(dropped).toHaveLength(2_880);
  expect(dropped.every((id) => /^(one|two)-0-/.test(id))).toBe(true);
  const left = cleanupIds(items);
  expect(left?.filter((id) => /^(one|two)-0-/.test(id))).toEqual([
    "two-0-0-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  ]);
  expect(left?.slice(1).sort()).toEqual([...fresh].sort());
}, 30_000);

it("keeps an id to clean up in a later value of the cleanup record through Stable 1.0.11's removal of the agent, and retries just it once past keeping", async () => {
  const items = new Map<string, string>();
  const start = Date.UTC(2026, 0, 1);
  // A busy day of an earlier build's kept threads, past one value of ids,
  // and a recorded turn of the same agent.
  const sessions: unknown[] = [];
  for (let index = 0; index <= 20_000; index++)
    sessions.push([
      `kept-${index}-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b`,
      start + index,
      "timer/minute",
    ]);
  sessions.push([
    "recorded",
    start + 30_000,
    "timer/minute",
    { v: 1, last: start, obs: [[start, "gpt-5.2", 1, 1, 0, 0]] },
  ]);
  items.set(
    `${STANDALONE_PREFIX}codex:${AGENT}:${Math.floor(start / DAY)}`,
    JSON.stringify({ version: 1, sessions }),
  );
  const target = "kept-20000-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  let now = start + DAY;
  await standaloneSessions(capped(items), "codex", AGENT, () => now).expire();
  const later = `${CLEANUP_PREFIX}codex:${Math.floor(start / DAY)}:1`;
  expect(items.get(later)).toContain(target);
  // Stable 1.0.11's `removeStandaloneSessions`, as it is.
  const stable = capped(items);
  for (const key of stable.keys())
    if (
      key.startsWith(STANDALONE_PREFIX) &&
      key.slice(STANDALONE_PREFIX.length).split(":")[1] === AGENT
    )
      await stable.set(key, null);
  expect(
    [...items.keys()].some((key) => key.startsWith(STANDALONE_PREFIX)),
  ).toBe(false);
  expect(items.get(later)).toContain(target);
  // Back on this build, once past keeping: a refused delete keeps just it.
  now = start + (STANDALONE_DAYS + 1) * DAY;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const reopened = () =>
    standaloneSessions(capped(items), "codex", OTHER, () => now);
  await reopened().cleanup(async (id) => {
    if (id === target) throw new Error("busy");
  });
  expect(error).toHaveBeenCalledTimes(1);
  error.mockRestore();
  expect(cleanupIds(items)).toEqual([target]);
  const retried: string[] = [];
  await reopened().cleanup(async (id) => void retried.push(id));
  expect(retried).toEqual([target]);
  expect(cleanupIds(items)).toBeUndefined();
}, 30_000);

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

it("cleans up a kept session only once its day is past keeping, and never asks again once it is deleted", async () => {
  const items = new Map<string, string>();
  const start = Date.UTC(2026, 0, 1);
  const day = (now: number) =>
    standaloneSessions(capped(items), "codex", AGENT, () => now);
  await day(start + DAY / 4).add("done");
  await day(start + DAY / 4).add("refused");
  const asked: string[] = [];
  const drop = async (id: string) => {
    asked.push(id);
    if (id === "refused") throw new Error("busy");
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  // 32½ days on, both are past keeping, but not yet their day.
  const half = day(start + (STANDALONE_DAYS + 0.5) * DAY);
  await half.expire();
  await half.cleanup(drop);
  expect(asked).toEqual([]);
  // Once the day is past keeping, each is asked once; the refused one stays.
  const next = day(start + (STANDALONE_DAYS + 1) * DAY);
  await next.expire();
  await next.cleanup(drop);
  expect(asked).toEqual(["done", "refused"]);
  // Another pass, and one after a restart, ask again for the refused one
  // only.
  await next.expire();
  expect(cleanupIds(items)).toEqual(["refused"]);
  const reopened = day(start + (STANDALONE_DAYS + 1) * DAY);
  await reopened.expire();
  await reopened.cleanup(drop);
  expect(asked).toEqual(["done", "refused", "refused"]);
  expect(cleanupIds(items)).toEqual(["refused"]);
  error.mockRestore();
});
