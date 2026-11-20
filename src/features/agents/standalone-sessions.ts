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
// Each day's starts are a value of their own, so a turn rewrites only its
// day's value, and whole days past keeping are removed: the agent's at each
// of its one-off turns, and every agent's of the type at `expire`. A type in
// `KEEPS_PAST_DAYS` removes its days only at `expire`, and removing an agent
// leaves them until then. Agent storage takes 4 MiB a value: about 70,000
// starts in one day, far more than one timer's 1,440 at its shortest
// interval. A save past that fails and is logged.
import { validTime } from "../agent-harness/acp/agent-sessions";
import type { AgentKey } from "./membership";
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
/** The agent types whose harness deletes what their one-off sessions leave
 * behind, as Codex deletes their threads, and then expires the day with
 * `expire`. Their days stay until then, past keeping or with the agent
 * removed, so their ids are still there to delete by. */
export const KEEPS_PAST_DAYS: readonly string[] = ["codex"];

/** `[id, startedAt]`, then the key of the turn that started it when that
 * was kept. Fields past these are kept as they are, unread. */
type Entry = [string, number, ...unknown[]];
type Stored = { version: 1; sessions: Entry[] };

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
      kept().map(([id, at, wake]) =>
        short(wake) ? { id, at, wake } : { id, at },
      ),
    /** Records a one-off turn's new session, and the turn's key when given,
     * then removes the days past keeping, unless the type is one of
     * `KEEPS_PAST_DAYS`. Resolves false when that failed: the failure is
     * logged, never thrown, so the agent keeps working. */
    async add(id: string, wake?: string): Promise<boolean> {
      try {
        if (kept().some(([found]) => found === id)) return true;
        const at = now();
        const key = dayKey(type, agent, Math.floor(at / DAY));
        // Read, changed and written with no wait between, so adds never
        // drop each other's sessions.
        const sessions = read(storage.get(key));
        sessions.push(short(wake) ? [id, at, wake] : [id, at]);
        const after = cutoff();
        const past = KEEPS_PAST_DAYS.includes(type)
          ? []
          : days().filter(({ day }) => (day + 1) * DAY <= after);
        await storage.set(
          key,
          JSON.stringify({ version: 1, sessions } satisfies Stored),
        );
        for (const { key } of past) await storage.set(key, null);
        return true;
      } catch (error) {
        console.error("A one-off turn's session was not recorded", error);
        return false;
      }
    },
    /** Removes the days past keeping, of every agent of the type: run at each
     * one-off turn, whether or not Usage is on, so what was kept goes on time.
     * With `drop`, a day is removed only once `drop` has removed what its
     * sessions left behind, such as their transcripts; a day `drop` fails for
     * stays, unlisted, for the next turn to try again. A failure is logged,
     * never thrown, so the agent keeps working. */
    async expire(drop?: (ids: string[]) => Promise<void>) {
      try {
        const after = cutoff();
        // Every agent's of the type: a removed agent's record stays until
        // its days pass, so what they left can still be dropped.
        const past = days(true).filter(({ day }) => (day + 1) * DAY <= after);
        for (const { key } of past) {
          if (drop) {
            const ids = read(storage.get(key)).map(([found]) => found);
            try {
              if (ids.length) await drop(ids);
            } catch (error) {
              console.error("A past day's one-off sessions were kept", error);
              continue;
            }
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
