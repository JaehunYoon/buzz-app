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
import { signMessageTokens } from "./message-tokens";
import { soloAskDelivery } from "./solo-ask-delivery";
import { retireSoloAskDeliveries } from "./solo-ask-provenance";
import {
  type AskGate,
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
 *   retired: it leaves the list, and is never sent again.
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
        ? transfer?.saved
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
  const chat = await session.channelWrites.refreshMembership(first.held.chat, {
    metadata: true,
  });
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
 * - A journal that can't be read says nothing: nothing is offered.
 * It changes nothing else and sends nothing. */
export async function reconcileStranded(
  session: Pick<RelaySession, "scope" | "outbox" | "viewer">,
  draftKey: string,
): Promise<ReadonlySet<string>> {
  const stranded = new Set<string>();
  try {
    await settleTransfers(session, draftKey);
  } catch {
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
  const chat = await session.channelWrites.refreshMembership(first.held.chat, {
    metadata: true,
  });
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
    return deliver(session, draftKey, item, held, event);
  });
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
