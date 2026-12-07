import {
  codexWakeKey,
  keyedStoreKey,
  keyedStorePrefix,
} from "../agent-harness/codex-wake-key";
// Wakes the host records before it hands them to a harness, so a crash never
// loses one and never sends one twice. Each occurrence has its own keys, every
// one written with an atomic add, so the first writer wins across programs:
//
// - the occurrence (`prepared`): who it is for and where it goes, saved before
//   anything else;
// - its claim: `dispatching`, saved immediately before the final transport
//   with what was sent, or `cancelled` by a change that voids it first;
// - its outcome: `accepted` once the harness's receipt proves the input went
//   in, or `interrupted` / `conflict`;
// - its completion, once the turn it started ended.
//
// Only a `prepared` occurrence, with no claim, is ever sent again by itself.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "nostr-tools/utils";
import {
  interestPaused,
  timerExpired,
  type AttentionObject,
  type Interest,
  type TimerState,
  type TimerWatch,
} from "./attention";
import type { AgentKey } from "./membership";
import { readSavedRecord, type AgentRecord, type AgentStore } from "./store";

export const WAKE_PREFIX = "buzz.agents.wake.v1:";
export const WAKE_DISCOVERY_INTERVAL_MS = 30_000;
const VERSION = 1;
/** Terminal payloads older than this are pruned. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export type WakeRoute = Readonly<{
  channel?: string;
  root?: string;
  topLevel?: true;
}>;
/** The synthetic trigger a conversation wake is routed and admitted by: its
 * id and the time that sets its history cutoff. */
export type WakeAnchor = Readonly<{ id: string; at: number }>;
/** A timer's occurrence: the `n`th of the schedule `generation`. */
export type TimerOccurrence = Readonly<{
  slug: string;
  generation: string;
  n: number;
  armedAt: number;
  /** When the schedule's next occurrence is due once this one is used. */
  nextDue: number;
  /** The timer's settings as this occurrence runs them. */
  revision: string;
  content?: TimerWakeContent;
  cancellationId?: string;
}>;
type TimerWakeContent = Readonly<{ timer: TimerWatch; interest?: Interest }>;
type TimerSnapshot = Readonly<{ route: WakeRoute; timer: TimerOccurrence }>;
export function timerWakeContent(
  timer: TimerWatch,
  attention: Readonly<Record<string, AttentionObject>>,
): TimerWakeContent {
  const interest = attention[`interest/${timer.interest_id}`]?.value;
  return { timer, ...(interest?.type === "interest" ? { interest } : {}) };
}
export type WakeRecord = Readonly<{
  v: typeof VERSION;
  agent: AgentKey;
  occurrence: string;
  anchor: WakeAnchor;
  route: WakeRoute;
  /** The id of the interrupted occurrence the owner retried as this one. */
  retryOf?: string;
  retryAttempt?: string;
  at: number;
}> &
  (
    | Readonly<{
        plugin: string;
        pluginRevision?: string;
        text: string;
        recover?: true;
      }>
    | Readonly<{
        timer: TimerOccurrence;
        timerRetryCancellationId?: string | null;
        timerRetryInterestPauseId?: string | null | false;
      }>
  );

export function timerRetryInterestPauseId(
  saved: AgentRecord,
  timer: TimerWatch,
) {
  const slug = `interest/${timer.interest_id}`;
  return saved.attention[slug]?.value.type === "interest"
    ? (saved.interestPauseIds?.[slug] ?? null)
    : false;
}

export function timerRetryCurrent(
  record: Extract<WakeRecord, { timer: TimerOccurrence }>,
  saved: AgentRecord,
) {
  if (
    (record.timerRetryCancellationId ?? null) !==
    (saved.timerRetryCancellationId ?? null)
  )
    return false;
  const current = saved.attention[record.timer.slug]?.value;
  const timer =
    record.timer.content?.timer ??
    (current?.type === "timer" ? current : undefined);
  if (!timer || interestPaused(saved.attention, timer.interest_id))
    return false;
  if (record.timerRetryInterestPauseId !== undefined)
    return (
      record.timerRetryInterestPauseId ===
      timerRetryInterestPauseId(saved, timer)
    );
  // Older retries can only be checked against the timer's cancellation fence.
  const legacy = saved.timers?.[record.timer.slug]?.cancellationId;
  return legacy === undefined || legacy === record.timer.cancellationId;
}
/** What the harness was handed, bound as it was handed over. */
export type WakeBinding = Readonly<{
  payload: string;
  session?: string;
}>;
type Claim = Readonly<
  | ({
      state: "dispatching";
      nonce: string;
      at: number;
      timerSnapshot?: TimerSnapshot;
      pluginRevision?: string;
    } & WakeBinding)
  | { state: "cancelled"; reason: string; at: number }
>;
type Outcome = Readonly<
  | {
      state: "accepted";
      receipt?: Readonly<Record<string, string>>;
      at: number;
    }
  | {
      state: "interrupted";
      handoffFailed?: true;
      dismissed?: true;
      at: number;
    }
  | { state: "conflict"; detail: string; at: number }
>;
export type WakeState =
  | "prepared"
  | "dispatching"
  | "accepted"
  | "completed"
  | "interrupted"
  | "conflict"
  | "cancelled"
  | "unreadable";
type TerminalState = Exclude<
  WakeState,
  "prepared" | "dispatching" | "unreadable"
>;
type WakeTombstone = Readonly<{
  v: typeof VERSION;
  request: string;
  terminal: TerminalState;
  retryOf?: string;
  timer?: Readonly<{
    occurrence: Omit<TimerOccurrence, "content">;
    reservationId: string;
  }>;
  forget?: true;
}>;
export type WakeEntry = Readonly<{
  id: string;
  /** Undefined for archived or unreadable occurrences. */
  record?: WakeRecord;
  tombstone?: WakeTombstone;
  revision?: TimerSnapshot;
  authorization?: Readonly<{ revision: string }>;
  claim?: Claim;
  outcome?: Outcome;
  done?: true;
  /** A crash left its turn unfinished after its receipt was saved. */
  left?: Readonly<{ at: number; dismissed?: true }>;
}>;

function withTimerSnapshot(entry: WakeEntry): WakeEntry {
  const { record, claim } = entry;
  const snapshot =
    claim?.state === "dispatching" ? claim.timerSnapshot : entry.revision;
  if (!snapshot || !record || !("timer" in record)) return entry;
  return { ...entry, record: { ...record, ...snapshot } };
}

const PARTS = [
  "claim",
  "outcome",
  "done",
  "left",
  "authorization",
  "revision",
] as const;
type Part = (typeof PARTS)[number];

/** The occurrence's id: for a plugin's, also the trigger id its wake keeps. */
export const wakeId = (
  agent: AgentKey,
  occurrence: string,
  plugin: string | null,
) =>
  bytesToHex(
    sha256(
      new TextEncoder().encode(JSON.stringify([plugin, agent, occurrence])),
    ),
  );
export const recordId = (record: WakeRecord) =>
  record.retryOf
    ? hash([
        "owner",
        "retry",
        record.agent,
        record.retryOf,
        ...(record.retryAttempt ? [record.retryAttempt] : []),
      ])
    : wakeId(
        record.agent,
        record.occurrence,
        "plugin" in record ? record.plugin : null,
      );

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [
              key,
              canonical((value as Record<string, unknown>)[key]),
            ]),
        )
      : value;
const hash = (value: unknown) =>
  bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify(canonical(value)))),
  );
/** The timer's settings, as an occurrence runs them. */
export const revisionOf = (timer: TimerWatch) => hash(timer);

/** A legacy restart can keep its armed time but updates the saved object. */
export const timerGeneration = (
  timer: TimerWatch,
  modifiedAt: number,
  state?: TimerState,
) =>
  state?.generation ??
  `legacy-${state?.armedAt ?? timer.armed_at}-${modifiedAt}`;
export const timerRoute = (timer: TimerWatch): WakeRoute =>
  timer.channel
    ? {
        channel: timer.channel,
        ...(timer.root ? { root: timer.root } : { topLevel: true }),
      }
    : {};
export const timerOccurrence = (
  slug: string,
  generation: string,
  n: number,
  cancellationId?: string,
) =>
  `timer:${slug.replace(/^watch\//, "")}@${generation}${cancellationId ? `:${cancellationId}` : ""}#${n}`;

/** Whether a timer occurrence may still run: its timer is on, of the same
 * schedule generation, under attention that is on. With attention off, as
 * while plugins start, it waits (`off`) rather than being voided. A state
 * without a generation matches a legacy occurrence at the same saved revision. */
export function fenceTimer(
  occurrence: TimerOccurrence,
  agent: Readonly<{
    attention: Readonly<Record<string, AttentionObject>>;
    attentionEnabled?: boolean;
    timers?: Readonly<Record<string, TimerState>>;
  }>,
  { allowExpired = false, settled = false } = {},
):
  | Readonly<{
      current: true;
      object: AttentionObject & { value: TimerWatch };
      state: TimerState | undefined;
    }>
  | Readonly<{ current: false; reason: "off" | "suppressed" | "rearmed" }> {
  if (!agent.attentionEnabled) return { current: false, reason: "off" };
  const object = agent.attention[occurrence.slug];
  const timer = object?.value;
  if (
    !object ||
    timer?.type !== "timer" ||
    !timer.enabled ||
    (timer.max_occurrences !== null && occurrence.n > timer.max_occurrences) ||
    (!allowExpired && timerExpired(timer, Math.floor(Date.now() / 1000))) ||
    interestPaused(agent.attention, timer.interest_id)
  )
    return { current: false, reason: "suppressed" };
  const state = agent.timers?.[occurrence.slug];
  if (!settled && state?.cancellationId !== occurrence.cancellationId)
    return { current: false, reason: "suppressed" };
  const generation = timerGeneration(timer, object.modifiedAt, state);
  const same = generation === occurrence.generation;
  return same
    ? {
        current: true,
        object: object as AttentionObject & { value: TimerWatch },
        state,
      }
    : { current: false, reason: "rearmed" };
}

const agentPrefix = (agent: AgentKey) => `${WAKE_PREFIX}${agent}:`;
const keyOf = (agent: AgentKey, id: string, part?: Part) =>
  `${agentPrefix(agent)}${id}${part ? `.${part}` : ""}`;
const wakeHeadKey = (key: string) => {
  const part = key.lastIndexOf(".");
  return part > key.lastIndexOf(":") ? key.slice(0, part) : key;
};
const checkpointId = (timer: TimerOccurrence) =>
  `timer-${hash([timer.slug, timer.generation])}`;
const isCheckpoint = (entry: WakeEntry) => entry.id.startsWith("timer-");

function readTimerCheckpoint(text: string | null) {
  const marker = readTombstone(text);
  return marker?.terminal === "completed" && marker.timer ? marker : undefined;
}

export async function mergeTimerCheckpoint(
  storage: AgentStore,
  key: string,
  value: string,
) {
  const candidate = readTimerCheckpoint(value)?.timer?.occurrence;
  if (!candidate || !key.endsWith(`:${checkpointId(candidate)}`)) return false;
  if (!storage.compareAndSwap) return false;
  let held = await storage.read(key);
  while (held !== value) {
    const saved = readTimerCheckpoint(held)?.timer?.occurrence;
    if (saved && saved.n >= candidate.n) return true;
    if (held !== null && !saved)
      throw new Error("The timer checkpoint can't be read");
    held = await storage.compareAndSwap(key, held, value);
  }
  return true;
}

export function stateOf(entry: WakeEntry): WakeState {
  if (entry.tombstone) return entry.tombstone.terminal;
  if (!entry.record) return "unreadable";
  if (entry.outcome?.state === "accepted")
    return entry.done ? "completed" : "accepted";
  if (entry.outcome) return entry.outcome.state;
  if (entry.claim?.state === "cancelled") return "cancelled";
  if (entry.claim) return "dispatching";
  return "prepared";
}

export function knownWakeFailure(entry: WakeEntry | undefined) {
  return (
    entry?.outcome?.state === "interrupted" &&
    entry.outcome.handoffFailed === true
  );
}

export function failedRetry(entry: WakeEntry) {
  const state = stateOf(entry);
  return state === "cancelled" || state === "conflict";
}

const parse = <T>(text: string | null | undefined): T | undefined => {
  if (text == null) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};
function readRecord(text: string | null | undefined) {
  const record = parse<WakeRecord>(text);
  return record?.v === VERSION &&
    typeof record.agent === "string" &&
    typeof record.occurrence === "string" &&
    typeof record.anchor?.id === "string" &&
    typeof record.anchor.at === "number" &&
    ("plugin" in record
      ? typeof record.plugin === "string" && typeof record.text === "string"
      : typeof record.timer?.slug === "string")
    ? record
    : undefined;
}
const payloadOf = (record: WakeRecord) => [
  record.route,
  "text" in record ? record.text : undefined,
];
const requestWithRecovery = (record: WakeRecord) => [
  ...payloadOf(record),
  true,
];

// Keep the original v1 tombstone hash readable by older builds.
const tombstoneRequest = (record: WakeRecord) =>
  hash(
    "plugin" in record && record.recover === true
      ? requestWithRecovery(record)
      : payloadOf(record),
  );
function readTombstone(text: string | null | undefined) {
  const tombstone = parse<WakeTombstone>(text);
  return tombstone?.v === VERSION &&
    typeof tombstone.request === "string" &&
    ["accepted", "completed", "conflict", "cancelled", "interrupted"].includes(
      tombstone.terminal,
    )
    ? tombstone
    : undefined;
}

export type Prepared =
  | Readonly<{
      id: string;
      entry: WakeEntry;
      created: boolean;
      checkpoint?: NonNullable<WakeTombstone["timer"]>;
    }>
  | Readonly<{ conflict: string }>;

/** The occurrences of each agent this program knows, read from storage once
 * and kept up to date with its own writes. */
export class WakeLedger {
  private readonly entries = new Map<AgentKey, Map<string, WakeEntry>>();
  /** Occurrences this program saved during its current custody. */
  private readonly own = new Map<AgentKey, Set<string>>();
  /** Edits and claims of one occurrence, one after another. */
  private readonly locks = new Map<string, Promise<unknown>>();
  private discovery?: Readonly<{
    until: number;
    before: Map<AgentKey, Map<string, WakeEntry>>;
    saved: Promise<Map<AgentKey, [string, string | null][]>>;
  }>;
  constructor(private readonly storage: AgentStore) {}

  get shared() {
    return this.storage.shared === true;
  }

  private put(agent: AgentKey, entry: WakeEntry) {
    const known = this.entries.get(agent) ?? new Map<string, WakeEntry>();
    this.entries.set(agent, known);
    const saved = withTimerSnapshot(entry);
    known.set(entry.id, saved);
    return saved;
  }
  /** Whether this program prepared the occurrence during its current custody. */
  mine(agent: AgentKey, id: string) {
    return this.own.get(agent)?.has(id) ?? false;
  }
  release(agent: AgentKey) {
    this.own.delete(agent);
  }
  entry(agent: AgentKey, id: string) {
    return this.entries.get(agent)?.get(id);
  }
  list(agent: AgentKey): readonly WakeEntry[] {
    return [...(this.entries.get(agent)?.values() ?? [])];
  }
  private locked<T>(id: string, step: () => Promise<T>) {
    const run = (this.locks.get(id) ?? Promise.resolve()).then(step);
    const tail = run.catch(() => {});
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }
  /** Reads saved occurrences, optionally leaving pending writes for a later read. */
  async load(agent: AgentKey, onPendingSettled?: () => void) {
    const before = new Map(this.entries.get(agent));
    const known = this.readEntries(
      agent,
      Object.entries(
        await this.storage.scan(
          agentPrefix(agent),
          undefined,
          onPendingSettled && { omitPending: wakeHeadKey, onPendingSettled },
        ),
      ),
    );
    // A scan can overlap handoff writes. Keep writes that finished while it
    // was reading, while replacing entries cached by a previous custody.
    for (const [id, entry] of this.entries.get(agent) ?? [])
      if (before.get(id) !== entry) known.set(id, entry);
    for (const id of before.keys())
      if (!this.entries.get(agent)?.has(id)) known.delete(id);
    this.entries.set(agent, known);
    return [...known.values()];
  }
  /** Refreshes wakes another program wrote after the first custody scan. */
  async discover(agent: AgentKey) {
    const batch = this.discoveryBatch();
    const saved = this.readEntries(agent, (await batch.saved).get(agent) ?? []);
    if (this.discovery !== batch) return [];
    const before = batch.before.get(agent);
    const discovered: WakeEntry[] = [];
    for (const entry of saved.values()) {
      const current = this.entry(agent, entry.id);
      if (
        current !== before?.get(entry.id) ||
        (current?.tombstone && !isCheckpoint(current)) ||
        (!entry.record && !entry.tombstone)
      )
        continue;
      const merged = entry.tombstone ? entry : { ...current, ...entry };
      if (JSON.stringify(current) !== JSON.stringify(merged))
        discovered.push(this.put(agent, merged));
    }
    return discovered;
  }
  private discoveryBatch() {
    if (this.discovery && Date.now() < this.discovery.until)
      return this.discovery;
    const before = new Map<AgentKey, Map<string, WakeEntry>>();
    const settled: string[] = [];
    for (const [agent, entries] of this.entries) {
      const pending = new Map<string, WakeEntry>();
      for (const [id, entry] of entries) {
        if (
          (entry.tombstone || stateOf(entry) === "completed") &&
          !isCheckpoint(entry)
        )
          settled.push(keyOf(agent, id));
        else pending.set(id, entry);
      }
      before.set(agent, pending);
    }
    const saved = this.storage
      .scan(WAKE_PREFIX, settled, {
        omitPending: wakeHeadKey,
      })
      .then((rows) => {
        const agents = new Map<AgentKey, [string, string | null][]>();
        for (const [key, value] of Object.entries(rows)) {
          const agent = key.slice(WAKE_PREFIX.length, key.lastIndexOf(":"));
          if (!agent) continue;
          const entries = agents.get(agent) ?? [];
          if (!agents.has(agent)) agents.set(agent, entries);
          entries.push([key, value]);
        }
        return agents;
      });
    const batch = {
      until: Date.now() + WAKE_DISCOVERY_INTERVAL_MS,
      before,
      saved,
    };
    this.discovery = batch;
    void saved.catch(() => {
      if (this.discovery === batch) delete this.discovery;
    });
    return batch;
  }
  async refreshOccurrence(agent: AgentKey, id: string) {
    await this.locked(id, async () => {
      const saved = await this.readOccurrence(agent, id);
      if (saved?.record || saved?.tombstone) this.put(agent, saved);
      else this.entries.get(agent)?.delete(id);
    });
  }
  private readEntries(
    agent: AgentKey,
    saved: ReadonlyArray<readonly [string, string | null]>,
  ) {
    const known = new Map<string, WakeEntry>();
    for (const [key, text] of saved) {
      if (text === null) continue;
      const [id, part] = key.slice(agentPrefix(agent).length).split(".");
      if (!id || (part && !PARTS.includes(part as Part))) continue;
      const entry: WakeEntry = known.get(id) ?? { id };
      const record = part ? undefined : readRecord(text);
      const tombstone = part || record ? undefined : readTombstone(text);
      const value = part && part !== "done" ? parse<object>(text) : undefined;
      known.set(id, {
        ...entry,
        ...(record ? { record } : {}),
        ...(tombstone ? { tombstone } : {}),
        ...(part === "done" ? { done: true as const } : {}),
        ...(value ? { [part as Part]: value } : {}),
      });
    }
    for (const [id, entry] of known) known.set(id, withTimerSnapshot(entry));
    return known;
  }
  /** Saves the occurrence unless one is saved: an identical request finds
   * the saved one, a changed one is a conflict. Rejects when it isn't saved. */
  async prepare(
    record: WakeRecord,
    stillAuthorized?: () => boolean,
  ): Promise<Prepared> {
    const id = recordId(record);
    return this.locked(id, async () => {
      const before = await this.coveringTimerCheckpoint(record);
      if (before)
        return { id, entry: { id }, checkpoint: before, created: false };
      const own = this.own.get(record.agent) ?? new Set<string>();
      this.own.set(record.agent, own);
      const alreadyOwned = own.has(id);
      own.add(id);
      const text = JSON.stringify({
        ...record,
        preparedBy: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
      });
      let held: string;
      try {
        held = await this.storage.add(keyOf(record.agent, id), text);
        if (held === text) {
          const checkpoint = await this.coveringTimerCheckpoint(record);
          if (checkpoint) {
            await this.storage.set(keyOf(record.agent, id), null);
            own.delete(id);
            return { id, entry: { id }, checkpoint, created: false };
          }
        }
      } catch (error) {
        if (!alreadyOwned) own.delete(id);
        throw error;
      }
      if (held === text)
        return {
          id,
          entry: this.put(record.agent, { id, record }),
          created: true,
        };
      if (!alreadyOwned) own.delete(id);
      const saved = readRecord(held);
      const tombstone = saved ? undefined : readTombstone(held);
      if (!saved && !tombstone) throw new Error("The saved wake can't be read");
      const request = hash(payloadOf(record));
      const sameTimer =
        "timer" in record &&
        !record.retryOf &&
        (tombstone ||
          (saved &&
            "timer" in saved &&
            !saved.retryOf &&
            saved.timer.slug === record.timer.slug &&
            saved.timer.generation === record.timer.generation &&
            saved.timer.n === record.timer.n));
      const samePayload = saved
        ? hash(payloadOf(saved)) === request
        : tombstone?.request === request ||
          ("plugin" in record &&
            tombstone?.request === hash(requestWithRecovery(record)));
      if (!sameTimer && !samePayload)
        return {
          conflict:
            "The occurrence was already sent with other text or to another conversation",
        };
      if (tombstone)
        return {
          id,
          entry: this.put(record.agent, { id, tombstone }),
          created: false,
        };
      let entry = await this.readOccurrence(record.agent, id);
      if (!entry?.record && !entry?.tombstone)
        throw new Error("The saved wake can't be read");
      const recoveryRevision =
        entry.authorization?.revision ??
        (entry.record && "plugin" in entry.record && entry.record.recover
          ? entry.record.pluginRevision
          : undefined);
      if (
        stateOf(entry) === "prepared" &&
        entry.record &&
        "plugin" in entry.record &&
        "plugin" in record &&
        record.recover &&
        !record.retryOf &&
        record.pluginRevision &&
        record.pluginRevision !== recoveryRevision &&
        stillAuthorized?.()
      ) {
        const authorization = { revision: record.pluginRevision };
        await this.storage.set(
          keyOf(record.agent, id, "authorization"),
          JSON.stringify(authorization),
        );
        entry = { ...entry, authorization };
      }
      return { id, entry: this.put(record.agent, entry), created: false };
    });
  }
  private async readOccurrence(agent: AgentKey, id: string) {
    const parts = await Promise.all(
      PARTS.map(async (part) => {
        const key = keyOf(agent, id, part);
        return [key, await this.storage.read(key)] as const;
      }),
    );
    // Compaction publishes the tombstone before removing its parts.
    const key = keyOf(agent, id);
    const head = await this.storage.read(key);
    return this.readEntries(agent, [...parts, [key, head]]).get(id);
  }
  async cancelPrepared(record: WakeRecord, reason: string) {
    const id = recordId(record);
    return this.locked(id, async () => {
      const entry = await this.readOccurrence(record.agent, id);
      if (
        !entry?.record ||
        stateOf(entry) !== "prepared" ||
        hash(payloadOf(entry.record)) !== hash(payloadOf(record))
      )
        return false;
      this.put(record.agent, entry);
      return this.writePart(record.agent, id, "claim", {
        state: "cancelled",
        reason,
        at: Date.now(),
      });
    });
  }
  private add(agent: AgentKey, id: string, part: Part, value: object) {
    return this.locked(id, () => this.writePart(agent, id, part, value));
  }
  private async writePart(
    agent: AgentKey,
    id: string,
    part: Part,
    value: object,
  ) {
    const entry = this.entry(agent, id);
    if (!entry?.record || entry.tombstone) return false;
    const text = JSON.stringify(value);
    const held = await this.storage.add(keyOf(agent, id, part), text);
    this.put(agent, {
      ...entry,
      ...(part === "done" ? { done: true } : { [part]: parse(held) }),
    });
    return held === text;
  }
  /** Claims the occurrence for its final transport, binding what is sent.
   * Resolves whether this caller holds the claim: false when a cancel or
   * another dispatch won, or when a timer's occurrence was revised since
   * `revision`, which its sender then no longer sends. */
  claim(
    agent: AgentKey,
    id: string,
    nonce: string,
    binding: WakeBinding,
    revision?: string,
    content?: TimerWakeContent,
    pluginRevision?: string,
  ) {
    return this.locked(id, async () => {
      let entry = this.entry(agent, id);
      if (entry && stateOf(entry) === "prepared" && !this.mine(agent, id)) {
        // A custody scan can catch an old head and miss its compacted parts.
        const saved = await this.readOccurrence(agent, id);
        if (!saved?.record && !saved?.tombstone) {
          this.entries.get(agent)?.delete(id);
          return false;
        }
        entry = this.put(agent, saved);
      }
      if (!entry || entry.tombstone) return false;
      const held = entry.claim;
      if (held)
        return (
          held.state === "dispatching" &&
          held.nonce === nonce &&
          (await this.claimHasHead(agent, id, entry.record))
        );
      if (stateOf(entry) !== "prepared") return false;
      const record = entry.record;
      if (record && "timer" in record && record.timer.revision !== revision)
        return false;
      const timerSnapshot =
        record && "timer" in record
          ? {
              route:
                content && !record.retryOf
                  ? timerRoute(content.timer)
                  : record.route,
              timer:
                content && !record.retryOf
                  ? { ...record.timer, content }
                  : record.timer,
            }
          : undefined;
      const claimed = await this.writePart(agent, id, "claim", {
        state: "dispatching",
        nonce,
        at: Date.now(),
        ...binding,
        ...(pluginRevision ? { pluginRevision } : {}),
        ...(timerSnapshot ? { timerSnapshot } : {}),
      }).catch(async (error) => {
        const kept = parse<Claim>(
          await this.storage.read(keyOf(agent, id, "claim")),
        );
        if (!kept) throw error;
        this.put(agent, { ...entry, claim: kept });
        return kept.state === "dispatching" && kept.nonce === nonce;
      });
      return claimed && (await this.claimHasHead(agent, id, record));
    });
  }
  private async claimHasHead(agent: AgentKey, id: string, record?: WakeRecord) {
    if (!record) return false;
    // The old holder can win an insert only after a completed wake's claim
    // is removed. Compaction replaces or removes its head first.
    const head = await this.storage.read(keyOf(agent, id));
    const saved = readRecord(head);
    if (saved) {
      if (
        saved.agent !== agent ||
        saved.occurrence !== record.occurrence ||
        saved.anchor.id !== record.anchor.id
      )
        return false;
      if (!(await this.coveringTimerCheckpoint(saved))) return true;
    }
    const tombstone = readTombstone(head);
    if (tombstone) this.put(agent, { id, tombstone });
    else this.entries.get(agent)?.delete(id);
    this.own.get(agent)?.delete(id);
    await this.storage.set(keyOf(agent, id, "claim"), null);
    return false;
  }
  async coveringTimerCheckpoint(record: WakeRecord) {
    if (!("timer" in record) || record.retryOf || !this.storage.compareAndSwap)
      return;
    const { timer } = record;
    const saved = await this.storage.read(
      keyOf(record.agent, checkpointId(timer)),
    );
    if (saved === null) return;
    const marker = readTimerCheckpoint(saved);
    const completed = marker?.timer?.occurrence;
    if (
      !completed ||
      completed.slug !== timer.slug ||
      completed.generation !== timer.generation
    )
      throw new Error("The timer checkpoint can't be read");
    if (completed.n >= timer.n) return marker?.timer;
  }
  /** Voids the occurrence before any dispatch: resolves whether it is
   * cancelled, false when a dispatch claimed it first. */
  cancel(agent: AgentKey, id: string, reason: string) {
    return this.locked(id, async () => {
      const held = this.entry(agent, id)?.claim;
      if (held) return held.state === "cancelled";
      return this.writePart(agent, id, "claim", {
        state: "cancelled",
        reason,
        at: Date.now(),
      });
    });
  }
  /** Moves a still-prepared timer occurrence to the timer's edited settings
   * and conversation, keeping its place in the schedule. Resolves false once
   * a claim fixed what it sends. */
  revise(agent: AgentKey, id: string, content: TimerWakeContent) {
    return this.locked(id, async () => {
      const entry = await this.readOccurrence(agent, id);
      const record = entry?.record;
      if (entry?.record || entry?.tombstone) this.put(agent, entry);
      else this.entries.get(agent)?.delete(id);
      if (
        !entry ||
        stateOf(entry) !== "prepared" ||
        !record ||
        !("timer" in record)
      )
        return false;
      const revision = revisionOf(content.timer);
      if (record.timer.revision === revision) return true;
      const next: TimerSnapshot = {
        route: record.retryOf ? record.route : timerRoute(content.timer),
        timer: {
          ...record.timer,
          revision,
          ...(!record.retryOf ? { content } : {}),
        },
      };
      // A delayed edit must never recreate the head after compaction.
      const key = keyOf(agent, id, "revision");
      await this.storage.set(key, JSON.stringify(next));
      const saved = await this.readOccurrence(agent, id);
      if (saved?.record || saved?.tombstone) this.put(agent, saved);
      else this.entries.get(agent)?.delete(id);
      if (!saved?.record || saved.tombstone) {
        await this.storage.set(key, null);
        return false;
      }
      return (
        stateOf(saved) === "prepared" &&
        saved.revision?.timer.revision === revision
      );
    });
  }
  /** The harness's receipt: the input went in. The first outcome stays. */
  accept(
    agent: AgentKey,
    id: string,
    receipt?: Readonly<Record<string, string>>,
  ) {
    return this.add(agent, id, "outcome", {
      state: "accepted",
      ...(receipt ? { receipt } : {}),
      at: Date.now(),
    });
  }
  interrupt(agent: AgentKey, id: string, handoffFailed = false) {
    return this.add(agent, id, "outcome", {
      state: "interrupted",
      ...(handoffFailed ? { handoffFailed: true } : {}),
      at: Date.now(),
    });
  }
  conflict(agent: AgentKey, id: string, detail: string) {
    return this.add(agent, id, "outcome", {
      state: "conflict",
      detail,
      at: Date.now(),
    });
  }
  complete(agent: AgentKey, id: string) {
    return this.add(agent, id, "done", { at: Date.now() });
  }
  /** Marks a delivered occurrence whose turn a crash left unfinished. */
  leave(agent: AgentKey, id: string) {
    return this.add(agent, id, "left", { at: Date.now() });
  }
  /** The owner chose not to retry an interrupted occurrence. */
  dismiss(agent: AgentKey, id: string) {
    return this.locked(id, async () => {
      const entry = this.entry(agent, id);
      if (!entry?.record || entry.tombstone) return;
      if (entry.left && !entry.done) {
        const left = { ...entry.left, dismissed: true as const };
        await this.storage.set(keyOf(agent, id, "left"), JSON.stringify(left));
        this.put(agent, { ...entry, left });
        return;
      }
      if (entry.outcome?.state !== "interrupted") return;
      const outcome = { ...entry.outcome, dismissed: true as const };
      await this.storage.set(
        keyOf(agent, id, "outcome"),
        JSON.stringify(outcome),
      );
      this.put(agent, { ...entry, outcome });
    });
  }

  /** Interrupted occurrences the owner has neither retried nor dismissed. */
  interrupted(agent: AgentKey): readonly WakeEntry[] {
    return this.unsettled(
      agent,
      (entry) =>
        entry.outcome?.state === "interrupted" && !entry.outcome.dismissed,
    );
  }
  /** Delivered occurrences whose turn a crash left unfinished, until the
   * owner has seen them or retried them. */
  unfinished(agent: AgentKey): readonly WakeEntry[] {
    return this.unsettled(
      agent,
      (entry) =>
        entry.outcome?.state === "accepted" &&
        !entry.done &&
        !!entry.left &&
        !entry.left.dismissed,
    );
  }
  private unsettled(agent: AgentKey, shown: (entry: WakeEntry) => boolean) {
    const entries = this.list(agent);
    const retried = this.retryParents(entries);
    return entries.filter(
      (entry) =>
        entry.record &&
        !entry.tombstone &&
        !retried.has(entry.id) &&
        shown(entry),
    );
  }
  private retryParents(entries: readonly WakeEntry[]) {
    return new Set(
      entries
        .filter((entry) => !failedRetry(entry))
        .map((entry) => entry.record?.retryOf ?? entry.tombstone?.retryOf),
    );
  }
  private compactsCompleted(record: WakeRecord | undefined) {
    return (
      !!record &&
      (this.storage.compactCompletedWakes === true ||
        (this.storage.compactCompletedWakes === "timers" && "timer" in record))
    );
  }

  async compactCompleted(agent: AgentKey, id: string, current: () => boolean) {
    if (!this.compactsCompleted(this.entry(agent, id)?.record)) return;
    await this.locked(id, async () => {
      const entry = this.entry(agent, id);
      if (current() && entry && stateOf(entry) === "completed")
        await this.pruneEntry(agent, id, false);
    });
  }

  /** Removes old payloads while preserving plugin outcomes and retry links. */
  async prune(agent: AgentKey, now = Date.now(), current = () => true) {
    const entries = this.list(agent);
    const retried = new Set(
      entries.flatMap((entry) => {
        const parent = entry.record?.retryOf ?? entry.tombstone?.retryOf;
        const state = stateOf(entry);
        return parent &&
          (state === "accepted" ||
            state === "completed" ||
            state === "interrupted")
          ? [parent]
          : [];
      }),
    );
    for (const {
      id,
      record,
      tombstone,
      claim,
      outcome,
      done,
      left,
      revision,
    } of entries) {
      if (!current()) return;
      if (
        tombstone
          ? tombstone.forget ||
            claim ||
            outcome ||
            done ||
            left ||
            revision ||
            (this.storage.compareAndSwap &&
              tombstone.terminal === "completed" &&
              tombstone.timer &&
              id !== checkpointId(tombstone.timer.occurrence))
          : record
            ? record.at < now - KEEP_MS ||
              (done && this.compactsCompleted(record))
            : revision
      )
        await this.locked(id, async () => {
          if (current()) await this.pruneEntry(agent, id, retried.has(id));
        });
    }
  }
  private async pruneEntry(agent: AgentKey, id: string, retried: boolean) {
    const entry = this.entry(agent, id);
    if (!entry) return;
    const save = (key: string, value: string | null) =>
      this.storage.set(key, value, { waitForOtherKeys: false });
    const { record } = entry;
    let { tombstone } = entry;
    if (!tombstone) {
      if (!record) {
        if (
          entry.revision &&
          (await this.storage.read(keyOf(agent, id))) === null
        ) {
          await save(keyOf(agent, id, "revision"), null);
          this.entries.get(agent)?.delete(id);
        }
        return;
      }
      const terminal = stateOf(entry);
      if (
        terminal === "prepared" ||
        terminal === "dispatching" ||
        terminal === "unreadable" ||
        (terminal === "accepted" && !retried && !entry.left?.dismissed) ||
        (terminal === "interrupted" &&
          !retried &&
          !(entry.outcome?.state === "interrupted" && entry.outcome.dismissed))
      )
        return;
      let timerProgress: WakeTombstone["timer"];
      if ("timer" in record && !record.retryOf) {
        if (!(await this.timerProgressSaved(agent, record.timer))) return;
        const { content: _, ...occurrence } = record.timer;
        timerProgress = { occurrence, reservationId: record.anchor.id };
      }
      tombstone = {
        v: VERSION,
        request: tombstoneRequest(record),
        terminal,
        ...(record.retryOf ? { retryOf: record.retryOf } : {}),
        ...(timerProgress ? { timer: timerProgress } : {}),
      };
      // The replacement keeps the outcome even if deleting the parts stops.
      await save(keyOf(agent, id), JSON.stringify(tombstone));
      const { record: _, ...parts } = entry;
      this.put(agent, { ...parts, tombstone });
    }
    await save(keyedStoreKey(agent, codexWakeKey(id)), null);
    for (const part of PARTS) await save(keyOf(agent, id, part), null);
    if (tombstone.forget) {
      const { forget: _, ...kept } = tombstone;
      tombstone = kept;
      await save(keyOf(agent, id), JSON.stringify(tombstone));
    }
    const checkpoint =
      tombstone.timer && checkpointId(tombstone.timer.occurrence);
    if (
      checkpoint &&
      id !== checkpoint &&
      tombstone.terminal === "completed" &&
      (await mergeTimerCheckpoint(
        this.storage,
        keyOf(agent, checkpoint),
        JSON.stringify(tombstone),
      ))
    ) {
      await save(keyOf(agent, id), null);
      this.entries.get(agent)?.delete(id);
    } else {
      this.put(agent, { id, tombstone });
    }
    this.own.get(agent)?.delete(id);
  }
  private async timerProgressSaved(
    agent: AgentKey,
    occurrence: TimerOccurrence,
  ) {
    const saved = await readSavedRecord(this.storage, agent);
    if (!saved) return false;
    if (saved.skipped?.[occurrence.slug]) return false;
    const timer = saved.attention[occurrence.slug]?.value;
    if (timer?.type !== "timer") return true;
    const state = saved.timers?.[occurrence.slug];
    if (state?.generation)
      return (
        state.generation !== occurrence.generation || state.used >= occurrence.n
      );
    return (
      (state?.armedAt ?? timer.armed_at) !== occurrence.armedAt ||
      (state?.used ?? 0) >= occurrence.n
    );
  }
  /** Deletes every occurrence of `agent`, with the agent. */
  async remove(agent: AgentKey) {
    for (const prefix of [agentPrefix(agent), keyedStorePrefix(agent)])
      for (const key of Object.keys(await this.storage.scan(prefix)))
        await this.storage.set(key, null);
    this.entries.delete(agent);
    delete this.discovery;
    this.release(agent);
  }
}

/** A fallback may finish a wake whose head made it into native storage
 * before the previous migration failed. Preserve that completion. */
export function restoredWakeCompletion(
  storage: AgentStore,
  key: string,
  saved: string,
  restored: string,
) {
  if (!key.startsWith(WAKE_PREFIX)) return false;
  const completion = readTombstone(restored);
  if (completion?.terminal !== "completed") return false;
  const record = readRecord(saved);
  const outcome = storage.get(`${key}.outcome`);
  return (
    record !== undefined &&
    completion.request === tombstoneRequest(record) &&
    completion.retryOf === record.retryOf &&
    (outcome === null ||
      (parse<Outcome>(outcome)?.state === "accepted" &&
        storage.get(`${key}.done`) === null))
  );
}

/** Settles occurrences copied in from another store, such as a window that
 * ran without agent storage: one that was not finished may have run since,
 * so it is interrupted, never sent again by itself. */
export async function settleRestored(
  storage: AgentStore,
  keys: readonly string[],
) {
  const restored = new Set(
    keys.flatMap((key) => {
      if (!key.startsWith(WAKE_PREFIX) || key.endsWith(".revision")) return [];
      const rest = key.slice(WAKE_PREFIX.length);
      const at = rest.lastIndexOf(":");
      const [id] = rest.slice(at + 1).split(".");
      return id ? [`${rest.slice(0, at)}\0${id}`] : [];
    }),
  );
  for (const pair of restored) {
    const [agent, id] = pair.split("\0") as [AgentKey, string];
    if (readTombstone(storage.get(keyOf(agent, id)))) continue;
    const outcome = storage.get(keyOf(agent, id, "outcome"));
    if (outcome !== null) continue;
    if (
      parse<Claim>(storage.get(keyOf(agent, id, "claim")))?.state ===
      "cancelled"
    )
      continue;
    await storage.add(
      keyOf(agent, id, "outcome"),
      JSON.stringify({ state: "interrupted", at: Date.now() }),
    );
  }
}
