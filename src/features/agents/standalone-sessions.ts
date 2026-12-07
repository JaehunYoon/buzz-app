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
// entry, past the turn's key, where readers that predate it ignore it. One
// this build cannot read, as a newer build's, is left as it is until its day
// goes, and not listed.
//
// Each day's starts are values of their own, so a turn rewrites only one of
// its day's, and whole days past keeping are removed, by their keys alone:
// the agent's at each of its one-off turns, and every agent's of the type at
// `expire`, which runs as Buzz opens too. `add` saves to the day's own key,
// as builds that predate `record` do and read: about 70,000 starts fit its
// 4 MiB, far more than one timer's 1,440 at its shortest interval. Recorded
// usage is bigger, so `record` fills values of up to `PART_BYTES` each, the
// day's key and then `day:1`, `day:2`, which those builds never read and
// remove with the agent's other days. Nothing caps a day's parts: each
// response's tokens are kept, as prices can depend on a response's size.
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
/** When the record of a session started at `at` ends: `list` has it until
 * then, and never after. */
export const standaloneEnds = (at: number) => at + STANDALONE_DAYS * DAY;
/** The most a value of a day's sessions holds, well inside agent storage's
 * 4 MiB a value, so that adding a session never makes one too big. */
export const PART_BYTES = 1_048_576;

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
/** `TurnUsage` as saved, short. Times are milliseconds after the one
 * before: `last` after the turn's start, and each response after the
 * response before it, the first after the start. Each response is `[time,
 * model, input, output, cacheRead, cacheWrite]`, its model by place in
 * `models`, a count it did not report null and dropped from the end. Each
 * response's tokens stay its own: prices can depend on a response's size. */
type Recorded = {
  v: 1;
  last: number;
  models: string[];
  obs: [number, number, ...(number | null)[]][];
  gaps?: string[];
};
const COUNTS = ["input", "output", "cacheRead", "cacheWrite"] as const;
/** The longest model name or gap saved; a longer one is cut short. */
const NAME_CHARS = 256;

const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
/** A name cut to `NAME_CHARS`, as saved; any other value as it is. */
const clip = (value: unknown) =>
  typeof value === "string" ? value.slice(0, NAME_CHARS) : value;
const offset = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);
/** The usage saved of a turn that started at `start`, or undefined when it
 * is damaged or of a form this build does not know. A record with no
 * `models` is of the form earlier builds of this change saved, which
 * Usage still counts: `last` and each response's time absolute, and each
 * response's model by name, its names cut to `NAME_CHARS` as `saved` cuts
 * them now. */
function recorded(value: unknown, start: number): TurnUsage | undefined {
  const saved = value as Partial<
    Omit<Recorded, "models" | "obs"> & { models: unknown; obs: unknown }
  > | null;
  if (
    !saved ||
    typeof saved !== "object" ||
    saved.v !== 1 ||
    !offset(saved.last) ||
    !Array.isArray(saved.obs)
  )
    return undefined;
  const { models } = saved;
  const earlier = models === undefined;
  if (!earlier && !(Array.isArray(models) && models.every(short)))
    return undefined;
  const lastAt = earlier ? saved.last : start + saved.last;
  if (!validTime(lastAt)) return undefined;
  const observations: UsageObservation[] = [];
  let at = start;
  for (const entry of saved.obs) {
    if (!Array.isArray(entry)) return undefined;
    const [time, name, ...counts] = entry;
    const model = earlier
      ? clip(name)
      : typeof name === "number"
        ? (models as string[])[name]
        : undefined;
    if (!offset(time) || !short(model)) return undefined;
    at = earlier ? time : at + time;
    if (!validTime(at)) return undefined;
    const tokens: { -readonly [K in keyof TokenCounts]: number } = {};
    COUNTS.forEach((kind, index) => {
      const found = count(counts[index]);
      if (found !== undefined) tokens[kind] = found;
    });
    observations.push({ at, model, tokens });
  }
  const gaps = Array.isArray(saved.gaps)
    ? saved.gaps.flatMap((gap) => {
        const found = earlier ? clip(gap) : gap;
        return short(found) ? [found] : [];
      })
    : [];
  return { lastAt, gaps, observations };
}
/** `usage` as saved of a turn that started at `start`, its names cut to
 * `NAME_CHARS` so that every response's tokens read back. */
function saved(usage: TurnUsage, start: number): Recorded {
  const models: string[] = [];
  let at = start;
  const obs = usage.observations.map(({ at: next, model, tokens }) => {
    const name = model.slice(0, NAME_CHARS);
    if (!models.includes(name)) models.push(name);
    const counts = COUNTS.map((kind) => tokens[kind] ?? null);
    while (counts.length && counts.at(-1) === null) counts.pop();
    const after = next - at;
    at = next;
    return [after, models.indexOf(name), ...counts] as Recorded["obs"][number];
  });
  const gaps = usage.gaps.map((gap) => gap.slice(0, NAME_CHARS));
  return {
    v: 1,
    last: usage.lastAt - start,
    models,
    obs,
    ...(gaps.length ? { gaps } : {}),
  };
}
/** Whether an entry has no recorded usage, as `add` saves it: any object
 * past its key is a record, readable or not, and other fields there are kept
 * unread, as before records. */
const bare = ([, , , record]: Entry) =>
  !record || typeof record !== "object" || Array.isArray(record);

/** The key of an agent's sessions that started on `day` (days since 1970,
 * UTC), of one agent type, or of the day's `part` past the first. */
const dayKey = (type: string, agent: AgentKey, day: number, part = 0) =>
  `${STANDALONE_PREFIX}${type}:${agent}:${day}${part ? `:${part}` : ""}`;
/** A day, and a part past the first, as a key ends with them. */
const DAY_PART = /^(\d{1,9})(?::([1-9]\d{0,5}))?$/;
const encode = (sessions: Entry[]) =>
  JSON.stringify({ version: 1, sessions } satisfies Stored);
const bytes = (text: string) => new TextEncoder().encode(text).length;

/** Saves `entry` in a day's last value, of the parts it has as `parts`, in
 * place of an earlier entry of its session there, or in a new value past it
 * when that one has no room left of its `PART_BYTES`. Says which key it
 * saved. The last value is read and written with no wait between, so saves
 * never drop each other's. */
async function append(
  storage: AgentStore,
  keyOf: (part: number) => string,
  parts: readonly number[],
  entry: Entry,
) {
  let part = parts.length ? Math.max(...parts) : 0;
  const text = parts.length ? storage.get(keyOf(part)) : null;
  const [id] = entry;
  let sessions = read(text);
  const earlier = text?.includes(JSON.stringify(id)) ?? false;
  if (earlier) sessions = sessions.filter(([found]) => found !== id);
  const used = earlier ? bytes(encode(sessions)) : bytes(text ?? "");
  if (sessions.length && used + bytes(JSON.stringify(entry)) + 1 > PART_BYTES) {
    part += 1;
    sessions = [];
  }
  sessions.push(entry);
  await storage.set(keyOf(part), encode(sessions));
  return keyOf(part);
}
/** Removes the session `id` from the value at `key`, if it holds it. */
async function remove(storage: AgentStore, key: string, id: string) {
  const sessions = read(storage.get(key));
  const rest = sessions.filter(([found]) => found !== id);
  if (rest.length < sessions.length)
    await storage.set(key, rest.length ? encode(rest) : null);
}

const short = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= NAME_CHARS;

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
  /** The stored days' values, each with its key and part: the agent's, or
   * with `every`, those of every agent of the type, removed ones too. */
  const days = (every = false) =>
    storage.keys().flatMap((key) => {
      if (!key.startsWith(every ? typePrefix : prefix)) return [];
      const rest = every
        ? /^[^:]+:(.*)$/.exec(key.slice(typePrefix.length))?.[1]
        : key.slice(prefix.length);
      const found = DAY_PART.exec(rest ?? "");
      return found
        ? [{ key, day: Number(found[1]), part: Number(found[2] ?? 0) }]
        : [];
    });
  /** The parts stored of the agent's `day`, and its key of each. */
  const partsOf = (day: number) => days().filter((found) => found.day === day);
  /** Removes the days past keeping, by their keys alone: the agent's, or
   * with `every`, every agent's of the type. */
  const prune = async (every = false) => {
    const after = now() - STANDALONE_DAYS * DAY;
    for (const { key, day } of days(every))
      if ((day + 1) * DAY <= after) await storage.set(key, null);
  };
  /** The sessions kept, oldest first. A session saved twice, as when the
   * earlier copy of a retry's record could not be removed, is its copy in
   * the later part: the one saved last. */
  const kept = () => {
    const time = now();
    const after = time - STANDALONE_DAYS * DAY;
    const found = new Map<string, Entry>();
    for (const { key, day } of days().sort(
      (a, b) => a.day - b.day || a.part - b.part,
    ))
      if ((day + 1) * DAY > after)
        for (const entry of read(storage.get(key))) found.set(entry[0], entry);
    return [...found.values()]
      .filter(([, at]) => standaloneEnds(at) >= time)
      .sort((a, b) => a[1] - b[1]);
  };
  return {
    /** The sessions kept, oldest first, with when each started and the key
     * of the turn that started it, when that was kept. A damaged key reads
     * as none, so its session still counts. One whose recorded usage this
     * build cannot read is left out. */
    list: () =>
      kept().flatMap((entry) => {
        const [id, at, wake, record] = entry;
        const usage = bare(entry) ? undefined : recorded(record, at);
        if (usage === undefined && !bare(entry)) return [];
        return [
          {
            id,
            at,
            ...(short(wake) ? { wake } : {}),
            ...(usage ? { usage } : {}),
          },
        ];
      }),
    /** Records a one-off turn's new session, and the turn's key when given,
     * in its day's own value, then removes the agent's days past keeping. A
     * failed save is logged, never thrown, so the agent keeps working. */
    async add(id: string, wake?: string) {
      try {
        // Read, changed and written with no wait between, so adds never
        // drop each other's sessions.
        if (kept().some(([found]) => found === id)) return;
        const at = now();
        // Always the day's own value, which every build reads.
        const key = dayKey(type, agent, Math.floor(at / DAY));
        const sessions = read(storage.get(key));
        sessions.push(short(wake) ? [id, at, wake] : [id, at]);
        await storage.set(key, encode(sessions));
        await prune();
      } catch (error) {
        console.error("A one-off turn's session was not recorded", error);
      }
    },
    /** Records a one-off turn's session that started at `at` with its
     * usage, and the turn's key when given, replacing what an earlier record
     * of it saved, then removes the agent's days past keeping. A failed save
     * is logged, never thrown, so the agent keeps working. */
    async record(id: string, at: number, usage: TurnUsage, wake?: string) {
      try {
        const day = Math.floor(at / DAY);
        // Saved before any earlier record of it goes, so a failed save
        // leaves that one, and `list` has the session once.
        const into = await append(
          storage,
          (part) => dayKey(type, agent, day, part),
          partsOf(day).map(({ part }) => part),
          [id, at, short(wake) ? wake : null, saved(usage, at)],
        );
        // Only the day's values that may hold the session are read: every
        // value saved names it as `JSON.stringify` writes it.
        const named = JSON.stringify(id);
        for (const { key } of partsOf(day))
          if (key !== into && storage.get(key)?.includes(named))
            await remove(storage, key, id);
        await prune();
      } catch (error) {
        console.error("A one-off turn's usage was not recorded", error);
      }
    },
    /** Removes the days past keeping, of every agent of the type, by their
     * keys alone: at each one-off turn, Usage on or off, and as Buzz opens,
     * so recorded usage goes on time. A failure is logged, never thrown. */
    async expire() {
      try {
        await prune(true);
      } catch (error) {
        console.error("Past one-off sessions were not removed", error);
      }
    },
  };
}

/** Removes the one-off turn sessions past keeping of every agent and agent
 * type, as `expire` does. A failure is logged, never thrown. */
export async function expireStandaloneSessions(storage: AgentStore) {
  const types = new Set<string>();
  for (const key of storage.keys())
    if (key.startsWith(STANDALONE_PREFIX)) {
      const type = key.slice(STANDALONE_PREFIX.length).split(":")[0];
      if (type) types.add(type);
    }
  for (const type of types)
    await standaloneSessions(storage, type, "").expire();
}

/** Removes a membership's one-off turn sessions, of every agent type. */
export async function removeStandaloneSessions(
  storage: AgentStore,
  agent: AgentKey,
) {
  for (const key of storage.keys())
    if (
      key.startsWith(STANDALONE_PREFIX) &&
      key.slice(STANDALONE_PREFIX.length).split(":")[1] === agent
    )
      await storage.set(key, null);
}
