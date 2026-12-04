import type { Delivery, Outbox } from "../relay/outbox";
import { listScopedViews } from "../../shared/view-state";
import {
  endSoloAskDelivery,
  forgetSoloAskDelivery,
  listSoloAskDeliveries,
} from "./solo-ask-delivery";

/** What this module needs of a session: its account and community, and its
 * Outbox. */
type ProvenanceOutbox = Pick<Outbox, "snapshot" | "subscribe" | "ready"> &
  Partial<Pick<Outbox, "withRecoveryJournal">>;
type Provenance = { scope: string; outbox: ProvenanceOutbox };

/** A record younger than this is left alone by the start-up sweep: it may
 * belong to an entry another window has made and not yet saved to the journal
 * this sweep reads. */
const YOUNG_MS = 10 * 60 * 1000;

/** Only an entry that can still be retried has a use for Buzz's record of the
 * send (`soloAskRetry` requires it). One the relay accepted or confirmed has
 * none, and neither has one that is gone. */
const retryable = (delivery: Delivery | undefined) =>
  delivery === "sending" || delivery === "unknown" || delivery === "failed";

/** The event ids that kept questions still need a record for: those a release
 * marked as handed on and whose Outbox entry was never saved, which Retry this
 * delivery verifies against the record. A mark the Outbox saved
 * (`saved: true`) is read by the entry's state instead. Undefined when the
 * saved questions can't be read through: nothing may then be decided. */
function neededByKept(scope: string): Set<string> | undefined {
  const { entries, complete } = listScopedViews(scope, "kept-questions:");
  if (!complete) return undefined;
  const named = new Set<string>();
  for (const { revision } of entries) {
    let list: unknown;
    try {
      list = JSON.parse(revision);
    } catch {
      return undefined;
    }
    if (!Array.isArray(list)) return undefined;
    for (const item of list) {
      const held = (item as { held?: unknown } | null)?.held;
      const transfer = (held as { transfer?: unknown } | null | undefined)
        ?.transfer;
      if (!transfer || typeof transfer !== "object") continue;
      const { eventId, saved } = transfer as {
        eventId?: unknown;
        saved?: unknown;
      };
      if (typeof eventId === "string" && saved !== true) named.add(eventId);
    }
  }
  return named;
}

/** The saved journal's entries by event id, or undefined when it can't be read
 * (or this Outbox has none): a delivery that can't be placed is never
 * dropped. */
async function journalStates(outbox: ProvenanceOutbox) {
  if (!outbox.withRecoveryJournal) return undefined;
  try {
    await outbox.ready();
    return await outbox.withRecoveryJournal(
      "solo-ask:provenance",
      async (journal) =>
        new Map(
          (await journal.read()).map((item) => [item.event.id, item.delivery]),
        ),
    );
  } catch {
    return undefined;
  }
}

/** Ends Buzz's record of sending each of `ids`, those of them that nothing
 * can still retry: no live entry and no entry in the saved journal that can be
 * retried, and no kept question that still needs the record. When the journal,
 * the Outbox or the kept questions can't be read, every record is kept. */
export async function retireSoloAskDeliveries(
  session: { scope: string; outbox: ProvenanceOutbox | undefined },
  ids: readonly string[],
  { sweep = false }: { sweep?: boolean } = {},
) {
  const outbox = session.outbox;
  if (!ids.length || !outbox) return;
  const saved = await journalStates(outbox);
  if (!saved) return;
  // Read together, with nothing awaited between: what is live, what the kept
  // questions name, and what is deleted.
  const live = new Map(
    outbox.snapshot().map((item) => [item.event.id, item.delivery]),
  );
  const needed = neededByKept(session.scope);
  if (!needed) return;
  const young = sweep
    ? new Map(
        listSoloAskDeliveries(session.scope).records.map((record) => [
          record.eventId,
          record.at,
        ]),
      )
    : undefined;
  for (const id of ids) {
    if (retryable(live.get(id)) || retryable(saved.get(id)) || needed.has(id))
      continue;
    const at = young?.get(id);
    if (young && at !== undefined && Date.now() - at < YOUNG_MS) continue;
    forgetSoloAskDelivery(session.scope, id);
  }
}

/** Ends the records of sends that are over, from the Outbox itself, whichever
 * window is showing it and whether or not the draft the question came from is
 * open: a delivery that fails or is restored after a reload keeps its record
 * while it can be retried, and it ends when the entry is removed, or the relay
 * accepted or confirmed it. A sweep once the Outbox has loaded ends the
 * records that nothing names any more. Returns the function that stops it. */
export function watchSoloAskDeliveries(session: Provenance) {
  let stopped = false;
  const open = new Set<string>();
  const ended = new Set<string>();
  const inspect = () => {
    if (stopped) return;
    const now = new Map(
      session.outbox
        .snapshot()
        .filter((item) => item.event.kind === 9)
        .map((item) => [item.event.id, item.delivery]),
    );
    const done: string[] = [];
    for (const [id, delivery] of now) {
      if (retryable(delivery)) {
        open.add(id);
        ended.delete(id);
      } else if (!ended.has(id)) {
        ended.add(id);
        open.delete(id);
        done.push(id);
      }
    }
    for (const id of open)
      if (!now.has(id)) {
        open.delete(id);
        ended.delete(id);
        done.push(id);
      }
    // Written first, and at once: the record may be kept for a question that
    // still names it, and another window that never saw the entry reads this.
    for (const id of done) endSoloAskDelivery(session.scope, id);
    if (done.length)
      void retireSoloAskDeliveries(session, done).catch(() => {});
  };
  const unsubscribe = session.outbox.subscribe(inspect);
  void session.outbox
    .ready()
    .then(() => {
      if (stopped) return;
      inspect();
      const { records, complete } = listSoloAskDeliveries(session.scope);
      if (!complete) return;
      return retireSoloAskDeliveries(
        session,
        records.map((record) => record.eventId),
        { sweep: true },
      );
    })
    .catch(() => {});
  return () => {
    stopped = true;
    unsubscribe();
  };
}
