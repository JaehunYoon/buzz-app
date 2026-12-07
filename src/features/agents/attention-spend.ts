// What each of an agent's watches spent over the last week, for the attention
// tools: how many times it woke the agent on this device, and the estimated
// cost of the turns it ran on its own, as Usage's By routine counts them.
//
// Wakes come from a record kept here as each wake is handed to the harness,
// Usage on or off: one `[slug, at]` per wake, in one value per UTC day, kept
// `WAKE_DAYS` days. A catch-up of many events is one wake. The record began
// when this device first ran a build that keeps it, so it also keeps when
// that was: wakes before then are unknown, not none.
//
// Cost comes from the agent type's own `usage` read. Only a turn that a watch
// ran on its own, in a session of its own whose key was kept (see
// `standalone-sessions.ts`: kept only while Usage is on), can be told apart.
// A watch that delivers into a conversation adds to that conversation's
// session, which this does not split by watch, so its wakes have no cost
// here. Cost reads Usage's history, which can begin before the wake record;
// `cost_turns` says how many turns the cost covers.
import { loadPrices } from "../../bundled/usage/pricing";
import {
  dayStart,
  since as usageSince,
  stats,
} from "../../bundled/usage/stats";
import type { AgentKey } from "./membership";
import type { Agent, RegisteredAgentType } from "./service";
import { standaloneSessions } from "./standalone-sessions";
import type { AgentStore } from "./store";

/** The days the attention tools report: today and the six before it, from
 * local midnight, as Usage's Last 7 days. */
export const SPEND_DAYS = 7;
/** Longer than `SPEND_DAYS` from local midnight, in any time zone. */
const WAKE_DAYS = SPEND_DAYS + 1;
export const WAKES_PREFIX = "buzz.attention-wakes.v1:";
const DAY = 86_400_000;
/** How long a tool waits for the cost read. A first read of a month of
 * transcripts can take a while; the harness keeps what it read, so a later
 * call finds it done. */
const READ_TIMEOUT_MS = 15_000;

/** One watch's wakes in the period, and the cost of the `cost_turns` turns
 * it ran on its own, when known; `cost_partial` when a request among them
 * had no known price. */
export type WatchSpend = Readonly<{
  wakes: number;
  cost_usd?: number;
  cost_turns?: number;
  cost_partial?: true;
}>;
/** The period's spend, by watch slug. `since` is the period's start, in Unix
 * seconds; `wakes_since`, when later, is when wakes began to be counted.
 * `note` says why no cost could be read. */
export type AttentionSpend = Readonly<{
  since: number;
  wakes_since?: number;
  watches: Readonly<Record<string, WatchSpend>>;
  note?: string;
}>;

type Entry = [string, number];
type Stored = { version: 1; wakes: Entry[] };

const dayKey = (agent: AgentKey, day: number) =>
  `${WAKES_PREFIX}${agent}:${day}`;
/** When the agent's wakes began to be recorded on this device. */
const beganKey = (agent: AgentKey) => `${WAKES_PREFIX}${agent}:began`;

function read(text: string | null): Entry[] {
  try {
    const stored = JSON.parse(text ?? "null") as Partial<Stored> | null;
    if (stored?.version === 1 && Array.isArray(stored.wakes))
      return stored.wakes.filter(
        (entry): entry is Entry =>
          Array.isArray(entry) &&
          typeof entry[0] === "string" &&
          Number.isFinite(entry[1]),
      );
  } catch {}
  return [];
}

/** The wakes one agent's watches have handed to its harness on this device. */
export function attentionWakes(
  storage: AgentStore,
  agent: AgentKey,
  now: () => number = Date.now,
) {
  const prefix = dayKey(agent, 0).slice(0, -1);
  const days = () =>
    storage.keys().flatMap((key) => {
      if (!key.startsWith(prefix)) return [];
      const day = key.slice(prefix.length);
      return /^\d{1,9}$/.test(day) ? [{ key, day: Number(day) }] : [];
    });
  const began = () => {
    const at = Number(storage.get(beganKey(agent)));
    return Number.isFinite(at) && at > 0 ? at : undefined;
  };
  return {
    /** When wakes began to be recorded, marked now on first use. Wakes
     * before it are unknown. */
    async began() {
      const at = began();
      if (at !== undefined) return at;
      const start = now();
      await storage.set(beganKey(agent), String(start));
      return start;
    },
    /** How many wakes each watch slug had from `since` (milliseconds). */
    count(since: number) {
      const counts = new Map<string, number>();
      for (const { key, day } of days())
        if ((day + 1) * DAY > since)
          for (const [slug, at] of read(storage.get(key)))
            if (at >= since) counts.set(slug, (counts.get(slug) ?? 0) + 1);
      return counts;
    },
    /** Records one wake of `slug`, then removes the days past keeping. A
     * failed save is logged, never thrown, so the agent keeps working. */
    async add(slug: string) {
      try {
        // Read, changed and written with no wait between, so adds never
        // drop each other's wakes.
        const at = now();
        const key = dayKey(agent, Math.floor(at / DAY));
        const wakes = read(storage.get(key));
        wakes.push([slug, at]);
        const after = at - WAKE_DAYS * DAY;
        const past = days().filter(({ day }) => (day + 1) * DAY <= after);
        await storage.set(
          key,
          JSON.stringify({ version: 1, wakes } satisfies Stored),
        );
        if (began() === undefined)
          await storage.set(beganKey(agent), String(at));
        for (const { key } of past) await storage.set(key, null);
      } catch (error) {
        console.error("A watch's wake was not recorded", error);
      }
    },
  };
}

/** Removes a membership's wake record. */
export async function removeAttentionWakes(
  storage: AgentStore,
  agent: AgentKey,
) {
  for (const key of storage.keys())
    if (
      key.startsWith(WAKES_PREFIX) &&
      key.slice(WAKES_PREFIX.length).split(":")[0] === agent
    )
      await storage.set(key, null);
}

/** The slug of the watch a standalone turn's key names: `watch/ID`,
 * `catch-up/ID`, `timer/ID` and `source/ID` are all watch `ID`. */
const slugOf = (wake: string) => {
  const match = /^(?:watch|catch-up|timer|source)\/(.+)$/.exec(wake);
  return match ? `watch/${match[1]}` : undefined;
};
const cents = (usd: number) => Math.round(usd * 100) / 100;

/** The agent's spend over the last `SPEND_DAYS` days. Never rejects for
 * cost: a failed read leaves cost out and says why in `note`. */
export async function attentionSpend(
  storage: AgentStore,
  key: AgentKey,
  agent: Agent | undefined,
  type: RegisteredAgentType | undefined,
  signal: AbortSignal,
  now = Date.now(),
): Promise<AttentionSpend> {
  const start = dayStart(now, SPEND_DAYS - 1);
  const wakes = attentionWakes(storage, key, () => now);
  const began = await wakes.began();
  const watches: Record<string, WatchSpend> = Object.fromEntries(
    [...wakes.count(start)].map(([slug, wakes]) => [slug, { wakes }]),
  );
  const result = (note?: string): AttentionSpend => ({
    since: Math.floor(start / 1000),
    ...(began > start ? { wakes_since: Math.floor(began / 1000) } : {}),
    watches,
    ...(note ? { note } : {}),
  });
  if (agent?.place !== "here" || !type?.usage)
    return result(
      "This agent's type reports no usage here, so cost is unknown.",
    );
  // Without a kept key in the period there is nothing to attribute, so the
  // transcripts are not read at all.
  if (
    !standaloneSessions(storage, type.key, key)
      .list()
      .some(
        (session) => session.wake !== undefined && session.at >= start - DAY,
      )
  )
    return result();
  let sessions: Awaited<ReturnType<NonNullable<RegisteredAgentType["usage"]>>>;
  try {
    // Usage's window, not just the week: a harness that shares one read
    // between concurrent callers keeps only what the first one asked for.
    [sessions] = await Promise.all([
      type.usage(agent, {
        since: usageSince(now),
        signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
      }),
      loadPrices().catch(() => {}),
    ]);
  } catch (error) {
    signal.throwIfAborted();
    return result(
      `Cost could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const week = stats([{ agent, harness: type.key, sessions }], now, SPEND_DAYS);
  for (const routine of week.routines) {
    const slug = routine.wake && slugOf(routine.wake);
    if (!slug) continue;
    const prior = watches[slug] ?? { wakes: 0 };
    const usd = (prior.cost_usd ?? 0) + (routine.cost.value ?? 0);
    watches[slug] = {
      wakes: prior.wakes,
      ...(routine.cost.value !== undefined || prior.cost_usd !== undefined
        ? { cost_usd: cents(usd) }
        : {}),
      cost_turns: (prior.cost_turns ?? 0) + routine.sessions,
      ...(routine.cost.partial || prior.cost_partial
        ? { cost_partial: true as const }
        : {}),
    };
  }
  return result();
}
