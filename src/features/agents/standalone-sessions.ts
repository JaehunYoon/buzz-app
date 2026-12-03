// The sessions that each local agent's one-off turns (a watch's or a timer's)
// started, kept so Usage can count them. Such a session's transcript names no
// conversation, so this record is the only sign that it is the agent's. It is
// kept apart from the saved prompts, which drop old sessions to stay small,
// and holds each session for `STANDALONE_DAYS` from its start: longer than
// Usage reads back. Nothing inside that window is dropped, however often the
// agent's turns run. Every one-off turn's session is kept, Usage on or off;
// only while the Usage plugin is on (`usageOn`) does it also keep the key of
// the turn that started it (`timer/ID` or `watch/ID`), so Usage can say which
// routine spent it.
//
// A harness whose one-off turns leave no transcript, as Codex's ephemeral
// threads, records the turn's usage itself with `record`, only while Usage
// is on: that record is then all Usage has of the turn. It sits in the same
// entry, past the turn's key, where readers that predate it ignore it.
//
// Each day's starts are a value of their own, so a turn rewrites only its
// day's value, and whole days past keeping are removed: the agent's at each
// of its one-off turns, and every agent's of the type at `expire`. A type in
// `KEEPS_PAST_DAYS` removes its days only at `expire`, and removing an agent
// leaves them until then, so the ids of sessions an earlier build kept are
// still there to delete by. Agent storage takes
// 4 MiB a value: about 70,000 starts in one day, far more than one timer's
// 1,440 at its shortest interval, or about 7,000 turns' recorded usage at
// 4 model responses each. A save past that fails and is logged.
import { validTime } from "../agent-harness/acp/agent-sessions";
import type { AgentKey } from "./membership";
import type { TokenCounts, UsageObservation } from "./service";
import type { AgentStore } from "./store";
import type { SettingsCards } from "../settings/service";

export const STANDALONE_PREFIX = "buzz.standalone-sessions.v1:";
/** The Usage plugin's settings card, registered only while Usage is on. */
export const USAGE_CARD = "buzz.usage/usage";

/** Whether Usage is on, asked as each one-off turn starts: a runtime keeps
 * the turn's key with its session only then. */
export const usageOn = (cards: Pick<SettingsCards, "has">) => () =>
  cards.has(USAGE_CARD);
/** Usage reads 30 days back, and a turn can answer a day after it started. */
export const STANDALONE_DAYS = 32;
const DAY = 86_400_000;
/** The agent types whose harness deletes what their one-off sessions left
 * behind, as Codex deletes the threads an earlier build kept, and then
 * expires the day with `expire`. Their days stay until then, past keeping or
 * with the agent removed, so their ids are still there to delete by. */
export const KEEPS_PAST_DAYS: readonly string[] = ["codex"];

/** `[id, startedAt]`, then the key of the turn that started it when that
 * was kept (null when not), then the turn's usage when the harness recorded
 * it (`Recorded`). Fields past these are kept as they are, unread. */
type Entry = [string, number, ...unknown[]];
type Stored = { version: 1; sessions: Entry[] };
/** A one-off turn's usage, as its harness saw it: when it was last used,
 * what it could not see, and each model response's tokens. */
export type TurnUsage = Readonly<{
  lastAt: number;
  gaps: readonly string[];
  observations: readonly UsageObservation[];
}>;
/** `TurnUsage` as saved, short: each response is `[at, model, input,
 * output, cacheRead, cacheWrite]`, a count it did not report null. */
type Recorded = {
  v: 1;
  last: number;
  obs: [number, string, ...(number | null)[]][];
  gaps?: string[];
};
const COUNTS = ["input", "output", "cacheRead", "cacheWrite"] as const;

const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
/** The saved usage, or undefined when there is none or it is damaged. */
function recorded(value: unknown): TurnUsage | undefined {
  const saved = value as Partial<Recorded> | null;
  if (
    !saved ||
    typeof saved !== "object" ||
    saved.v !== 1 ||
    !validTime(saved.last) ||
    !Array.isArray(saved.obs)
  )
    return undefined;
  const observations: UsageObservation[] = [];
  for (const entry of saved.obs) {
    if (!Array.isArray(entry)) return undefined;
    const [at, model, ...counts] = entry;
    if (!validTime(at) || !short(model)) return undefined;
    const tokens: { -readonly [K in keyof TokenCounts]: number } = {};
    COUNTS.forEach((name, index) => {
      const found = count(counts[index]);
      if (found !== undefined) tokens[name] = found;
    });
    observations.push({ at, model, tokens });
  }
  const gaps = Array.isArray(saved.gaps) ? saved.gaps.filter(short) : [];
  return { lastAt: saved.last, gaps, observations };
}

/** The key of an agent's sessions that started on `day` (days since 1970,
 * UTC), of one agent type. */
const dayKey = (type: string, agent: AgentKey, day: number) =>
  `${STANDALONE_PREFIX}${type}:${agent}:${day}`;

const short = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

/** The stored sessions, entries without a valid id and start dropped. */
function read(text: string | null): Entry[] {
  try {
    const stored = JSON.parse(text ?? "null") as Partial<Stored> | null;
    if (stored?.version === 1 && Array.isArray(stored.sessions))
      return stored.sessions.filter(
        (entry): entry is Entry =>
          Array.isArray(entry) && short(entry[0]) && validTime(entry[1]),
      );
  } catch {}
  return [];
}

/** The sessions one agent's one-off turns started, of one agent type. */
export function standaloneSessions(
  storage: AgentStore,
  type: string,
  agent: AgentKey,
  now: () => number = Date.now,
) {
  const prefix = dayKey(type, agent, 0).slice(0, -1);
  const typePrefix = `${STANDALONE_PREFIX}${type}:`;
  /** The stored days, each with its key: the agent's, or with `every`, those
   * of every agent of the type, removed ones too. */
  const days = (every = false) =>
    storage.keys().flatMap((key) => {
      const day = every
        ? /^[^:]+:(\d{1,9})$/.exec(key.slice(typePrefix.length))?.[1]
        : key.slice(prefix.length);
      return key.startsWith(every ? typePrefix : prefix) &&
        day &&
        /^\d{1,9}$/.test(day)
        ? [{ key, day: Number(day) }]
        : [];
    });
  /** The days `add` and `record` remove: none of a type that waits for
   * `expire`. */
  const past = (after: number) =>
    KEEPS_PAST_DAYS.includes(type)
      ? []
      : days().filter(({ day }) => (day + 1) * DAY <= after);
  const cutoff = () => now() - STANDALONE_DAYS * DAY;
  const kept = () => {
    const after = cutoff();
    return days()
      .flatMap(({ key, day }) =>
        (day + 1) * DAY <= after ? [] : read(storage.get(key)),
      )
      .filter(([, at]) => at >= after)
      .sort((a, b) => a[1] - b[1]);
  };
  return {
    /** The sessions kept, oldest first, with when each started and the key
     * of the turn that started it, when that was kept. A damaged key reads
     * as none, so its session still counts. */
    list: () =>
      kept().map(([id, at, wake, saved]) => {
        const usage = recorded(saved);
        return {
          id,
          at,
          ...(short(wake) ? { wake } : {}),
          ...(usage ? { usage } : {}),
        };
      }),
    /** Records a one-off turn's new session, and the turn's key when given,
     * then removes the days past keeping, unless the type is one of
     * `KEEPS_PAST_DAYS`. A failed save is logged, never
     * thrown, so the agent keeps working. */
    async add(id: string, wake?: string) {
      try {
        // Read, changed and written with no wait between, so adds never
        // drop each other's sessions.
        if (kept().some(([found]) => found === id)) return;
        const at = now();
        const key = dayKey(type, agent, Math.floor(at / DAY));
        const sessions = read(storage.get(key));
        sessions.push(short(wake) ? [id, at, wake] : [id, at]);
        const gone = past(cutoff());
        await storage.set(
          key,
          JSON.stringify({ version: 1, sessions } satisfies Stored),
        );
        for (const { key } of gone) await storage.set(key, null);
      } catch (error) {
        console.error("A one-off turn's session was not recorded", error);
      }
    },
    /** Records a one-off turn's session that started at `at` with its
     * usage, and the turn's key when given, replacing what an earlier record
     * of it saved, then removes the days past keeping. A failed save is
     * logged, never thrown, so the agent keeps working. */
    async record(id: string, at: number, usage: TurnUsage, wake?: string) {
      try {
        const key = dayKey(type, agent, Math.floor(at / DAY));
        // Read, changed and written with no wait between, as `add`.
        const sessions = read(storage.get(key)).filter(
          ([found]) => found !== id,
        );
        const saved: Recorded = {
          v: 1,
          last: usage.lastAt,
          obs: usage.observations.map(({ at, model, tokens }) => [
            at,
            model,
            ...COUNTS.map((name) => tokens[name] ?? null),
          ]),
          ...(usage.gaps.length ? { gaps: [...usage.gaps] } : {}),
        };
        sessions.push([id, at, short(wake) ? wake : null, saved]);
        const gone = past(cutoff());
        await storage.set(
          key,
          JSON.stringify({ version: 1, sessions } satisfies Stored),
        );
        for (const { key } of gone) await storage.set(key, null);
      } catch (error) {
        console.error("A one-off turn's usage was not recorded", error);
      }
    },
    /** Removes the days past keeping, of every agent of the type. The
     * sessions with no recorded usage, which an earlier build kept for Usage
     * to read, stay until `drop` has removed what they left behind, such as
     * their transcripts: when it fails, they alone stay, unlisted, for a
     * later try, and recorded usage goes on time whatever `drop` does. A
     * failure is logged, never thrown, so the agent keeps working. */
    async expire(drop: (ids: string[]) => Promise<void>) {
      try {
        const after = cutoff();
        // Every agent's of the type: a removed agent's record stays until
        // its days pass, so what they left can still be dropped.
        for (const { key, day } of days(true)) {
          if ((day + 1) * DAY > after) continue;
          const sessions = read(storage.get(key));
          const kept = sessions.filter(([, , , saved]) => !recorded(saved));
          try {
            if (kept.length) await drop(kept.map(([found]) => found));
          } catch (error) {
            console.error("A past day's one-off sessions were kept", error);
            if (kept.length < sessions.length)
              await storage.set(
                key,
                JSON.stringify({ version: 1, sessions: kept } satisfies Stored),
              );
            continue;
          }
          await storage.set(key, null);
        }
      } catch (error) {
        console.error("Past one-off sessions were not removed", error);
      }
    },
  };
}

/** Removes a membership's one-off turn sessions, of every agent type but
 * those in `KEEPS_PAST_DAYS`, whose days `expire` at the next one-off turn of
 * any agent of the type removes once past keeping. */
export async function removeStandaloneSessions(
  storage: AgentStore,
  agent: AgentKey,
) {
  for (const key of storage.keys()) {
    if (!key.startsWith(STANDALONE_PREFIX)) continue;
    const [type = "", owner] = key.slice(STANDALONE_PREFIX.length).split(":");
    if (owner === agent && !KEEPS_PAST_DAYS.includes(type))
      await storage.set(key, null);
  }
}
