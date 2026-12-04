import {
  clearView,
  listScopedViews,
  viewRevision,
  writeView,
} from "../../shared/view-state";

/** Buzz's own record that it sent a Solo question: the evidence that lets the
 * Outbox offer Retry for a held entry. A held entry is a plugin's until Buzz
 * can show it made that entry itself, and its shape alone shows nothing, so
 * Retry is offered only when this record, saved when Buzz made the event,
 * matches the entry's event id, the account and community, and the chat and
 * agent the event names. It is saved under its own view key, beside the kept
 * questions, not on the Outbox entry: an older Buzz neither lists nor reads
 * it, and the Outbox's record is unchanged. */
export const deliveryViewKey = (eventId: string) =>
  `solo-ask-delivery:${eventId}`;

type Delivery = {
  eventId: string;
  /** The account and community the question was sent from. */
  scope: string;
  viewer: string;
  chat: string;
  agent: string;
  /** When it was saved (ms). Not read by anything that decides a Retry; it
   * only tells a clean-up that a young record may belong to an entry another
   * window has yet to save. */
  at?: number;
  /** When a window of this community saw the delivery end: the entry was
   * Removed, or the relay accepted or confirmed it and the Outbox retired it.
   * Kept on the record, which outlives the Outbox entry while a kept question
   * names it, so a window that never saw the entry still learns that it
   * existed and ended. Only a clean-up deletes it. */
  ended?: number;
};

/** Saves the record for `eventId`, read back before it is trusted. */
export function recordSoloAskDelivery(
  scope: string,
  viewer: string | undefined,
  eventId: string,
  chat: string,
  agent: string,
) {
  if (!viewer || !eventId) return false;
  const record: Delivery = {
    eventId,
    scope,
    viewer,
    chat,
    agent,
    at: Date.now(),
  };
  return (
    writeView(scope, deliveryViewKey(eventId), record) &&
    viewRevision(scope, deliveryViewKey(eventId)) === JSON.stringify(record)
  );
}

/** The chat and agent Buzz sent `eventId` to, from this account's and
 * community's record of it. Undefined when there is none, when it can't be
 * read or makes no sense, or when it names another event, account or
 * community: never a guess. */
export function soloAskDelivery(
  scope: string,
  viewer: string | undefined,
  eventId: string,
): { chat: string; agent: string } | undefined {
  const saved = viewRevision(scope, deliveryViewKey(eventId));
  if (!saved || !viewer) return undefined;
  try {
    const record = JSON.parse(saved) as Record<string, unknown>;
    return record.eventId === eventId &&
      record.scope === scope &&
      record.viewer === viewer &&
      typeof record.chat === "string" &&
      typeof record.agent === "string"
      ? { chat: record.chat, agent: record.agent }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Marks the record for `eventId` as ended, saved and read back. False when
 * there is no readable record (nothing here was sent by Buzz as a Solo
 * question) or it can't be saved. */
export function endSoloAskDelivery(scope: string, eventId: string) {
  const saved = viewRevision(scope, deliveryViewKey(eventId));
  if (!saved) return false;
  try {
    const record = JSON.parse(saved) as Delivery;
    if (record.eventId !== eventId || record.scope !== scope) return false;
    if (typeof record.ended === "number") return true;
    const next: Delivery = { ...record, ended: Date.now() };
    return (
      writeView(scope, deliveryViewKey(eventId), next) &&
      viewRevision(scope, deliveryViewKey(eventId)) === JSON.stringify(next)
    );
  } catch {
    return false;
  }
}

/** Whether a window saw the delivery of `eventId` end (see `endSoloAskDelivery`).
 * False for a record that can't be read, or none. */
export function soloAskDeliveryEnded(scope: string, eventId: string) {
  const saved = viewRevision(scope, deliveryViewKey(eventId));
  if (!saved) return false;
  try {
    const record = JSON.parse(saved) as Delivery;
    return (
      record.eventId === eventId &&
      record.scope === scope &&
      typeof record.ended === "number"
    );
  } catch {
    return false;
  }
}

/** Ends the record once its delivery has ended: the relay took the question,
 * or the entry was removed, so nothing is left to retry. */
export function forgetSoloAskDelivery(scope: string, eventId: string) {
  try {
    clearView(scope, deliveryViewKey(eventId));
  } catch {
    // A leftover record names an event nothing holds.
  }
}

const DELIVERY_PREFIX = "solo-ask-delivery:";
/** The records of this account's and community's sends that are saved on this
 * device, with when each was saved (undefined for one saved before that was
 * kept). `complete` is false when storage could not be read through. */
export function listSoloAskDeliveries(scope: string) {
  const { entries, complete } = listScopedViews(scope, DELIVERY_PREFIX);
  return {
    complete,
    records: entries.flatMap(({ key, revision }) => {
      let at: number | undefined;
      try {
        const value = (JSON.parse(revision) as { at?: unknown } | null)?.at;
        if (typeof value === "number") at = value;
      } catch {
        // A record that can't be read still names an id to look at.
      }
      return [{ eventId: key.slice(DELIVERY_PREFIX.length), at }];
    }),
  };
}
