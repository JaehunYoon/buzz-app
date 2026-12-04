import { clearView, viewRevision, writeView } from "../../shared/view-state";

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
  const record: Delivery = { eventId, scope, viewer, chat, agent };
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

/** Ends the record once its delivery has ended: the relay took the question,
 * or the entry was removed, so nothing is left to retry. */
export function forgetSoloAskDelivery(scope: string, eventId: string) {
  try {
    clearView(scope, deliveryViewKey(eventId));
  } catch {
    // A leftover record names an event nothing holds.
  }
}
