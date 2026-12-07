import { getEventHash } from "nostr-tools";
import type { SendGate } from "../conversation/contracts";
import type { Contribution } from "../../plugins/contributions";
import { viewRevision } from "../../shared/view-state";
import type { RelaySession } from "../relay/session";
import { composerToken } from "./composer-token";
import {
  type HeldQuestion,
  heldLive,
  type PreparedEvent,
  type KeptQuestion,
  keepQuestions,
  keptAt,
  keptViewKey,
  parseKept,
  readHandle,
  writeHandle,
} from "./kept-questions";
import type { OutgoingEvent } from "../relay/outbox";
import { followUpMessage } from "./follow-up-message";
import { followUpQueue, SendCancelled } from "./follow-up-queue";
import { signMessageTokens } from "./message-tokens";
import { soloAskDelivery, soloAskDeliveryEnded } from "./solo-ask-delivery";
import { retireSoloAskDeliveries } from "./solo-ask-provenance";
import {
  type AskGate,
  type AskQueue,
  askInSolo,
  type QuestionCustody,
  QuestionTakenBack,
  type QuestionOutcome,
  refreshedSoloAskChat,
  retrySoloAsk,
  soloAskBlocked,
  soloAskHeld,
  soloAskTarget,
} from "./solo-ask";

/** A handle names one question a plugin's send gate took. It is only a random
 * id: nothing in it says which draft, channel or thread the question came
 * from. Buzz saves where the question is under the handle (see
 * `handleViewKey`) before anything is told of it, and throws when that can't
 * be saved. The plugin treats the handle as opaque. */
export function mintHandle(scope: string, draftKey: string, item: string) {
  const handle = crypto.randomUUID();
  if (!writeHandle(scope, handle, { draftKey, item }))
    throw new Error(
      "Couldn’t save this question on this device, so it wasn’t asked. Your draft is kept.",
    );
  return handle;
}

const UNREADABLE =
  "Buzz can’t read this device’s saved questions right now. Try again in a moment.";
const EXPIRED =
  "This question waited too long for the plugin to send it. It’s kept in the draft for you to copy or put back.";
const GONE =
  "This question is no longer waiting to be sent. It was sent already, or taken back.";

/** Releases in progress, by account, plugin and handle: a second release of
 * the same handle gets the first one's answer, so the question is delivered
 * once. */
const releasing = new Map<string, Promise<string>>();

/** Finds the question `handle` names that is held for plugin `pluginId`, read
 * from this account's and community's own saved questions. */
function waiting(session: RelaySession, pluginId: string, handle: unknown) {
  const where =
    typeof handle === "string" ? readHandle(session.scope, handle) : null;
  // An index that can't be read is not a missing one: the question may be
  // behind it, so nothing is sent on a guess.
  if (where === undefined) throw new Error(UNREADABLE);
  const draftKey = where?.draftKey;
  // Likewise a list that can't be read, or makes no sense, is not an empty one.
  if (draftKey) {
    const saved = viewRevision(session.scope, keptViewKey(draftKey));
    if (saved === undefined) throw new Error(UNREADABLE);
    if (saved !== null)
      try {
        JSON.parse(saved);
      } catch {
        throw new Error(UNREADABLE);
      }
  }
  const found: KeptQuestion | undefined = draftKey
    ? keptAt(session.scope, draftKey).find(
        (item) => item.id === where?.item && item.held?.handle === handle,
      )
    : undefined;
  if (!draftKey || !found?.held) throw new Error(GONE);
  if (found.held.gate !== pluginId)
    throw new Error("This question isn’t waiting for this plugin.");
  // Expired, it is refused and never sent as an ordinary question: it stays
  // kept, shown as not sent, for the person.
  if (!heldLive(found.held)) throw new Error(EXPIRED);
  return { draftKey, item: found, held: found.held };
}

const NO_LOCKS =
  "This browser can’t make sure another window isn’t sending this question too, so Buzz won’t send it from here. It stays kept: copy it or put it back in your draft.";
const UNCONFIRMED =
  "Buzz couldn’t confirm that this device saved the question for sending. It stays kept; try again in a moment.";
const TAKEN_BACK = "Couldn’t update this device’s saved copy of the question.";

/** Runs `run` while holding an exclusive Web Lock on one draft's kept
 * questions (`buzz-solo-ask:<scope>:<draft key>`), as the follow-up queue
 * locks a chat. Every release, Put back and Discard of a held question takes
 * it, so only one window at a time reads the list, decides, and changes it.
 * With no Web Locks it refuses, so nothing is sent or taken back without
 * one. */
export function withKeptLock<T>(
  scope: string,
  draftKey: string,
  run: () => Promise<T>,
): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.reject(new Error(NO_LOCKS));
  return locks.request(`buzz-solo-ask:${scope}:${draftKey}`, run);
}

/** Runs `run` under the same lock as `withKeptLock`, for a question still
 * pending in the window that asked it: its send claim and another window's Put
 * back or Discard take it in turn, so the question is either sent or taken
 * back, never both. Where Web Locks don't exist it runs `run` as before. */
export function exclusiveKept<T>(
  scope: string,
  draftKey: string,
  run: () => T,
): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.resolve().then(run);
  return locks.request(`buzz-solo-ask:${scope}:${draftKey}`, async () => run());
}

/** Holds the lock `exclusiveKept` takes until the returned function is called:
 * for a queued question, from the start of a release attempt until it ends, so
 * the queue's synchronous publish claims it under the lock. Resolves at once,
 * holding nothing, where Web Locks don't exist. */
export function holdKept(scope: string, draftKey: string): Promise<() => void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.resolve(() => {});
  return new Promise((granted, failed) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    locks
      .request(`buzz-solo-ask:${scope}:${draftKey}`, () => {
        granted(release);
        return held;
      })
      .catch(failed);
  });
}

/** Put back or Discard of one kept question: `decide` runs under the draft's
 * kept-question lock, which a release, a send claim and another window's
 * take-back all hold, with the question as read under it, never as it was
 * shown. A question a plugin's gate holds is settled first (see
 * `settleTransfers`), so one a release handed on is seen with its delivery;
 * where Web Locks don't exist it is refused, as `withKeptLock` refuses it.
 * One still pending in the window that asked it is decided as before. */
export function takeBackKept<T>(
  session: Pick<RelaySession, "scope" | "outbox">,
  draftKey: string,
  id: string,
  decide: (current: KeptQuestion | undefined) => T,
): Promise<T> {
  const find = () =>
    keptAt(session.scope, draftKey).find((entry) => entry.id === id);
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  const run = async () => {
    if (find()?.held) {
      if (!locks) throw new Error(NO_LOCKS);
      await settleTransfers(session, draftKey);
    }
    return decide(find());
  };
  return locks
    ? locks.request(`buzz-solo-ask:${session.scope}:${draftKey}`, run)
    : run();
}

/** The Outbox entry `eventId`, from this window's own operations or, failing
 * that, the shared saved journal (`mine` is false: another window owns it).
 * Undefined when the Outbox holds none. Throws when that can't be told. */
async function outboxEntry(
  session: Pick<RelaySession, "outbox">,
  eventId: string,
): Promise<{ entry: OutgoingEvent; mine: boolean } | undefined> {
  const outbox = session.outbox;
  if (!outbox) throw new Error(UNCONFIRMED);
  const live = outbox.snapshot().find((item) => item.event.id === eventId);
  if (live) return { entry: live, mine: true };
  if (!outbox.withRecoveryJournal) throw new Error(UNCONFIRMED);
  const saved = await outbox.withRecoveryJournal(
    `solo-ask:${eventId}`,
    async (journal) =>
      (await journal.read()).find((item) => item.event.id === eventId),
  );
  return saved ? { entry: saved, mine: false } : undefined;
}
const confirmed = (entry: OutgoingEvent) =>
  entry.delivery === "accepted" || entry.delivery === "seen";

/** Settles every held question of the draft that a release began to hand on,
 * for a window that finds it after a crash, a reload or a delivery that has
 * moved on. Call it only under `withKeptLock`.
 * - No event made for it yet: it waits for its plugin again, to be released
 *   once.
 * - An event made and kept but no entry the Outbox has: it may still be
 *   saved by the window that made it, so the mark stays, and the next release
 *   queues that same event again, never another.
 * - An entry the relay confirmed, or one the Outbox saved and has since
 *   retired, or one any window saw Removed or confirmed (Buzz's record of the
 *   send says so): it leaves the list, and is never sent again.
 * - Any other entry, sending, unconfirmed or not sent: the question stays,
 *   shown with that same delivery, for inspection or Retry of that event. */
export async function settleTransfers(
  session: Pick<RelaySession, "scope" | "outbox">,
  draftKey: string,
) {
  const marked = keptAt(session.scope, draftKey).filter(
    (item) => item.held?.transfer,
  );
  if (!marked.length) return;
  const outcome = new Map<string, "wait" | "leave" | "keep">();
  for (const item of marked) {
    const transfer = item.held?.transfer;
    const found = transfer?.eventId
      ? await outboxEntry(session, transfer.eventId)
      : undefined;
    outcome.set(
      item.id,
      !found
        ? transfer?.saved ||
          // A window saw this entry end (Removed, or confirmed and retired):
          // it is not sent again, and not left as a release to finish.
          (transfer?.eventId &&
            soloAskDeliveryEnded(session.scope, transfer.eventId))
          ? "leave"
          : transfer?.event
            ? "keep"
            : "wait"
        : confirmed(found.entry)
          ? "leave"
          : "keep",
    );
  }
  const saved = keepQuestions(
    session.scope,
    draftKey,
    (kept) =>
      kept.flatMap((item) => {
        const decided = outcome.get(item.id);
        if (!decided || decided === "keep" || !item.held) return [item];
        if (decided === "leave") return [];
        return [{ ...item, held: { ...item.held, transfer: undefined } }];
      }),
    { durable: true },
  );
  // A delivery that ended has nothing left to retry. Its record ends only
  // when the Outbox, as its journal saved it, shows nothing that can be
  // retried (see `retireSoloAskDeliveries`).
  if (saved)
    await retireSoloAskDeliveries(
      session,
      marked.flatMap((item) => {
        const eventId = item.held?.transfer?.eventId;
        return eventId && outcome.get(item.id) === "leave" ? [eventId] : [];
      }),
    );
}

/** Waits until the saved Outbox journal holds the entry made for a release,
 * so a window that closes right after still finds the question's delivery. */
async function savedInOutbox(
  session: Pick<RelaySession, "outbox">,
  eventId: string,
) {
  const outbox = session.outbox;
  if (!outbox?.withRecoveryJournal) throw new Error(UNCONFIRMED);
  await outbox.ready();
  await outbox.withRecoveryJournal(`solo-ask:${eventId}`, async (journal) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      await journal.flush();
      if ((await journal.read()).some((item) => item.event.id === eventId))
        return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(UNCONFIRMED);
  });
}

/** Takes a released question out of the list once the relay has confirmed it,
 * or its entry is gone, in a window that is still open to see it. A window
 * that closes first leaves it for the next one to settle. */
function settleWhenConfirmed(
  session: Pick<RelaySession, "scope" | "outbox">,
  draftKey: string,
  eventId: string,
) {
  const outbox = session.outbox;
  if (!outbox) return;
  const stop = outbox.subscribe(() => {
    const entry = outbox.snapshot().find((item) => item.event.id === eventId);
    if (entry && !confirmed(entry)) return;
    stop();
    void withKeptLock(session.scope, draftKey, () =>
      settleTransfers(session, draftKey),
    ).catch(() => {});
  });
}

/** Sends a question a plugin's send gate took, when the plugin releases its
 * handle. The question is Buzz's, not the plugin's: it is read from this
 * device's saved questions, checked again against the Solo chat's visibility
 * and roster as read from the relay now, and handed to the outbox guarded, so
 * every delivery of it, Retry included, is checked again. Two windows
 * releasing one handle send it once: the list is read, decided and changed
 * only under an exclusive Web Lock on its draft, and it stays in the list,
 * marked as being handed on, until the Outbox has saved its entry, so a
 * window that closes midway leaves either the waiting question or its
 * delivery, never neither and never two. A refusal leaves it for the person to
 * see, copy, put back in a draft or discard. */
export function releaseHeldAsk(
  session: RelaySession,
  pluginId: string,
  handle: string,
): Promise<string> {
  const id = `${session.scope}\n${pluginId}\n${handle}`;
  const running = releasing.get(id);
  if (running) return running;
  const run = release(session, pluginId, handle).finally(() =>
    releasing.delete(id),
  );
  releasing.set(id, run);
  return run;
}
/** What each handle sent in this page, so a release repeated after it finished
 * returns the same event instead of reading as a question taken back. Another
 * window that releases it after it was sent finds it gone and is refused. */
const sent = new Map<string, string>();

async function release(
  session: RelaySession,
  pluginId: string,
  handle: string,
): Promise<string> {
  const done = sent.get(`${session.scope}\n${pluginId}\n${handle}`);
  if (done) return done;
  const first = waiting(session, pluginId, handle);
  // An ask is a message to its Solo chat, never a reply in a thread; the
  // chat and agent are the ones written down, not anything the plugin says.
  // The relay is read before the lock, so no window waits on it, and the
  // Outbox checks the chat again before each delivery.
  const chat = await session.channelWrites.refreshMembership(first.held.chat);
  const blocked = soloAskBlocked(session, chat, first.held.agent);
  if (blocked) throw new Error(blocked);
  return withKeptLock(session.scope, first.draftKey, async () => {
    // Another window may have been handing it on, or died doing so.
    await settleTransfers(session, first.draftKey);
    // Read again under the lock: if another window sent it, it is gone.
    const { draftKey, item, held } = waiting(session, pluginId, handle);
    // A handing on that is still open: the Outbox has this question's entry,
    // so what is left is that same delivery. Retried when it didn't land,
    // never made again.
    const open = held.transfer?.eventId;
    // The event made for an earlier release that no Outbox entry shows: queued
    // again as it is, so it can't become a second event.
    let reuse: PreparedEvent | undefined;
    if (open) {
      const found = await outboxEntry(session, open);
      if (found) {
        if (
          found.mine &&
          (found.entry.delivery === "unknown" ||
            found.entry.delivery === "failed")
        ) {
          retrySoloAsk(session, held.chat, held.agent, open);
          return open;
        }
        // Sending, or owned by another window: it is on its way, once.
        return open;
      }
      reuse = held.transfer?.event;
      if (!reuse) throw new Error(UNCONFIRMED);
    }
    const eventId = await deliver(session, draftKey, item, held, reuse);
    sent.set(`${session.scope}\n${pluginId}\n${handle}`, eventId);
    return eventId;
  });
}

/** Saves `transfer` as the mark on one kept question, durably, and reads it
 * back from storage, not from page memory. */
function markTransfer(
  scope: string,
  draftKey: string,
  itemId: string,
  transfer: HeldQuestion["transfer"],
) {
  const saved = keepQuestions(
    scope,
    draftKey,
    (kept) =>
      kept.map((entry) =>
        entry.id === itemId && entry.held
          ? { ...entry, held: { ...entry.held, transfer } }
          : entry,
      ),
    { durable: true },
  );
  const stored = parseKept(viewRevision(scope, keptViewKey(draftKey))).find(
    (entry) => entry.id === itemId,
  );
  return (
    saved &&
    JSON.stringify(stored?.held?.transfer ?? null) ===
      JSON.stringify(transfer ?? null)
  );
}

/** Hands one held question to the Outbox through the guarded path, and returns
 * its event's id. Call it only under `withKeptLock`, with `item` read under
 * it. With `reuse`, that event, kept for an earlier release, is queued exactly
 * as it is; without, the event is made now and kept before the Outbox has it.
 * The one place a question is delivered: a plugin's release and the person's
 * Retry this delivery both come here. */
async function deliver(
  session: RelaySession,
  draftKey: string,
  item: KeptQuestion,
  held: HeldQuestion,
  reuse: PreparedEvent | undefined,
): Promise<string> {
  const mark = (transfer: HeldQuestion["transfer"]) =>
    markTransfer(session.scope, draftKey, item.id, transfer);
  const tokens = (held.tokens ?? []).map((token) => {
    const valid = composerToken(token);
    if (!valid) throw new Error("This message has an invalid chip.");
    return valid;
  });
  const startedAt = held.transfer?.at ?? Date.now();
  if (!reuse && !mark({ at: startedAt })) {
    mark(undefined);
    throw new Error(TAKEN_BACK);
  }
  // Set once the event is known and kept: from then on nothing may clear
  // its mark, as the Outbox may deliver it.
  let recorded = !!reuse;
  let eventId: string;
  try {
    const guard = soloAskHeld(session, held.chat, held.agent);
    eventId = signMessageTokens(tokens, () =>
      session.messages.send(
        held.chat,
        held.text,
        [held.agent],
        [],
        undefined,
        [],
        held.picks,
        {
          ...guard,
          prepared: {
            ...(reuse ? { event: reuse } : {}),
            // The event's id is saved, and read back, before the Outbox can
            // save or deliver it; when that fails nothing was queued.
            before(event) {
              if (!reuse) {
                const made = {
                  id: event.id,
                  pubkey: event.pubkey,
                  created_at: event.created_at,
                  kind: event.kind,
                  content: event.content,
                  tags: event.tags.map((tag) => [...tag]),
                };
                if (
                  !mark({
                    at: startedAt,
                    eventId: event.id,
                    event: made,
                  })
                )
                  throw new Error(TAKEN_BACK);
              }
              // Buzz's record that it made this event, which Retry needs.
              guard.prepared.before(event);
              recorded = true;
            },
          },
        },
      ),
    );
  } catch (error) {
    const marked = parseKept(
      viewRevision(session.scope, keptViewKey(draftKey)),
    ).find((entry) => entry.id === item.id)?.held?.transfer;
    // The Outbox holds it after all: that is the delivery.
    if (
      marked?.eventId &&
      session.outbox?.snapshot().some((it) => it.event.id === marked.eventId)
    )
      eventId = marked.eventId;
    else {
      // Nothing was queued. Before the event was kept it is waiting for the
      // plugin again; after, its kept event is sent by the next release.
      if (!recorded) mark(undefined);
      throw error;
    }
  }
  // Marked as saved only once the Outbox has saved the entry. If that can't
  // be confirmed it stays marked as it is: the entry is looked for again,
  // and when it isn't there, the same event is queued again.
  await savedInOutbox(session, eventId);
  mark({ at: startedAt, eventId, saved: true });
  // It stays in the list, with its delivery, until the relay confirms it:
  // a delivery that doesn't land can then still be retried from it.
  settleWhenConfirmed(session, draftKey, eventId);
  return eventId;
}

const NOT_VERIFIED =
  "Buzz can’t verify that its plugin released this question, so it wasn’t sent again. It stays kept: copy it, or wait for the plugin.";

/** The event Buzz kept for a release the plugin began, when everything Buzz
 * holds shows that release was Buzz's own and finished its part: the question
 * is marked as handed on with its event (and not yet as saved); the event is
 * this account's message, whole (its id is its own hash, the one marked), to
 * exactly this question's chat and agent; Buzz's record of sending that id
 * names that same chat and agent, account and community; and the release
 * began while the plugin's hold was still good. Undefined for anything less:
 * never a guess. A mark with no event is not here: it stays with its plugin.
 * Elapsed time proves nothing, and is not asked. */
export function strandedRelease(
  session: Pick<RelaySession, "scope" | "viewer">,
  item: KeptQuestion,
): PreparedEvent | undefined {
  const held = item.held;
  const transfer = held?.transfer;
  const event = transfer?.event;
  if (!held || !transfer || !event || transfer.saved) return undefined;
  const viewer = session.viewer;
  if (!viewer || event.id !== transfer.eventId) return undefined;
  const target = soloAskTarget({ event });
  const record = soloAskDelivery(session.scope, viewer, event.id);
  if (
    event.pubkey !== viewer ||
    getEventHash(event) !== event.id ||
    target?.chat !== held.chat ||
    target.agent !== held.agent ||
    record?.chat !== held.chat ||
    record.agent !== held.agent ||
    // The release began while the hold was good, as any release must.
    transfer.at < held.at ||
    !heldLive(held, transfer.at)
  )
    return undefined;
  return event;
}

/** Whether the saved journal itself holds the entry `eventId`. */
async function journalHolds(
  session: Pick<RelaySession, "outbox">,
  eventId: string,
) {
  const outbox = session.outbox;
  if (!outbox?.withRecoveryJournal) throw new Error(UNCONFIRMED);
  return outbox.withRecoveryJournal(`solo-ask:${eventId}`, async (journal) =>
    (await journal.read()).some((item) => item.event.id === eventId),
  );
}

/** Finds the questions of the draft whose release began, whose kept event the
 * Outbox never saved an entry for, and that Buzz can verify (see
 * `strandedRelease`): the ones the person may finish with `retryStrandedAsk`.
 * Call it only under `withKeptLock`. It settles first, then reads the Outbox
 * for each kept event, this window's operations and the shared journal.
 * - An entry, in any state, owns the send, so nothing is offered. One the
 *   journal holds also ends the mark's uncertainty: it is marked saved, so an
 *   entry confirmed or dismissed later is gone for good, not a release to
 *   finish.
 * - A journal that can't be read says nothing: nothing is offered, and
 *   `unreadable` is called so the caller asks again.
 * It changes nothing else and sends nothing. */
export async function reconcileStranded(
  session: Pick<RelaySession, "scope" | "outbox" | "viewer">,
  draftKey: string,
  /** Called when the Outbox or its journal couldn't be read for some
   * question, so the answer may be missing one: the caller asks again. */
  unreadable?: () => void,
): Promise<ReadonlySet<string>> {
  const stranded = new Set<string>();
  try {
    await settleTransfers(session, draftKey);
  } catch {
    unreadable?.();
    return stranded;
  }
  for (const item of keptAt(session.scope, draftKey)) {
    const transfer = item.held?.transfer;
    if (!transfer?.event || transfer.saved || !transfer.eventId) continue;
    try {
      const found = await outboxEntry(session, transfer.eventId);
      if (found) {
        // Only an entry the journal holds is saved: this window's own may
        // still be on its way there.
        if (!found.mine || (await journalHolds(session, transfer.eventId)))
          markTransfer(session.scope, draftKey, item.id, {
            at: transfer.at,
            eventId: transfer.eventId,
            saved: true,
          });
        continue;
      }
    } catch {
      unreadable?.();
      continue;
    }
    if (strandedRelease(session, item)) stranded.add(item.id);
  }
  return stranded;
}

/** The person's Retry this delivery: finishes a release a plugin began, that
 * Buzz can verify (see `strandedRelease`) and that no Outbox entry shows, by
 * queueing the event Buzz kept for it, that same event, through the one guarded
 * path a release uses. No plugin is needed: Buzz holds the evidence. Like a
 * release, it reads the chat from the relay first, so a chat that is no longer
 * private to the person and the agent is refused, with nothing signed or sent,
 * and takes the draft's lock, then reads again: an entry that has appeared
 * since (a second window, or the plugin's late release) is that delivery, and
 * its id is returned. So one event and one entry result, however many ask. */
export async function retryStrandedAsk(
  session: RelaySession,
  draftKey: string,
  itemId: string,
): Promise<string> {
  const find = () =>
    keptAt(session.scope, draftKey).find((i) => i.id === itemId);
  const first = find();
  if (!first) throw new Error(GONE);
  if (!first.held?.transfer) throw new Error(NOT_VERIFIED);
  const chat = await session.channelWrites.refreshMembership(first.held.chat);
  const blocked = chat
    ? soloAskBlocked(session, chat, first.held.agent)
    : "This Solo chat is no longer available, so the question wasn’t sent.";
  if (blocked) throw new Error(blocked);
  return withKeptLock(session.scope, draftKey, async () => {
    await settleTransfers(session, draftKey);
    const item = find();
    if (!item) throw new Error(GONE);
    const held = item.held;
    const eventId = held?.transfer?.eventId;
    if (!held || !eventId) throw new Error(NOT_VERIFIED);
    // An entry owns the send, whoever made it: it is that delivery, once.
    if (await outboxEntry(session, eventId)) return eventId;
    const event = strandedRelease(session, item);
    if (!event) throw new Error(NOT_VERIFIED);
    // The relay refuses an event this old, and Buzz never re-dates one: where
    // it can ask the relay itself, an old event is checked and, if the relay
    // has none, sent as a new message (`sendStrandedAsNew`), never queued
    // again as it is.
    if (session.strongLookup && oldKeptEvent(event)) throw new Error(TOO_OLD);
    return deliver(session, draftKey, item, held, event);
  });
}

/** The relay refuses an event made more than this long ago (the desktop host's
 * writer reads it back first, and never re-dates it). */
export const OLD_EVENT_MS = 15 * 60 * 1000;
/** Whether `event` is older than the relay accepts for a first delivery, by the
 * rule the host's writer applies. */
export const oldKeptEvent = (
  event: Pick<PreparedEvent, "created_at">,
  now = Date.now(),
) => event.created_at < Math.floor(now / 1000) - OLD_EVENT_MS / 1000;
/** A question whose release Buzz can verify (see `strandedRelease`) and whose
 * kept event is old: the person can't retry that delivery, only ask the relay
 * whether it has it and, if it has none, send the question as a new message. */
export function oldStrandedQuestion(
  session: Pick<RelaySession, "scope" | "viewer">,
  item: KeptQuestion,
  now = Date.now(),
) {
  const event = strandedRelease(session, item);
  return event && oldKeptEvent(event, now) ? event : undefined;
}

const TOO_OLD =
  "This question was made too long ago to be sent again as it is. Check the conversation, then send it as a new message.";
const NOT_OLD =
  "This question can still be retried as it is. Use Retry this delivery.";
const CHECK_AGAIN =
  "Buzz couldn’t check whether the relay has this question. It stays as it was: check again in a moment, or copy it.";
const ON_ITS_WAY =
  "This question’s delivery has appeared in the Outbox since, so it wasn’t sent again. It is shown with the question.";
const REMOVED =
  "This question’s delivery was removed from the Outbox, so it wasn’t sent again, and nothing was sent as a new message.";
const ENDED =
  "This question’s delivery was removed, or confirmed by the relay, in another window, so it wasn’t sent again, and nothing was sent as a new message.";
const NOT_PRIVATE =
  "This Solo chat is no longer private to you and the agent, so the question wasn’t sent.";
const LOOKUP_MS = 20_000;

/** What the relay says of one kept event. `match`: it has exactly that event.
 * `none`: it answered, and has none. `unsure`: anything else, an unavailable
 * relay, an aborted or failed read, an answer that isn't that event: nothing is
 * decided on it. */
export type RelayLookup =
  | { status: "match" }
  | { status: "none" }
  | { status: "unsure"; reason: string };

/** Asks the relay itself, with strong consistency, for the kept event by its
 * id, author and kind: the host's own check for an old event. Only a host that
 * says it honors strong consistency (`strongLookup`) can say the relay has
 * none; any other is `unsure`. Sends and changes nothing. */
export async function lookupKeptEvent(
  session: Pick<RelaySession, "viewer" | "snapshotRead" | "strongLookup">,
  event: PreparedEvent,
  signal?: AbortSignal,
): Promise<RelayLookup> {
  const read = session.snapshotRead;
  if (!session.strongLookup || !read)
    return {
      status: "unsure",
      reason: "This connection can’t ask the relay directly.",
    };
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const timer = setTimeout(stop, LOOKUP_MS);
  try {
    const events = await read(
      [
        {
          kinds: [event.kind],
          ids: [event.id],
          authors: [event.pubkey],
          limit: 1,
          consistency: "strong",
        },
      ],
      { signal: controller.signal, priority: "foreground" },
    );
    if (controller.signal.aborted)
      return { status: "unsure", reason: "The check was cancelled." };
    if (!events.length) return { status: "none" };
    const [found] = events;
    return events.length === 1 &&
      found?.id === event.id &&
      found.kind === event.kind &&
      found.pubkey === event.pubkey &&
      found.pubkey === session.viewer &&
      getEventHash(found) === event.id
      ? { status: "match" }
      : { status: "unsure", reason: "The relay’s answer wasn’t that event." };
  } catch (error) {
    return {
      status: "unsure",
      reason: error instanceof Error ? error.message : "The check failed.",
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** Takes the question out of the list, durably, as a delivery that is over
 * leaves it, and ends Buzz's record of the send when nothing can retry it. */
async function settleDelivered(
  session: Pick<RelaySession, "scope" | "outbox">,
  draftKey: string,
  itemId: string,
  eventId: string,
) {
  const saved = keepQuestions(
    session.scope,
    draftKey,
    (kept) => kept.filter((entry) => entry.id !== itemId),
    { durable: true },
  );
  if (!saved) throw new Error(TAKEN_BACK);
  await retireSoloAskDeliveries(session, [eventId]).catch(() => {});
}

/** The questions Buzz showed as stranded and old, checked with the relay
 * when the question is shown, or when the person asks again.
 * - The relay has that exact event: the question was delivered. It leaves the
 *   list, with nothing published, and `settled` is returned.
 * - The relay answered and has none: `none`, and the person may send it as a
 *   new message.
 * - Anything else (offline, aborted, failed, an answer that isn't that event):
 *   `unsure`, and the question stays as it was.
 * It sends and changes nothing else. */
export async function checkOldStrandedAsk(
  session: RelaySession,
  draftKey: string,
  itemId: string,
  signal?: AbortSignal,
): Promise<"settled" | "none" | "unsure" | "gone"> {
  const first = keptAt(session.scope, draftKey).find((i) => i.id === itemId);
  if (!first) return "gone";
  const event = oldStrandedQuestion(session, first);
  if (!event) return "unsure";
  const found = await lookupKeptEvent(session, event, signal);
  if (found.status !== "match") return found.status;
  return withKeptLock(session.scope, draftKey, async () => {
    await settleTransfers(session, draftKey);
    const item = keptAt(session.scope, draftKey).find((i) => i.id === itemId);
    if (!item) return "gone" as const;
    // Read again under the lock: only the same unplaced release is settled.
    if (item.held?.transfer?.eventId !== event.id || item.held.transfer.saved)
      return "unsure" as const;
    if (await outboxEntry(session, event.id)) return "unsure" as const;
    await settleDelivered(session, draftKey, itemId, event.id);
    return "settled" as const;
  });
}

/** Saves, and reads back, the mark that ends a question's first delivery for
 * good: `replaced` records the event it replaced; the `transfer` and its kept
 * event are gone; and the handle is a new id nothing indexes and no plugin
 * holds, so the old one (and the index entry for it) can release nothing. */
function markReplaced(
  scope: string,
  draftKey: string,
  itemId: string,
  from: string,
) {
  const handle = crypto.randomUUID();
  const replaced = { from, at: Date.now() };
  const saved = keepQuestions(
    scope,
    draftKey,
    (kept) =>
      kept.map((entry) =>
        entry.id === itemId && entry.held?.transfer?.eventId === from
          ? {
              ...entry,
              held: { ...entry.held, handle, transfer: undefined, replaced },
            }
          : entry,
      ),
    { durable: true },
  );
  const stored = parseKept(viewRevision(scope, keptViewKey(draftKey))).find(
    (entry) => entry.id === itemId,
  )?.held;
  return (
    saved &&
    stored?.handle === handle &&
    stored.replaced?.from === from &&
    !stored.transfer
  );
}

/** Where a question that was sent as a new message is asked from, and the
 * gates as they are now. */
export type NewAskSource = {
  /** The channel or thread the question was asked from. */
  channelId: string;
  channelName: string;
  /** The send gates as they are when this is called, read afresh each time. */
  gates: () => readonly Contribution<SendGate>[] | undefined;
  pluginName?: ((id: string) => string | undefined) | undefined;
  /** Whether the person's follow-up setting is Queue, read once, right when the
   * new message is sent: with it on, the new message waits in the chat's
   * follow-up queue behind an agent still working there and follow-ups queued
   * earlier, as an ordinary ask does. */
  queued?: (() => boolean) | undefined;
};

/** Watches this window's Outbox for the entry of one kept event while the
 * relay is asked about it: whether an entry showed, whether the relay confirmed
 * it, and whether the person Removed it. What is gone by the time the relay
 * answers can't be read from the Outbox afterwards. */
function watchOriginal(session: Pick<RelaySession, "outbox">, eventId: string) {
  const seen = { entry: false, confirmed: false, dismissed: false };
  const outbox = session.outbox;
  const note = (item: OutgoingEvent) => {
    if (item.event.id !== eventId) return;
    seen.entry = true;
    if (confirmed(item)) seen.confirmed = true;
  };
  const look = () => {
    for (const item of outbox?.snapshot() ?? []) note(item);
  };
  const offs = [
    outbox?.subscribe(look),
    outbox?.observeDismiss?.((item) => {
      if (item.event.id !== eventId) return;
      note(item);
      seen.dismissed = true;
    }),
  ];
  look();
  return {
    seen,
    stop: () => {
      for (const off of offs) off?.();
    },
  };
}

/** What `sendStrandedAsNew` did. `settled`: the relay had the original
 * already, so nothing was sent and the question left the list. `held`: a send
 * gate took it, under a new handle. `sent`: it went out as a new message, and
 * `delivery` follows it. */
export type NewAskResult =
  | { status: "settled" }
  | { status: "held" }
  | {
      /** `sent` went out at once; `queued` waits in the chat's follow-up
       * queue and is sent when the queue publishes it. */
      status: "sent" | "queued";
      channelId: string;
      delivery: () => Promise<QuestionOutcome>;
    };

const QUEUED_ELSEWHERE =
  "This question is already waiting in a follow-up queue in a window that is still open, so it wasn’t sent again. Remove it from that queue to send it another way.";

/** Takes, without waiting, the lock that says a replacement for one kept
 * question waits in a follow-up queue, which lives in one window's memory. The
 * platform frees it when that window goes, so a window that is gone leaves
 * nothing queued. Undefined while another holds it; otherwise the function that
 * lets it go. */
function holdQueued(
  scope: string,
  itemId: string,
): Promise<(() => void) | undefined> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.reject(new Error(NO_LOCKS));
  return new Promise((resolve, reject) => {
    locks
      .request(
        `buzz-solo-ask-queued:${scope}:${itemId}`,
        { ifAvailable: true },
        (lock) => {
          if (!lock) {
            resolve(undefined);
            return undefined;
          }
          return new Promise<void>((release) => resolve(() => release()));
        },
      )
      .catch(reject);
  });
}

/** The person's Send as a new message, for a question whose release Buzz can
 * verify (see `strandedRelease`), whose event is too old to retry, and which
 * the relay was just asked about. Also for a question already replaced (a
 * refusal left it kept): there is no original to look for.
 *
 * Before the lock: the legacy gate check, and the question's chat read fresh
 * from the relay, which must still be the chat the question names, private to
 * the person and the agent; a refusal changes nothing. Then, under the draft's
 * lock: settle what a release left; with an original, any Outbox entry for it
 * owns the send, so nothing is sent; the relay is asked again, and a match
 * settles the question with nothing published, anything but a plain `none`
 * leaves it as it was; with none, the replacement is written and read back
 * (see `markReplaced`) before anything else, so the original can never be sent
 * from this question again, and the new message goes through the same gates and
 * guard as any ask. A refusal there leaves the question kept, with its draft,
 * `aimedAt` and picks as they were. When no gate takes it, the new event is
 * recorded on the kept question (`held.transfer`, read back) before the Outbox
 * can save it, and the question leaves the list only once the Outbox has saved
 * its entry. So a later press under the lock, in this window or another, finds
 * that one delivery and sends nothing, and a window that dies midway leaves it
 * for Retry this delivery. At most one new message is made. */
export async function sendStrandedAsNew(
  session: RelaySession,
  draftKey: string,
  itemId: string,
  source: NewAskSource,
  signal?: AbortSignal,
): Promise<NewAskResult> {
  const find = () =>
    keptAt(session.scope, draftKey).find((i) => i.id === itemId);
  const first = find();
  if (!first?.held) throw new Error(GONE);
  const early = legacySoloGate(source.gates(), source.pluginName);
  if (early) throw new Error(early);
  const named = first.held;
  const chat = await session.channelWrites.refreshMembership(named.chat);
  const blocked = chat
    ? soloAskBlocked(session, chat, named.agent)
    : "This Solo chat is no longer available, so the question wasn’t sent.";
  if (blocked) throw new Error(blocked);
  const destination = await refreshedSoloAskChat(
    session,
    named.agent,
    source.channelId,
    signal,
  );
  if (!destination || destination.id !== named.chat)
    throw new Error(NOT_PRIVATE);
  return withKeptLock(session.scope, draftKey, async () => {
    await settleTransfers(session, draftKey);
    // A replacement already waiting in a queue, in this window or another that
    // is still open, is the one new message this question gets.
    const unqueue = await holdQueued(session.scope, itemId);
    if (!unqueue) throw new Error(QUEUED_ELSEWHERE);
    const lease = { handedOn: false };
    try {
      return await replace(unqueue, lease);
    } finally {
      if (!lease.handedOn) unqueue();
    }
  });
  async function replace(
    unqueue: () => void,
    lease: { handedOn: boolean },
  ): Promise<NewAskResult> {
    const item = find();
    const held = item?.held;
    if (!item || !held) throw new Error(GONE);
    if (held.transfer) {
      const eventId = held.transfer.eventId;
      if (!eventId) throw new Error(NOT_VERIFIED);
      // Watched from before the first look, so an entry that appears while
      // the relay is asked, and is confirmed or Removed, is not lost.
      const watch = watchOriginal(session, eventId);
      try {
        // An entry owns the send, whoever made it.
        if (await outboxEntry(session, eventId)) throw new Error(ON_ITS_WAY);
        const event = strandedRelease(session, item);
        if (!event) throw new Error(NOT_VERIFIED);
        if (!oldKeptEvent(event)) throw new Error(NOT_OLD);
        const found = await lookupKeptEvent(session, event, signal);
        if (found.status === "match" || watch.seen.confirmed) {
          await settleDelivered(session, draftKey, itemId, event.id);
          return { status: "settled" } as const;
        }
        // The person Removed the original's entry while the relay was asked:
        // that is their word on it, and it is not sent again, nor as new.
        if (watch.seen.dismissed) {
          await settleDelivered(session, draftKey, itemId, event.id);
          throw new Error(REMOVED);
        }
        if (found.status !== "none") throw new Error(CHECK_AGAIN);
        // Looked at again: an entry, or a late release, may have come while
        // the relay was asked. One the relay confirmed meanwhile, here or in
        // another window's saved journal, delivered the question.
        const late = await outboxEntry(session, event.id);
        if (watch.seen.confirmed || (late && confirmed(late.entry))) {
          await settleDelivered(session, draftKey, itemId, event.id);
          return { status: "settled" } as const;
        }
        if (watch.seen.entry || late) throw new Error(ON_ITS_WAY);
        const again = find();
        if (again?.held?.transfer?.eventId !== event.id)
          throw new Error(ON_ITS_WAY);
        // Another window may have seen the original's entry Removed or
        // confirmed, which this window's Outbox never showed. Its record
        // says so, and outlives the entry's row: nothing is sent as new.
        if (soloAskDeliveryEnded(session.scope, event.id)) {
          await settleDelivered(session, draftKey, itemId, event.id);
          throw new Error(ENDED);
        }
        if (!markReplaced(session.scope, draftKey, itemId, event.id))
          throw new Error(TAKEN_BACK);
        // Nothing can retry the original now.
        await retireSoloAskDeliveries(session, [event.id]).catch(() => {});
      } finally {
        watch.stop();
      }
    } else if (!held.replaced) {
      // Waiting for its plugin: not Buzz's to send.
      throw new Error(NOT_VERIFIED);
    }
    // The chat can change while the relay was asked or the lock was waited
    // for. Read it again from the relay, with the checks made before the lock;
    // a chat that is no longer the question's refuses it, kept. Nothing after
    // this waits, so the chat asked for is the chat just read.
    const chatNow = await session.channelWrites.refreshMembership(named.chat);
    const blockedNow = chatNow
      ? soloAskBlocked(session, chatNow, named.agent)
      : "This Solo chat is no longer available, so the question wasn’t sent.";
    if (blockedNow) throw new Error(blockedNow);
    const destinationNow = await refreshedSoloAskChat(
      session,
      named.agent,
      source.channelId,
      signal,
    );
    if (!destinationNow || destinationNow.id !== named.chat)
      throw new Error(NOT_PRIVATE);
    const current = find();
    if (!current?.held) throw new Error(GONE);
    const { handle: _dead, ...fields } = current.held;
    const kept = current;
    let takenByGate = false;
    // The replacement event, once it is recorded on the kept question and so
    // owned by the Outbox's entry for it that is about to be saved.
    let replacement: PreparedEvent | undefined;
    let replacementAt = Date.now();
    const custody: QuestionCustody = {
      keep() {
        if (!find()) throw new QuestionTakenBack();
        // A gate that passed it no longer holds it: its handle ends, for good,
        // before the question waits anywhere.
        if (takenByGate && !custody.revoke()) throw new Error(TAKEN_BACK);
      },
      hold(next) {
        if (!find()) throw new QuestionTakenBack();
        const taken: HeldQuestion = {
          ...next,
          handle: mintHandle(session.scope, draftKey, itemId),
          at: Date.now(),
        };
        const saved = keepQuestions(
          session.scope,
          draftKey,
          (list) =>
            list.map((entry) =>
              entry.id === itemId ? { ...entry, held: taken } : entry,
            ),
          { durable: true },
        );
        const stored = parseKept(
          viewRevision(session.scope, keptViewKey(draftKey)),
        ).find((entry) => entry.id === itemId);
        if (!saved || stored?.held?.handle !== taken.handle)
          throw new Error(TAKEN_BACK);
        takenByGate = true;
        return taken;
      },
      revoke() {
        // The gate didn't take it: Buzz's own again, replaced as before, with
        // a handle nothing holds.
        const dead: HeldQuestion = {
          ...fields,
          handle: crypto.randomUUID(),
          replaced: kept.held?.replaced ?? { from: "unknown", at: Date.now() },
        };
        const saved = keepQuestions(
          session.scope,
          draftKey,
          (list) =>
            list.map((entry) =>
              entry.id === itemId ? { ...entry, held: dead } : entry,
            ),
          { durable: true },
        );
        const stored = parseKept(
          viewRevision(session.scope, keptViewKey(draftKey)),
        ).find((entry) => entry.id === itemId);
        if (!saved || stored?.held?.handle !== dead.handle) return false;
        takenByGate = false;
        return true;
      },
      claim() {
        if (!find()) return false;
        // A gate that passed it no longer holds it: its handle ends, for good,
        // and the question stays kept, as the replacement, until the Outbox
        // has saved the event made for it (see `prepared`).
        if (takenByGate && !custody.revoke()) throw new Error(TAKEN_BACK);
        return true;
      },
      prepared: (event) => record(event),
    };
    /** Saves the event just made as the question's one transfer, read back,
     * before the Outbox can save or send it. */
    function record(event: PreparedEvent) {
      const now = find()?.held;
      if (!now) throw new QuestionTakenBack();
      // Read under the lock, or while the queue holds the question: an event
      // already recorded for it is the one delivery it gets. Never a second.
      if (now.transfer) throw new Error(ON_ITS_WAY);
      const at = Date.now();
      if (
        !markTransfer(session.scope, draftKey, itemId, {
          at,
          eventId: event.id,
          event,
        })
      )
        throw new Error(TAKEN_BACK);
      replacement = event;
      replacementAt = at;
    }
    /** Once the Outbox has saved the entry for the replacement: marks it
     * saved, and takes the question out of the list. Nothing before this
     * deletes the kept copy. */
    async function finish(eventId: string) {
      await savedInOutbox(session, eventId);
      markTransfer(session.scope, draftKey, itemId, {
        at: replacementAt,
        eventId,
        saved: true,
      });
      const gone = keepQuestions(
        session.scope,
        draftKey,
        (list) => list.filter((entry) => entry.id !== itemId),
        { durable: true },
      );
      // Not removed: it stays marked as saved, so nothing can send it again,
      // and it leaves once its delivery is confirmed or gone.
      if (!gone) settleWhenConfirmed(session, draftKey, eventId);
    }
    /** The follow-up queue, as the composer uses it for an ordinary Solo ask,
     * with the question kept: it is out of the list only once the queue has
     * published it and the Outbox has saved its entry. The queue is only in
     * memory, so a window that closes first leaves the question kept, sent
     * nowhere, to send again. */
    const queue: AskQueue = (message, onSend, onRemove) => {
      const send = followUpMessage(session, message, undefined, (event) =>
        record({
          id: event.id,
          pubkey: event.pubkey,
          created_at: event.created_at,
          kind: event.kind,
          content: event.content,
          tags: event.tags.map((tag) => [...tag]),
        }),
      );
      const done = () => unqueue();
      // Each release attempt holds the draft's kept-question lock from its
      // last check until it ends, as an ordinary queued ask's does, so its
      // publish and another window's Put back or Discard never both take the
      // question: the question has no transfer recorded while it waits, so
      // nothing else would stop them.
      let unlockKept: (() => void) | undefined;
      return followUpQueue(session).submit(
        {
          ...message,
          memoryOnly: true,
          beforeRelease: async () => {
            await send.beforeRelease();
            unlockKept?.();
            unlockKept = undefined;
            unlockKept = await holdKept(session.scope, draftKey);
          },
          afterRelease: () => {
            unlockKept?.();
            unlockKept = undefined;
          },
          ready: send.ready,
          // Published only while the question is still kept: put back in a
          // draft, or discarded, from another window, it is not sent.
          publish: (recovery) => {
            if (!find()?.held) {
              done();
              throw new SendCancelled(
                "This question was put back in a draft or discarded, so it wasn’t sent.",
              );
            }
            return send.publish(recovery);
          },
          onSend: (id) => {
            onSend(id);
            // Out of the list only once the Outbox has saved the entry. If
            // that can't be confirmed it stays kept, recorded, for Retry this
            // delivery, which queues that same event.
            void withKeptLock(session.scope, draftKey, () => finish(id))
              .catch(() => {})
              .finally(done);
          },
          // Taken out of the queue unsent: the question stays kept, as it
          // was, to send again, put back or discard.
          onRemove: (why) => {
            done();
            onRemove(why);
          },
        },
        true,
      );
    };
    // The gates as they are now, read once, after the last await.
    const sendGates = source.gates();
    const unable = legacySoloGate(sendGates, source.pluginName);
    if (unable) throw new Error(unable);
    // The person's setting, read now, after the last await.
    const useQueue = source.queued?.() === true;
    const agent = kept.held?.agent ?? named.agent;
    let asked: ReturnType<typeof askInSolo>;
    try {
      asked = askInSolo(
        session,
        {
          agent: { pubkey: agent, name: kept.agent },
          question: kept.draft.text ?? "",
          message: fields.text,
          channelId: source.channelId,
          channelName: source.channelName,
          ...(fields.tokens?.length ? { tokens: fields.tokens } : {}),
          ...(fields.picks[agent] ? { pick: fields.picks[agent] } : {}),
        },
        soloGates(sendGates, session, source.pluginName),
        useQueue ? queue : undefined,
        custody,
        destinationNow,
        // Never a new chat: this question belongs to the one it names.
        true,
      );
    } catch (error) {
      // Nothing was sent. A gate that refused it no longer holds it: its
      // handle ends, and the question is Buzz's again, replaced as before.
      if (takenByGate && find()) custody.revoke();
      // An event recorded for it that the ask couldn't hand over stays on the
      // kept question: Retry this delivery sends that same event, never
      // another.
      if (error instanceof QuestionTakenBack) throw new Error(GONE);
      throw error;
    }
    if (takenByGate) return { status: "held" } as const;
    // Waiting in the chat's follow-up queue behind earlier work: still kept,
    // and the queue holds the window's claim on it until it is published.
    if (asked.queued) {
      lease.handedOn = true;
      return {
        status: "queued",
        channelId: asked.channelId,
        delivery: asked.delivery,
      } as const;
    }
    // No gate took it: it went out. It leaves the list only once the Outbox
    // has saved its entry, so a window that closes before then, or another
    // that asks, finds that one delivery recorded on the question.
    if (!replacement) throw new Error(UNCONFIRMED);
    await finish(replacement.id);
    return {
      status: "sent",
      channelId: asked.channelId,
      delivery: asked.delivery,
    } as const;
  }
}

const byKey = (a: { key: string }, b: { key: string }) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** Legacy gate policy: owner decision pending (PR #3419).
 * A send gate that hasn't declared `soloAsks` is never shown a Solo question:
 * it could only be given it as a message, which a plugin can publish
 * without Buzz checking the chat again, and which an older Buzz can publish
 * with no check at all. So the question isn't asked, and the draft stays; this
 * says which plugin stopped it, or nothing when every gate can take it.
 * It reads the `gates` snapshot it is given, not the live list, so the caller
 * can decide and hand the question over from one and the same snapshot. */
export function legacySoloGate(
  gates: readonly Contribution<SendGate>[] | undefined,
  pluginName?: (id: string) => string | undefined,
) {
  const old = [...(gates ?? [])].sort(byKey).find((gate) => !gate.soloAsks);
  return old
    ? `${pluginName?.(old.pluginId) ?? old.pluginId} can’t take Solo questions yet, so this wasn’t sent.`
    : undefined;
}

/** The gates that take Solo questions, in the order gates are asked, each with
 * the plugin it belongs to, from the same `gates` snapshot `legacySoloGate`
 * was given. */
export function soloGates(
  gates: readonly Contribution<SendGate>[] | undefined,
  session: RelaySession,
  pluginName?: (id: string) => string | undefined,
): AskGate {
  return [...(gates ?? [])].sort(byKey).flatMap((gate) => {
    const soloAsks = gate.soloAsks;
    return soloAsks
      ? [
          {
            plugin: gate.pluginId,
            name: pluginName?.(gate.pluginId) ?? gate.pluginId,
            hold: (handoff) => soloAsks.hold(handoff, session),
          },
        ]
      : [];
  });
}
