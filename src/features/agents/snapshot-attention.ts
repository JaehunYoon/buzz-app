// The `attention` field of a buzz-agent-snapshot v1 file: an agent's Interests
// and watches, each an agent-attention/v1 value keyed by the id in its slug.
// Readers that predate the field ignore it. A timer's `armed_at` and an event
// watch's `since` are runtime state: export leaves them out, and import sets
// them to the time of import, so a timer starts over and a watch matches only
// new events.
import {
  interestSlug,
  OBJECT_LIMIT,
  parseSlug,
  validateObject,
  watchSlug,
  type AttentionObject,
  type AttentionValue,
} from "./attention";

type Portable<T> = T extends unknown ? Omit<T, "armed_at" | "since"> : never;
export type SnapshotAttention = Readonly<{
  interests: Readonly<Record<string, Portable<AttentionValue>>>;
  watches: Readonly<Record<string, Portable<AttentionValue>>>;
}>;
/** Attention values by slug, Interests first, as an import writes them. */
export type ImportedAttention = Readonly<Record<string, AttentionValue>>;

/** The snapshot field for an agent's attention, or undefined when it has none. */
export function snapshotAttention(
  attention: Readonly<Record<string, AttentionObject>>,
): SnapshotAttention | undefined {
  const interests: Record<string, Portable<AttentionValue>> = {};
  const watches: Record<string, Portable<AttentionValue>> = {};
  for (const { slug, value } of Object.values(attention)) {
    const parsed = parseSlug(slug);
    if (!parsed) continue;
    const {
      armed_at: _,
      since: __,
      ...portable
    } = value as AttentionValue & {
      armed_at?: number;
      since?: number;
    };
    (parsed.space === "interest" ? interests : watches)[parsed.id] =
      portable as Portable<AttentionValue>;
  }
  return Object.keys(interests).length || Object.keys(watches).length
    ? { interests, watches }
    : undefined;
}

const record = (value: unknown, label: string) => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
};

/** The values in a snapshot's `attention`, ready to save for a new agent.
 * Throws, naming the object, when any of them is not one this app could save,
 * so an import never leaves part of an agent's attention behind. */
export function importedAttention(
  field: unknown,
  now = Math.floor(Date.now() / 1000),
): ImportedAttention | undefined {
  if (field === undefined) return undefined;
  const { interests = {}, watches = {} } = record(field, "attention");
  const ids = Object.keys(record(interests, "attention.interests"));
  const entries = [
    ...Object.entries(record(interests, "attention.interests")).map(
      ([id, value]) => [interestSlug(id), value] as const,
    ),
    ...Object.entries(record(watches, "attention.watches")).map(
      ([id, value]) => [watchSlug(id), stamped(value, now)] as const,
    ),
  ];
  if (ids.length > OBJECT_LIMIT || entries.length - ids.length > OBJECT_LIMIT)
    throw new Error(
      `A snapshot holds at most ${OBJECT_LIMIT} Interests and ${OBJECT_LIMIT} watches`,
    );
  const imported: Record<string, AttentionValue> = {};
  for (const [slug, value] of entries) {
    const problem = validateObject(slug, value);
    if (problem) throw new Error(`Attention ${slug}: ${problem}`);
    const valid = value as AttentionValue;
    if (valid.type !== "interest" && !ids.includes(valid.interest_id))
      throw new Error(
        `Attention ${slug} uses Interest ${valid.interest_id}, which the snapshot does not have`,
      );
    imported[slug] = valid;
  }
  return entries.length ? imported : undefined;
}

/** A watch armed now: a timer's schedule starts and an event watch's matching
 * begins at the time of import. */
function stamped(value: unknown, now: number) {
  if (!value || typeof value !== "object") return value;
  const watch = value as Record<string, unknown>;
  if (watch.type === "timer") return { ...watch, armed_at: now };
  if (watch.type === "event") return { ...watch, since: now };
  return watch;
}
