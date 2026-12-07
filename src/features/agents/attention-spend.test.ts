// @vitest-environment node
import { expect, it, vi } from "vitest";
import { dayStart } from "../../bundled/usage/stats";
import {
  attentionSpend,
  attentionWakes,
  removeAttentionWakes,
  WAKES_PREFIX,
} from "./attention-spend";
import type { Agent, RegisteredAgentType, SessionUsage } from "./service";
import { standaloneSessions } from "./standalone-sessions";
import { localStore } from "./store";

const AGENT = "a".repeat(64);
const OTHER = "b".repeat(64);
const DAY = 86_400_000;
const NOW = new Date(2026, 11, 7, 15).getTime();
const memory = () => {
  const items = new Map<string, string>();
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
const agent = {
  pubkey: AGENT,
  key: AGENT,
  type: "goose",
  place: "here",
} as unknown as Agent;
/** A session whose harness recorded `usd` for its one request at `at`, and
 * the key of the standalone turn that started it, as its type's `usage`
 * reports it. */
const session = (
  id: string,
  at: number,
  usd: number,
  wake?: string,
): SessionUsage => ({
  id,
  ...(wake ? { wake } : {}),
  revision: id,
  gaps: [],
  startedAt: at,
  lastAt: at,
  observations: [
    { at, model: "m", tokens: { output: 1 }, cost: { usd, source: "x" } },
  ],
});
const goose = (usage: RegisteredAgentType["usage"]) =>
  ({ key: "goose", usage }) as RegisteredAgentType;

it("counts each watch's wakes in the week and forgets older days", async () => {
  const storage = memory();
  let now = NOW - 9 * DAY;
  const wakes = attentionWakes(storage, AGENT, () => now);
  await wakes.add("watch/old");
  now = NOW - DAY;
  await wakes.add("watch/asks");
  now = NOW;
  await wakes.add("watch/asks");
  await wakes.add("watch/daily");
  await attentionWakes(storage, OTHER, () => now).add("watch/asks");
  expect(wakes.count(dayStart(NOW, 6))).toEqual(
    new Map([
      ["watch/asks", 2],
      ["watch/daily", 1],
    ]),
  );
  // The day nine days back was removed by a later add; when the record
  // began is kept.
  expect(
    storage
      .keys()
      .filter((key) => key.startsWith(`${WAKES_PREFIX}${AGENT}`))
      .sort(),
  ).toEqual([
    `${WAKES_PREFIX}${AGENT}:${Math.floor((NOW - DAY) / DAY)}`,
    `${WAKES_PREFIX}${AGENT}:${Math.floor(NOW / DAY)}`,
    `${WAKES_PREFIX}${AGENT}:began`,
  ]);
  expect(await wakes.began()).toBe(NOW - 9 * DAY);
  await removeAttentionWakes(storage, AGENT);
  expect(wakes.count(0).size).toBe(0);
  expect(attentionWakes(storage, OTHER).count(0).get("watch/asks")).toBe(1);
});

it("costs the turns each watch ran on its own, under the watch they ran for", async () => {
  const storage = memory();
  const at = NOW - DAY;
  // Usage's history began a day before wakes were recorded.
  await standaloneSessions(storage, "goose", AGENT, () => at - DAY).add(
    "s0",
    "watch/asks",
  );
  const wakes = attentionWakes(storage, AGENT, () => at);
  for (const slug of [
    "watch/asks",
    "watch/asks",
    "watch/asks",
    "watch/daily",
    "watch/delivered",
  ])
    await wakes.add(slug);
  const sessions = standaloneSessions(storage, "goose", AGENT, () => at);
  await sessions.add("s1", "watch/asks");
  await sessions.add("s2", "catch-up/asks");
  await sessions.add("s3", "timer/daily");
  const usage = vi.fn(async () => [
    session("s0", at - DAY, 2, "watch/asks"),
    session("s1", at, 0.5, "watch/asks"),
    session("s2", at, 0.25, "catch-up/asks"),
    session("s3", at, 1.004, "timer/daily"),
    // A conversation's session: no watch ran it on its own.
    session("conversation", at, 9),
  ]);
  const spend = await attentionSpend(
    storage,
    AGENT,
    agent,
    goose(usage),
    new AbortController().signal,
    NOW,
  );
  expect(spend).toEqual({
    since: Math.floor(dayStart(NOW, 6) / 1000),
    // Wakes before the record began are unknown, not none.
    wakes_since: Math.floor(at / 1000),
    watches: {
      "watch/asks": { wakes: 3, cost_usd: 2.75, cost_turns: 3 },
      "watch/daily": { wakes: 1, cost_usd: 1, cost_turns: 1 },
      // Delivered into a conversation: counted, not priced.
      "watch/delivered": { wakes: 1 },
    },
  });
});

it("reads no transcripts when no turn kept its watch", async () => {
  const storage = memory();
  await attentionWakes(storage, AGENT, () => NOW).add("watch/asks");
  // Run while Usage was off: the session is kept, its key is not.
  await standaloneSessions(storage, "goose", AGENT, () => NOW).add("s1");
  const usage = vi.fn(async () => [session("s1", NOW, 1)]);
  const spend = await attentionSpend(
    storage,
    AGENT,
    agent,
    goose(usage),
    new AbortController().signal,
    NOW,
  );
  expect(usage).not.toHaveBeenCalled();
  expect(spend.watches).toEqual({ "watch/asks": { wakes: 1 } });
});

it("keeps the wakes when the cost read fails", async () => {
  const storage = memory();
  await attentionWakes(storage, AGENT, () => NOW).add("watch/asks");
  await standaloneSessions(storage, "goose", AGENT, () => NOW).add(
    "s1",
    "watch/asks",
  );
  const spend = await attentionSpend(
    storage,
    AGENT,
    agent,
    goose(async () => {
      throw new Error("sessions.db is locked");
    }),
    new AbortController().signal,
    NOW,
  );
  expect(spend.watches).toEqual({ "watch/asks": { wakes: 1 } });
  expect(spend.note).toContain("sessions.db is locked");
});
