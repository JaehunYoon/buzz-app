// Self-review's record of one agent in one community, kept on this device in
// agent storage, which every program running this machine's agents shares.
// Nothing here is on the relay: older builds and the agent's own memory tools
// never see it. The relay holds only `mem/lessons`, the lessons' text.
import type { AgentStore } from "../../features/agents/store";

/** One firsthand incident a lesson cites: its event id and who wrote it. */
export type Incident = Readonly<{ id: string; role: "self" | "owner" }>;

/** A lesson as the record keeps it: its text, as `mem/lessons` shows it, and
 * the incidents behind it, which `mem/lessons` doesn't. */
export type RecordedLesson = Readonly<{
  text: string;
  incidents: readonly Incident[];
  at: number;
}>;

/** A suggested edit to the agent's instructions, which every community of
 * the agent shares. `id` hashes what the owner is shown and the head it
 * applies to, so a changed edit is a new proposal. */
export type Proposal = Readonly<{
  id: string;
  /** The synced instructions head the edit applies to. */
  base: string;
  /** Add `line` at the end, or replace the one line exactly `find`. */
  edit: Readonly<
    | { kind: "add"; line: string }
    | { kind: "replace"; find: string; line: string }
  >;
  lesson: string;
  created: number;
  /** When the runner admitted a turn from the owner in their DM with the
   * agent after it was made: Bestie owed them a reply. Until then the card
   * shows nothing. */
  unlockedAt?: number;
  /** The verified DM it unlocked in. */
  dm?: string;
  state:
    | "pending"
    | "applying"
    | "unknown"
    | "applied"
    | "superseded"
    | "conflict"
    | "dismissed"
    | "expired";
  /** When it was sent, for an unknown result. */
  sentAt?: number;
  /** The id of the revision Apply signed, saved before it was sent: what
   * settles a lost result, from the relay's head and history. */
  revision?: string;
  /** What a refused Apply said. */
  error?: string;
}>;

export type Receipt = Readonly<{
  at: number;
  /** What happened: "saved", "nothing new", "skipped: <why>" and so on. */
  outcome: string;
  lessons: number;
  incidents: number;
}>;

export type SelfReviewRecord = Readonly<{
  version: 1;
  /** Bumped by Remove, so a review that started before it can't commit. */
  generation: number;
  /** When the next review is due, unix seconds. */
  nextDue?: number;
  /** The end of the last committed window, unix seconds. */
  cursor?: number;
  lessons: readonly RecordedLesson[];
  /** Single incidents, kept 14 days for a second like them. */
  watch: readonly Readonly<{ incident: Incident; note: string; at: number }>[];
  /** Lesson texts the owner took out of `mem/lessons`, which it doesn't
   * keep again. */
  declined: readonly string[];
  /** When the owner turned Self-review on in this version, unix seconds. An
   * Interest saved without it, as an earlier build of it left one, runs
   * nothing. Off takes it away; Remove keeps it. */
  enabledAt?: number;
  /** Whether this device saw its Interest saved since that On: from then, its
   * Interest deleted turns it off at once. */
  interestSeen?: boolean;
  /** Whether `mem/lessons` was written by Self-review and not removed. */
  written: boolean;
  /** What a review was about to save as `mem/lessons`, kept before it is
   * sent: the digest of the body, or null to delete it, and the lessons it
   * holds. A note read as exactly that after a save whose result was lost is
   * Self-review's, with those lessons. */
  writing?:
    | Readonly<{
        digest: string | null;
        lessons: readonly RecordedLesson[];
      }>
    | undefined;
  proposal?: Proposal | undefined;
  /** Edits the owner turned down or Apply sent, kept apart from the
   * current proposal: one a later proposal replaced is still never offered
   * or sent again while its instructions head is current. None is dropped
   * while that head is current; a review keeps only the current head's. */
  closed: readonly Readonly<{ id: string; base: string }>[];
  receipts: readonly Receipt[];
}>;

/** How many closed edits on one instructions head stop Self-review
 * suggesting any more edits to them, which keeps `closed` bounded without
 * dropping one. */
export const MAX_CLOSED = 50;

/** `closed` with `proposal` added once the owner saw or acted on it:
 * anything but a suggestion never shown to them. */
export function close(
  closed: SelfReviewRecord["closed"],
  proposal: Proposal | undefined,
): SelfReviewRecord["closed"] {
  if (
    !proposal ||
    (proposal.state === "pending" && proposal.unlockedAt === undefined) ||
    closed.some(({ id }) => id === proposal.id)
  )
    return closed;
  return [...closed, { id: proposal.id, base: proposal.base }];
}

export const EMPTY: SelfReviewRecord = Object.freeze({
  version: 1,
  generation: 0,
  lessons: [],
  declined: [],
  watch: [],
  written: false,
  closed: [],
  receipts: [],
});

const PREFIX = "buzz.bestie/self-review/";
export const recordKey = (agent: string) => `${PREFIX}${agent}`;
/** The key that claims one occurrence for the program that adds it first. */
export const occurrenceKey = (agent: string, due: number) =>
  `${PREFIX}${agent}/occurrence/${due}`;

/** The record as this program last read or wrote it; empty when none or
 * unreadable. */
export function readRecord(store: AgentStore, agent: string): SelfReviewRecord {
  return parse(store.get(recordKey(agent)));
}

/** The record as saved, after this program's pending writes. */
export async function loadRecord(store: AgentStore, agent: string) {
  return parse(await store.read(recordKey(agent)));
}

function parse(raw: string | null): SelfReviewRecord {
  if (!raw) return EMPTY;
  try {
    const value = JSON.parse(raw) as Partial<SelfReviewRecord>;
    if (value?.version !== 1) return EMPTY;
    return {
      ...EMPTY,
      ...value,
      lessons: Array.isArray(value.lessons) ? value.lessons : [],
      watch: Array.isArray(value.watch) ? value.watch : [],
      declined: Array.isArray(value.declined) ? value.declined : [],
      closed: Array.isArray(value.closed) ? value.closed : [],
      writing:
        value.writing &&
        typeof value.writing === "object" &&
        (value.writing.digest === null ||
          typeof value.writing.digest === "string") &&
        Array.isArray(value.writing.lessons)
          ? value.writing
          : undefined,
      receipts: Array.isArray(value.receipts) ? value.receipts : [],
    } as SelfReviewRecord;
  } catch {
    return EMPTY;
  }
}

export function saveRecord(
  store: AgentStore,
  agent: string,
  record: SelfReviewRecord,
) {
  return store.set(recordKey(agent), JSON.stringify(record));
}

/** Runs `task` alone among this program's tasks for the agent: a review's
 * commit, Remove, Apply and Dismiss. */
const locks = new Map<string, Promise<unknown>>();
export function exclusive<T>(agent: string, task: () => Promise<T>) {
  const before = locks.get(agent) ?? Promise.resolve();
  const run = before.then(task, task);
  const settled = run.catch(() => undefined);
  locks.set(agent, settled);
  void settled.then(() => {
    if (locks.get(agent) === settled) locks.delete(agent);
  });
  return run;
}

/** Changes the saved record by `change`, inside `exclusive`'s lock. */
export async function updateRecord(
  store: AgentStore,
  agent: string,
  change: (record: SelfReviewRecord) => SelfReviewRecord,
) {
  const next = change(await loadRecord(store, agent));
  await saveRecord(store, agent, next);
  return next;
}

/** The next time it is `hour` o'clock where this device is, after `now`. */
export function nextHour(hour: number, now: Date) {
  const at = new Date(now);
  at.setHours(hour, 0, 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return Math.floor(at.getTime() / 1000);
}
