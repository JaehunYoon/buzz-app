import {
  clearView,
  viewRevision,
  viewScopePurgeToken,
  writeView,
} from "../../shared/view-state";
import type { MentionPicks } from "../relay/messages";
import type { DraftPicks } from "./ComposerModels";
import { type ComposerToken, composerToken } from "./composer-token";
import { type MentionDraft, mentionDraft } from "./mention-draft";

/** How long a plugin may keep a handle before it stops working: past this the
 * plugin can't send the question, and it is shown as one that wasn't sent. */
export const HELD_TTL = 30 * 24 * 60 * 60 * 1000;
/** Whether a plugin may still send a held question. */
export const heldLive = (held: { at: number }, now = Date.now()) =>
  now - held.at < HELD_TTL;

/** An event as the Outbox would hold it, unsigned: the kept copy of the one
 * made for a release, so that event, and no other, is what gets sent. */
export type PreparedEvent = {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  content: string;
  tags: string[][];
};
function preparedEvent(value: unknown): PreparedEvent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, pubkey, created_at, kind, content, tags } = value as Record<
    string,
    unknown
  >;
  if (
    typeof id !== "string" ||
    typeof pubkey !== "string" ||
    typeof created_at !== "number" ||
    typeof kind !== "number" ||
    typeof content !== "string" ||
    !Array.isArray(tags) ||
    tags.some(
      (tag) =>
        !Array.isArray(tag) || tag.some((part) => typeof part !== "string"),
    )
  )
    return undefined;
  return { id, pubkey, created_at, kind, content, tags: tags as string[][] };
}

/** A kept question a send gate has taken, to publish later by asking the host
 * to release its handle. Everything needed to send it is here, on this
 * device, under the draft's kept questions: the plugin holds only `handle`.
 * Bound to the account and community by where it is saved, and to the one
 * plugin that took it by `gate`. */
export type HeldQuestion = {
  handle: string;
  /** The id of the plugin whose send gate took it. */
  gate: string;
  /** Its display name, for telling the person who is holding the question. */
  gateName: string;
  /** The Solo chat the question is for, and the agent it asks. */
  chat: string;
  agent: string;
  /** The message as it is sent, with the link to where it came from. */
  text: string;
  tokens?: readonly ComposerToken[] | undefined;
  /** The model and effort chosen for the agent's run. */
  picks: MentionPicks;
  at: number;
  /** Set while the question is being handed to the Outbox by a release, under
   * the lock on its kept list, and cleared or ended with the question. `at` is
   * when the release began. `event` is the event made for it, saved, and read
   * back, before the Outbox is given it, with `eventId` its id: from then on
   * nothing can make a second event for this question, and a release that
   * finds no Outbox entry for it queues this same event again. A reload that
   * finds one settles it: an `eventId` the Outbox holds is that delivery,
   * whatever state it is in: the question stays, shown with it, until the
   * relay confirms it. `saved` is set once the Outbox has saved that entry (the
   * event itself is no longer kept): an entry missing after that was retired,
   * so the question is never sent again. A mark with no `event` never reached
   * the Outbox, so the question waits again, to be released once. */
  transfer?:
    | { at: number; eventId?: string; event?: PreparedEvent; saved?: true }
    | undefined;
  /** Set when the person chose to send this question again as a new message,
   * after the relay was asked and had no event `from`, the one an earlier
   * release made and kept (so old that a retry could no longer re-date it).
   * Written, and read back, before the new ask runs, and with it the
   * `transfer` and its kept event are gone and `handle` is a new id nothing
   * indexes: `from` can never be sent, queued or retried from this question,
   * by this Buzz or an older one, which reads a question held by a plugin that
   * can no longer release it. A new hold ends this record. */
  replaced?: { from: string; at: number } | undefined;
};

/** A question a refused Solo chat could not give back to its draft, because
 * the draft holds something newer. It is kept on this device under that
 * draft's key, so leaving, coming back, a new connection or a restart finds
 * it, until it is put back, copied or discarded. Its model and effort picks
 * stay with it. */
export type KeptQuestion = {
  id: string;
  agent: string;
  draft: MentionDraft;
  picks?: DraftPicks | undefined;
  /** The reply in its thread the question was aimed at, which comes back with
   * it. */
  aimedAt?: string | undefined;
  /** The page that is still handing this question on (starting its chat, or
   * waiting in the queue), which shows it as nothing yet. Any other page, or a
   * restart, shows it as a question that wasn't sent. Taking it out of this
   * list, by putting it back or discarding it, withdraws it from that page. */
  pending?: string | undefined;
  /** A plugin's send gate has taken the question and sends it by releasing
   * `held.handle`. Until then it is shown as waiting for that plugin, and
   * putting it back in a draft or discarding it takes it back from the plugin. */
  held?: HeldQuestion | undefined;
};
/** Where Buzz finds the question a handle names. A handle is only random: it
 * says nothing of the draft, channel or thread the question came from, so this
 * index, saved under its own view key beside the kept list, maps it back. It
 * is bound to the account and community by where it is saved, ends with the
 * held question, and is a key an older Buzz neither lists nor reads. */
export const handleViewKey = (handle: string) => `solo-ask-handle:${handle}`;
const HANDLE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isHandle = (value: unknown): value is string =>
  typeof value === "string" && HANDLE.test(value);
export type HandleIndex = { draftKey: string; item: string };
/** Saves the index entry for `handle`, read back before it is trusted. */
export function writeHandle(scope: string, handle: string, to: HandleIndex) {
  if (!isHandle(handle) || !writeView(scope, handleViewKey(handle), to))
    return false;
  return viewRevision(scope, handleViewKey(handle)) === JSON.stringify(to);
}
/** The index entry for `handle`: null when there is none, undefined when this
 * device can't read it or it makes no sense, which is not the same as none. */
export function readHandle(
  scope: string,
  handle: string,
): HandleIndex | null | undefined {
  if (!isHandle(handle)) return null;
  const saved = viewRevision(scope, handleViewKey(handle));
  if (saved === undefined) return undefined;
  if (saved === null) return null;
  try {
    const { draftKey, item } = JSON.parse(saved) as Record<string, unknown>;
    return typeof draftKey === "string" && typeof item === "string"
      ? { draftKey, item }
      : undefined;
  } catch {
    return undefined;
  }
}
export function forgetHandle(scope: string, handle: string) {
  if (!isHandle(handle)) return;
  try {
    clearView(scope, handleViewKey(handle));
  } catch {
    // A leftover index entry names nothing: its question is gone.
  }
}
export const noKept: readonly KeptQuestion[] = [];
export const keptViewKey = (draftKey: string) => `kept-questions:${draftKey}`;
export const keptListeners = new Set<() => void>();
/** Questions that could not be saved on this device, kept for this page only,
 * with the scope's purge token at the time: leaving the community purges its
 * device data, and what was only in memory must not outlive that. */
const keptUnsaved = new Map<
  string,
  { purge: string | null | undefined; kept: readonly KeptQuestion[] }
>();
/** The last parse of each saved list, so a snapshot is stable until it changes. */
const keptParsed = new Map<
  string,
  { revision: string | null | undefined; kept: readonly KeptQuestion[] }
>();
/** What a saved `held` says, or nothing when it can't be read: a question
 * that isn't readable as held is still kept, to copy or put back. */
function heldQuestion(value: unknown): HeldQuestion | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { handle, gate, gateName, chat, agent, text, tokens, picks, at } =
    value as Record<string, unknown>;
  if (
    typeof handle !== "string" ||
    !handle ||
    typeof gate !== "string" ||
    typeof gateName !== "string" ||
    typeof chat !== "string" ||
    typeof agent !== "string" ||
    typeof text !== "string" ||
    typeof at !== "number" ||
    !picks ||
    typeof picks !== "object" ||
    (tokens !== undefined && !Array.isArray(tokens))
  )
    return undefined;
  const chips = (tokens ?? []).map(composerToken);
  if (chips.some((chip) => !chip)) return undefined;
  const marked = (value as { transfer?: unknown }).transfer;
  const prepared = preparedEvent((marked as { event?: unknown } | null)?.event);
  const transfer =
    marked &&
    typeof marked === "object" &&
    typeof (marked as { at?: unknown }).at === "number"
      ? {
          at: (marked as { at: number }).at,
          ...(typeof (marked as { eventId?: unknown }).eventId === "string"
            ? { eventId: (marked as { eventId: string }).eventId }
            : {}),
          // An event whose id isn't the one marked is not trusted.
          ...(prepared &&
          prepared.id === (marked as { eventId?: unknown }).eventId
            ? { event: prepared }
            : {}),
          ...((marked as { saved?: unknown }).saved === true
            ? { saved: true as const }
            : {}),
        }
      : undefined;
  const swapped = (value as { replaced?: unknown }).replaced;
  const replaced =
    swapped &&
    typeof swapped === "object" &&
    typeof (swapped as { from?: unknown }).from === "string" &&
    (swapped as { from: string }).from &&
    typeof (swapped as { at?: unknown }).at === "number"
      ? {
          from: (swapped as { from: string }).from,
          at: (swapped as { at: number }).at,
        }
      : undefined;
  return {
    handle,
    gate,
    gateName,
    chat,
    agent,
    text,
    ...(chips.length ? { tokens: chips as ComposerToken[] } : {}),
    picks: picks as MentionPicks,
    at,
    ...(transfer ? { transfer } : {}),
    ...(replaced ? { replaced } : {}),
  };
}
export function parseKept(revision: string | null | undefined) {
  if (!revision) return noKept;
  try {
    const list: unknown = JSON.parse(revision);
    if (!Array.isArray(list)) return noKept;
    const kept = list.flatMap((item: unknown): KeptQuestion[] => {
      if (!item || typeof item !== "object") return [];
      const { id, agent, draft, picks, aimedAt, pending, held } =
        item as Record<string, unknown>;
      if (typeof id !== "string" || typeof agent !== "string") return [];
      const taken = heldQuestion(held);
      return [
        {
          id,
          agent,
          draft: mentionDraft(draft),
          ...(picks && typeof picks === "object"
            ? { picks: picks as DraftPicks }
            : {}),
          ...(typeof aimedAt === "string" && aimedAt ? { aimedAt } : {}),
          ...(typeof pending === "string" && pending ? { pending } : {}),
          ...(taken ? { held: taken } : {}),
        },
      ];
    });
    return kept.length ? kept : noKept;
  } catch {
    return noKept;
  }
}
export function keptAt(scope: string, draftKey: string) {
  const id = `${scope}\n${draftKey}`;
  const unsaved = keptUnsaved.get(id);
  if (unsaved) {
    if (unsaved.purge === viewScopePurgeToken(scope)) return unsaved.kept;
    keptUnsaved.delete(id);
  }
  const revision = viewRevision(scope, keptViewKey(draftKey));
  const parsed = keptParsed.get(id);
  if (parsed && parsed.revision === revision) return parsed.kept;
  const kept = parseKept(revision);
  keptParsed.set(id, { revision, kept });
  return kept;
}
function forgetKept(scope: string, draftKey: string) {
  try {
    clearView(scope, keptViewKey(draftKey));
    return true;
  } catch {
    return false;
  }
}
/** Saves what `change` makes of the draft's kept questions. A write that
 * storage refuses is kept in this page's memory over what storage still holds,
 * unless `durable`: a change that must be real, like taking a held question
 * back from its plugin, leaves the list exactly as saved when it can't be
 * written, so nothing is hidden here that another window can still send. */
export function keepQuestions(
  scope: string,
  draftKey: string,
  change: (kept: readonly KeptQuestion[]) => readonly KeptQuestion[],
  { durable = false }: { durable?: boolean } = {},
) {
  const before = keptAt(scope, draftKey);
  const next = change(before);
  const id = `${scope}\n${draftKey}`;
  const saved = next.length
    ? writeView(scope, keptViewKey(draftKey), next)
    : forgetKept(scope, draftKey);
  // A handle ends with the question it names, however that happens.
  if (saved) {
    const still = new Set(next.flatMap((item) => item.held?.handle ?? []));
    for (const item of before)
      if (item.held && !still.has(item.held.handle))
        forgetHandle(scope, item.held.handle);
  }
  // What storage refused stays here, over whatever it still holds.
  if (saved) keptUnsaved.delete(id);
  else if (!durable)
    keptUnsaved.set(id, { purge: viewScopePurgeToken(scope), kept: next });
  for (const listener of keptListeners) listener();
  return saved;
}
