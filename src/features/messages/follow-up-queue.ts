import type { RelaySession } from "../relay/session";
import type { OutboxRecovery, OutgoingEvent } from "../relay/outbox";
import { followUpMessage } from "./follow-up-message";
import { followUpRelease } from "./follow-up-release";
import {
  followUpStorage,
  followUpRecovery,
  followUpTargets,
  type FollowUpMessage,
  type FollowUpHandoff,
  type FollowUpPauseState,
  pauseUnsaved,
} from "./follow-up-storage";

type Activity = ReturnType<RelaySession["agentActivity"]["snapshot"]>;
type Wait = { agent: string; message?: string; turn?: string; resumed?: true };
type Entry = {
  id: string;
  createdAt?: number;
  channelId: string;
  text: string;
  recipients: readonly string[];
  publish(recovery?: OutboxRecovery): string;
  message?: FollowUpMessage;
  restored?: boolean;
  recovered?: true;
  /** Resume queue released this saved row to follow earlier work. */
  resumed?: true;
  admitted?: boolean;
  resumedBy?: Set<string>;
  deliveryId?: string | undefined;
  dismissedDelivery?: string | undefined;
  resumeCancelled?: boolean;
  predecessorRemoved?: boolean;
  sending?: boolean;
  /** A Remove found the message already handed off, so it stays. */
  removeDeclined?: true;
  ready?(): boolean;
  beforeRelease?(): Promise<void>;
  beforePublish?(): void;
  onSend?(id: string): void;
  error?: string;
};
const queues = new WeakMap<RelaySession, ReturnType<typeof createQueue>>();
/** An owner's Stop paused this chat's queue. */
export type FollowUpPause = Readonly<{
  /** Saving the pause failed; only this window keeps it. */
  saveError?: string;
  /** A message passed its final check before Stop and was sent. */
  sentBeforeStop?: true;
}>;
/** What this window still has to say about a chat's queue after a pause. */
export type FollowUpNotice = Readonly<{
  /** A message went out after Stop, and no queued rows are left to pause. */
  sentBeforeStop?: true;
  /** This window resumed the queue but couldn't save that. */
  resumeUnsaved?: true;
  /**
   * Each Remove whose row left the queue some other way, with the text of its
   * message: `sent` when it came after the message was handed off, and `gone`
   * when the row had already left in another window, which may have sent or
   * removed it.
   */
  removals?: readonly FollowUpRemoval[];
}>;
export type FollowUpRemoval = Readonly<{
  id: string;
  text: string;
  outcome: "sent" | "gone";
}>;
const DM_QUEUE_LIMIT = 20;

/**
 * What a queued row shows, and how its Remove answer names it: the text,
 * else what it forwards or the files it carries, so two attachment-only rows
 * can be told apart.
 */
export function followUpSubject(entry: {
  text: string;
  message?: Pick<FollowUpMessage, "forward" | "attachments">;
}) {
  if (entry.text) return entry.text;
  if (entry.message?.forward) return "Forwarded message";
  const names = (entry.message?.attachments ?? [])
    .map((attachment) => attachment.name)
    .filter(Boolean);
  return names.length ? names.join(", ") : "Attachment";
}

/** Pending Solo sends survive navigation and, with a message payload, restart. */
export function followUpQueue(session: RelaySession) {
  let queue = queues.get(session);
  if (!queue) {
    queue = createQueue(session);
    queues.set(session, queue);
  }
  return queue;
}

// After a restart, a former window's exit proves nothing about delivery.
const UNRESOLVED_HANDOFF =
  "An earlier queued message may not have finished sending. Check the conversation, then Send when ready.";
// A failed read of a saved hold blocks the send, but says nothing about earlier messages.
const UNREADABLE_HOLD =
  "Buzz could not read this queued message's saved state. Check the conversation before choosing Send now.";

type HandoffMark = { id: string; message: string | undefined };

function createQueue(session: RelaySession) {
  let entries: readonly Entry[] = [];
  const storage =
    session.scope && session.viewer
      ? followUpStorage(session.scope)
      : undefined;
  let storageError: string | undefined;
  let sequence = Date.now();
  const waits = new Map<string, Wait[]>();
  const edits = new Set<string>();
  // Rows a send gate took from an edit. The gate delivers them; until their
  // saved copy is gone, this window never sends or shows them again.
  const gateOwned = new Set<string>();
  /**
   * Rows this window marked as handed off for an edit that no gate took, so
   * the mark is not a send. Kept past the edit, until a write under the row
   * lock clears it: a cancel or failed save while storage is failing leaves
   * the original queued here, and other windows still won't send it.
   */
  const ownMarks = new Set<string>();
  /** Clears this window's leftover edit mark; call under the row's lock.
   * It is forgotten only once storage is read and shows no mark: a failed
   * read or write, or a record that can't be decoded, keeps it for the next
   * try. */
  function clearOwnMark(id: string) {
    if (!storage || !ownMarks.has(id) || gateOwned.has(id)) return;
    const seen = storage.state(id);
    if (seen === "unreadable") return;
    if (seen === "sending") storage.sending(id, false);
    ownMarks.delete(id);
  }
  /** The saved row is marked handed off by something other than this
   * window's own edit. */
  function savedSending(id: string) {
    return !!storage && !ownMarks.has(id) && storage.isSending(id);
  }
  // Persist completion of our handoffs so other windows can recognize it.
  const handoffs = new Map<string, FollowUpHandoff>();
  const settlingHandoffs = new Set<string>();
  const refreshingSending = new Set<string>();
  // Stop pauses a chat at once, in memory; the saved pause record carries it
  // to other windows and restarts. `saved` is whether storage matched at
  // last write. Every change to the record is saved under the chat lock and
  // takes its next `seq`, so the lock orders Stop, Resume, Send now, enqueue
  // and the queue emptying.
  const pauses = new Map<string, FollowUpPause & { saved?: boolean }>();
  let pauseView: ReadonlyMap<string, FollowUpPause> = new Map();
  // A Resume this window hasn't saved yet, or couldn't save. It overrides
  // only the saved Stop it saw: a newer Stop, or the queue emptying, ends it.
  const resumes = new Map<
    string,
    { lastStopSeq: number; generation: number; failed?: true }
  >();
  const overrides = (
    resume: { lastStopSeq: number; generation: number },
    state: FollowUpPauseState,
  ) =>
    resume.lastStopSeq === state.lastStopSeq &&
    resume.generation === state.generation;
  // Send now: the saved `seq` and `generation` it was clicked under. A Stop
  // saved after that cancels it.
  const approvals = new Map<string, { seq: number; generation: number }>();
  const clearing = new Set<string>();
  // Rows whose durable save waits for the chat lock. They show at once but
  // cannot release until the save lands.
  const admitting = new Set<string>();
  // Chats whose pause ended with no rows left after a message went out
  // past Stop: the note outlives the pause until the next message or Stop.
  const stopNotices = new Set<string>();
  // Each row's own Remove outcome, oldest first, named by its message, so
  // Removes that finish together each show their own answer. Outcomes
  // outlive their rows until the chat's next Remove click or next message.
  const removeOutcomes = new Map<
    string,
    FollowUpRemoval & { channelId: string }
  >();
  const reportRemoval = (entry: Entry, outcome: "sent" | "gone") => {
    removeOutcomes.delete(entry.id);
    removeOutcomes.set(entry.id, {
      id: entry.id,
      channelId: entry.channelId,
      text: followUpSubject(entry),
      outcome,
    });
  };
  const retireRemovals = (channelId: string) => {
    let retired = false;
    for (const [id, removal] of removeOutcomes)
      if (removal.channelId === channelId) {
        removeOutcomes.delete(id);
        retired = true;
      }
    return retired;
  };
  let noticeKey = "";
  let noticeView: ReadonlyMap<string, FollowUpNotice> = new Map();
  function notices() {
    const failed = [...resumes]
      .filter(([, resume]) => resume.failed)
      .map(([channelId]) => channelId);
    const key = JSON.stringify([
      [...stopNotices].sort(),
      failed.sort(),
      [...removeOutcomes],
    ]);
    if (key === noticeKey) return noticeView;
    noticeKey = key;
    const view = new Map<string, FollowUpNotice>();
    for (const channelId of stopNotices)
      view.set(channelId, { sentBeforeStop: true });
    for (const channelId of failed)
      view.set(channelId, { ...view.get(channelId), resumeUnsaved: true });
    for (const { channelId, ...removal } of removeOutcomes.values())
      view.set(channelId, {
        ...view.get(channelId),
        removals: [...(view.get(channelId)?.removals ?? []), removal],
      });
    noticeView = view;
    return noticeView;
  }
  const pausesChanged = () => {
    pauseView = new Map(
      [...pauses].map(([channelId, { saved: _, ...pause }]) => [
        channelId,
        pause,
      ]),
    );
  };
  /**
   * Whether the saved record pauses this chat for this window. A Resume of
   * this window's that the record no longer matches is dropped here.
   */
  function savedPaused(channelId: string) {
    if (!storage) return false;
    const state = storage.pauseState(channelId);
    const resume = resumes.get(channelId);
    if (resume && (!state.paused || !overrides(resume, state)))
      resumes.delete(channelId);
    return state.paused && !resumes.has(channelId);
  }
  /**
   * An earlier hand-off with no completion evidence, left by a window that is
   * gone, holds every row restored behind it: each waits for its own Send, so
   * one Send never re-arms automatic release for the rest.
   */
  async function unresolvedHandoff(channelId: string) {
    let unresolved = false;
    try {
      const handoff = storage?.handoff(channelId);
      unresolved =
        !!handoff &&
        !handoff.complete &&
        !handoffFinished(handoff) &&
        handoff.id !== handoffs.get(channelId)?.id;
      // A window still open may be finishing its turn: rows behind it follow
      // once it records completion, as they do without a restart.
      if (unresolved && storage && handoff)
        unresolved = !(await storage.isLive(handoff));
    } catch {
      unresolved = true;
    }
    return unresolved;
  }
  /**
   * A Resume, in this window or another, releases the rows restored with the
   * pause. Rows paused for an uncertain predecessor still need their own Send.
   */
  function releaseRestored(
    channelId: string,
    unresolved: boolean,
    check?: (entry: Pick<Entry, "channelId" | "recipients">) => void,
  ) {
    entries = entries.map((entry) => {
      if (
        entry.channelId === channelId &&
        entry.restored &&
        !entry.predecessorRemoved &&
        !entry.error
      ) {
        const hold =
          unresolved && entry.recovered ? "held" : holdRead(entry.id);
        if (hold) {
          try {
            if (followUpRelease.durableIntents) storage?.hold(entry.id);
          } catch {
            // The in-memory hold below still applies in this window.
          }
          showHold(entry, hold);
        } else {
          entry.restored = false;
          entry.resumed = true;
          if (check) entry.beforePublish ??= () => check(entry);
        }
      }
      return entry;
    });
  }
  /** Another window resumed a pause this window held for its restored rows. */
  async function peerResumed(channelId: string) {
    const unresolved = await unresolvedHandoff(channelId);
    // A Stop since then, here or elsewhere, holds the rows again.
    if (disposed || pauses.has(channelId) || isPaused(channelId)) return;
    releaseRestored(channelId, unresolved);
    emit();
    pump();
  }
  function restorePauses() {
    if (!storage) return;
    let changed = false;
    for (const channelId of new Set(entries.map((entry) => entry.channelId))) {
      let saved: boolean;
      try {
        saved = savedPaused(channelId);
      } catch {
        // An unreadable pause fails only this chat's releases.
        continue;
      }
      const current = pauses.get(channelId);
      if (saved && !current) {
        pauses.set(channelId, { saved: true });
        changed = true;
      } else if (!saved && current?.saved) {
        // Another window resumed this chat after our pause was saved. Its
        // Resume released the rows restored with the pause, here as there.
        pauses.delete(channelId);
        changed = true;
        void peerResumed(channelId);
      }
    }
    if (changed) pausesChanged();
  }
  function restore() {
    if (!storage) return;
    try {
      const saved = storage.load().filter((row) => !gateOwned.has(row.id));
      sequence = Math.max(sequence, ...saved.map((entry) => entry.createdAt));
      // A row still waiting for its save is neither removed nor restored.
      const pending = entries.filter(
        (entry) =>
          admitting.has(entry.id) && !saved.some((row) => row.id === entry.id),
      );
      const removed = entries.filter(
        (entry) =>
          !admitting.has(entry.id) && !saved.some((row) => row.id === entry.id),
      );
      const predecessors = new Map(
        saved.map((row) => [
          row.id,
          removed.filter(
            (entry) =>
              entry.channelId === row.channelId &&
              entry.createdAt !== undefined &&
              (row.createdAt > entry.createdAt ||
                (row.createdAt === entry.createdAt &&
                  row.id.localeCompare(entry.id) > 0)),
          ),
        ]),
      );
      entries = saved.map((saved) => {
        const existing = entries.find((entry) => entry.id === saved.id);
        if (existing) {
          // Keep the message object captured by the original publish guards.
          existing.text = saved.text;
          if (existing.message) existing.message.text = saved.text;
          return existing;
        }
        return {
          ...saved,
          recipients: followUpTargets(saved, session.viewer),
          message: saved,
          restored: true,
          recovered: true,
          ...followUpMessage(session, saved),
        };
      });
      if (pending.length)
        entries = [...entries, ...pending].sort(
          (a, b) =>
            (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id),
        );
      for (const entry of entries) {
        if (admitting.has(entry.id)) continue;
        const removed = predecessors.get(entry.id) ?? [];
        const predecessor = removed.length
          ? storage.handoff(entry.channelId)
          : null;
        if (
          removed.some(
            (entry) =>
              predecessor?.id !== entry.id ||
              !(predecessor.complete || handoffFinished(predecessor)),
          )
        ) {
          entry.restored = true;
          entry.resumeCancelled = true;
          entry.predecessorRemoved = true;
        }
        // A saved hold outlives this window: only the row's own Send clears it.
        const hold = holdRead(entry.id);
        if (hold) showHold(entry, hold);
        if (!entry.error)
          entry.sending =
            !entry.dismissedDelivery &&
            (!!entry.deliveryId ||
              (saved.find((row) => row.id === entry.id)?.sending === true &&
                !ownMarks.has(entry.id)));
      }
      // A Remove another window saved and never finished, because it closed
      // first, still ends its row. This window finishes it.
      const stranded = entries
        .filter(
          (entry) =>
            entry.message &&
            !admitting.has(entry.id) &&
            !entry.removeDeclined &&
            storage.removalRequested(entry.id),
        )
        .map((entry) => entry.id);
      if (stranded.length)
        queueMicrotask(() => {
          for (const id of stranded)
            if (!removing.has(id) && entries.some((item) => item.id === id))
              void remove(id).then(() => {
                reconcileDelivery();
                pump();
              });
        });
      restorePauses();
      storageError = undefined;
      refreshSending();
    } catch (error) {
      storageError = error instanceof Error ? error.message : String(error);
    }
  }
  restore();
  // A resumed request supersedes its old observer turn, which may never emit
  // completion after the old process died. Only fresh local work settles it.
  const resumedRequests = new Set<string>();
  const resumedTurn = (turn: Activity["turns"][number]) =>
    !!turn.requests?.length &&
    turn.requests.every((request) =>
      resumedRequests.has(`${turn.agent}:${request.messageId}`),
    );
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  // Other windows' writes reach this queue while it shows rows or still has
  // work to watch, whether or not a composer is mounted.
  let observingStorage = false;
  // The window outlives the relay session: a disposed session's queue must
  // not keep hearing it, or keep that session reachable through it.
  let disposed = !!session.lifetimeSignal?.aborted;
  session.lifetimeSignal?.addEventListener(
    "abort",
    () => {
      disposed = true;
      observeStorage();
    },
    { once: true },
  );
  function observeStorage() {
    const wanted =
      !!storage &&
      !disposed &&
      typeof window !== "undefined" &&
      (listeners.size > 0 || !!stop);
    if (wanted === observingStorage) return;
    observingStorage = wanted;
    if (wanted) window.addEventListener("storage", onStorage);
    else window.removeEventListener("storage", onStorage);
  }
  const publishing = new Set<string>();
  // Owners of earlier hand-offs this window watches, and those that closed.
  const watchedOwners = new Set<string>();
  const exited = new Set<string>();
  // Rows the user removed, until the removal holds the row's lock. A release
  // already past its awaits honors this before it publishes.
  const removing = new Set<string>();
  // Rows checking their recipients before they take the chat lock.
  const releasing = new Set<string>();
  // Rows whose old delivery evidence is gone: they leave the locks and
  // check their recipients again before taking them back.
  const revalidating = new Set<string>();
  const requested = new Map<string, (() => void) | undefined>();
  // Chats whose saved hand-off belongs to another window still open: rows
  // wait for its completion or its exit rather than take an error.
  const liveWaits = new Map<string, { id: string; owner: string }>();
  const holds = new Map<string, number>();
  // Sends that had nothing to wait for; a hold keeps only what queued earlier.
  const passing = new Set<string>();
  const acknowledging = new Set<string>();
  let activating = false;
  const emit = () => {
    for (const listener of listeners) listener();
  };
  function finished(wait: Wait, activity: Activity) {
    if (wait.message) {
      const local = activity.local?.find(
        (row) => row.agent === wait.agent && row.messageId === wait.message,
      );
      if (local)
        return (
          local.state === "done" ||
          local.state === "error" ||
          local.state === "superseded" ||
          local.state === "stopped"
        );
      if (wait.resumed) return false;
      const turns = activity.turns.filter(
        (turn) =>
          turn.agent === wait.agent &&
          turn.requests?.some((request) => request.messageId === wait.message),
      );
      return turns.length > 0 && turns.every((turn) => turn.state === "ended");
    }
    return activity.turns.some(
      (turn) =>
        turn.agent === wait.agent &&
        turn.turnId === wait.turn &&
        (turn.state === "ended" || resumedTurn(turn)),
    );
  }
  function blockers(channelId: string, marker?: FollowUpHandoff | null) {
    const activity = session.agentActivity?.snapshot();
    let current = waits.get(channelId) ?? [];
    if (activity) {
      current = current.filter((wait) => !finished(wait, activity));
      const local = (activity.local ?? []).filter(
        (row) => row.channelId === channelId,
      );
      for (const row of local) {
        if (row.state === "working" || row.state === "waiting")
          current.push({ agent: row.agent, message: row.messageId });
      }
      for (const turn of activity.turns) {
        if (
          turn.channelId === channelId &&
          turn.state === "working" &&
          !resumedTurn(turn)
        )
          current.push({ agent: turn.agent, turn: turn.turnId });
      }
    }
    current = [
      ...new Map(current.map((wait) => [JSON.stringify(wait), wait])).values(),
    ];
    if (current.length) waits.set(channelId, current);
    else waits.delete(channelId);
    // A Send now went past these hand-offs; later rows still follow them
    // while their windows are open.
    const earlier = earlierHandoffs(channelId, marker).filter(
      (handoff) => handoff.owner && !exited.has(handoff.owner),
    );
    for (const handoff of earlier) if (handoff.owner) watchExit(handoff.owner);
    if (earlier.length) return true;
    if (waitingOnLiveHandoff(channelId, marker)) return true;
    return (
      current.length > 0 ||
      (session.typing?.snapshot() ?? []).some(
        (entry) =>
          entry.channelId === channelId &&
          !entry.threadRootId &&
          session.agentChoices
            ?.snapshot()
            .identities.some((agent) => agent.pubkey === entry.pubkey),
      ) ||
      (activity?.typing ?? []).some(
        (entry) => entry.channelId === channelId && !entry.threadRootId,
      ) ||
      (!!activity &&
        activity.status !== "listening" &&
        activity.status !== "unavailable")
    );
  }
  /**
   * A release saw another window still open holding the chat's saved
   * hand-off. Its completion, or its exit, lifts the wait; a closed window
   * with no completion evidence leaves delivery uncertain instead.
   */
  function waitingOnLiveHandoff(
    channelId: string,
    marker?: FollowUpHandoff | null,
  ) {
    const wait = liveWaits.get(channelId);
    if (!wait) return false;
    try {
      const handoff =
        marker === undefined ? storage?.handoff(channelId) : marker;
      if (
        handoff?.id === wait.id &&
        !handoff.complete &&
        !handoffFinished(handoff) &&
        !exited.has(wait.owner)
      ) {
        watchExit(wait.owner);
        return true;
      }
    } catch {
      // The release reports a record it cannot read.
    }
    liveWaits.delete(channelId);
    return false;
  }
  // Called only while owning the saved row (or for an in-memory-only row).
  async function clearDismissed(entry: Entry) {
    const dismissed = entry.dismissedDelivery;
    if (
      !dismissed ||
      !entries.includes(entry) ||
      entry.deliveryId !== dismissed
    )
      return false;
    if (storage && entry.message && storage.has(entry.id)) {
      const handoff = storage.handoff(entry.channelId);
      const receipt = await session.outbox?.recovery(
        followUpRecovery(entry.id).key,
      );
      if (
        (handoff?.id === entry.id &&
          handoff.message &&
          handoff.message !== dismissed) ||
        receipt
      ) {
        entry.dismissedDelivery = undefined;
        entry.deliveryId = receipt?.event.id ?? entry.deliveryId;
        entry.sending = true;
        entries = [...entries];
        emit();
        return false;
      }
      storage.sending(entry.id, false);
    }
    const remaining = (waits.get(entry.channelId) ?? []).filter(
      (wait) => wait.message !== dismissed,
    );
    if (remaining.length) waits.set(entry.channelId, remaining);
    else waits.delete(entry.channelId);
    entry.deliveryId = undefined;
    entry.dismissedDelivery = undefined;
    entry.sending = false;
    entries = [...entries];
    emit();
    return true;
  }
  function watch() {
    if (stop) return;
    activating = true;
    const unsubscribe = session.agentActivity.subscribe(pump);
    const deactivate = session.agentActivity.activate();
    const offTyping = session.typing?.subscribe(pump);
    const offChoices = session.agentChoices?.subscribe(pump);
    const offChannels = session.channels.subscribeList?.(() => {
      const roster = session.channels.list();
      // The store retains channels on ordinary loading/read failures. Confirmed
      // denial removes them even when list status is error; cached membership
      // alone does not establish revocation.
      for (const entry of entries)
        if (roster.channels.some((row) => row.id === entry.channelId))
          entry.admitted = true;
      const retired = new Set(
        [
          ...waits.keys(),
          ...handoffs.keys(),
          ...entries.map((entry) => entry.channelId),
        ].filter((id) => {
          const channel = roster.channels.find((row) => row.id === id);
          return (
            (!channel &&
              (roster.status === "ready" ||
                entries.some(
                  (entry) => entry.channelId === id && entry.admitted,
                ))) ||
            (channel?.readOnly && !channel.cached)
          );
        }),
      );
      if (!retired.size) return;
      for (const entry of entries.filter((entry) =>
        retired.has(entry.channelId),
      ))
        remove(entry.id);
      for (const id of retired) {
        waits.delete(id);
        handoffs.delete(id);
      }
      emit();
      pump();
    });
    const offDismiss = session.outbox?.observeDismiss((item) => {
      if (item.delivery !== "failed") return;
      for (const handoff of handoffs.values())
        if (handoff.message === item.event.id) handoff.complete = true;
      for (const entry of entries) {
        if (entry.deliveryId !== item.event.id) continue;
        entry.dismissedDelivery = item.event.id;
        const clear = () => clearDismissed(entry);
        if (storage && entry.message)
          void storage
            .lockChat(entry.channelId, () => storage.lock(entry.id, clear))
            .catch((error) => {
              // Keep dismissal evidence so Send can retry this save under its
              // lock. The delivery itself is already durably dismissed.
              entry.sending = false;
              entry.error =
                error instanceof Error ? error.message : String(error);
              entries = [...entries];
              emit();
            });
        else void clear();
      }
      entries = [...entries];
      emit();
      for (const [channelId, current] of waits) {
        const remaining = current.filter(
          (wait) => wait.message !== item.event.id,
        );
        if (remaining.length) waits.set(channelId, remaining);
        else waits.delete(channelId);
      }
      pump();
    });
    const offRemoval = session.channelLifecycle?.observeRemoval((channelId) => {
      for (const entry of entries.filter(
        (entry) => entry.channelId === channelId,
      ))
        remove(entry.id);
      waits.delete(channelId);
      handoffs.delete(channelId);
      emit();
      pump();
    });
    const offOutbox = session.outbox?.subscribe(() => {
      reconcileDelivery();
    });
    stop = () => {
      offOutbox?.();
      unsubscribe();
      offTyping?.();
      offChoices?.();
      offChannels?.();
      offDismiss?.();
      offRemoval?.();
      deactivate();
    };
    observeStorage();
    activating = false;
  }
  function waitForMessage(
    entry: Pick<Entry, "channelId" | "recipients">,
    id: string,
  ) {
    // Include the gap between publication and the first working signal.
    waits.set(entry.channelId, [
      ...(waits.get(entry.channelId) ?? []),
      ...entry.recipients.map((agent) => ({ agent, message: id })),
    ]);
    watch();
  }
  function sent(entry: Omit<Entry, "id">, recovery?: OutboxRecovery) {
    const id = entry.publish(recovery);
    waitForMessage(entry, id);
    return id;
  }
  // A sent follow-up keeps its recovery after its queue record is removed. With
  // the record gone, nothing here can resend it, so its send may be discarded.
  function orphaned(item: OutgoingEvent | undefined) {
    const recovery = item?.recovery;
    if (
      !storage ||
      !recovery ||
      recovery.key !== followUpRecovery(recovery.value).key
    )
      return false;
    try {
      return !storage.has(recovery.value);
    } catch {
      return false;
    }
  }
  // Recovery metadata bridges the durable queue to the durable Outbox. Keep it
  // until the queue record is removed, then release accepted delivery receipts.
  function reconcileDelivery() {
    if (!storage || !session.outbox) return;
    try {
      for (const item of session.outbox.snapshot()) {
        if (
          !item.recovery?.key.startsWith("follow-up:") ||
          item.acknowledged ||
          (item.delivery !== "accepted" && item.delivery !== "seen") ||
          storage.has(item.recovery.value) ||
          acknowledging.has(item.event.id)
        )
          continue;
        acknowledging.add(item.event.id);
        void session.outbox
          .acknowledge(item.event.id)
          .catch(() => {})
          .finally(() => {
            acknowledging.delete(item.event.id);
            pump();
          });
      }
    } catch (error) {
      storageError = error instanceof Error ? error.message : String(error);
      emit();
    }
  }
  /** A row with delivery evidence recovers it first, under the locks. */
  function deliveryEvidence(entry: Entry) {
    if (entry.deliveryId || entry.dismissedDelivery || entry.sending)
      return true;
    try {
      return !!entry.message && savedSending(entry.id);
    } catch {
      return true;
    }
  }
  async function release(
    entry: Entry,
    locked = false,
    validated = false,
  ): Promise<void> {
    // Whether this call still holds its row's marker while it waits for the
    // chat lock.
    let marked = false;
    if (!locked && !validated) {
      if (
        !entries.includes(entry) ||
        admitting.has(entry.id) ||
        releasing.has(entry.id) ||
        publishing.has(entry.id) ||
        removing.has(entry.id) ||
        edits.has(entry.id)
      )
        return;
      // Check recipients before taking the chat lock, so the lock covers
      // only the final checks and the Outbox handoff. A Stop saved while
      // this runs is read under the lock and holds the row.
      if (entry.beforeRelease && !deliveryEvidence(entry)) {
        releasing.add(entry.id);
        try {
          await entry.beforeRelease();
          marked = !!storage && !!entry.message;
        } catch (error) {
          entries = entries.map((item) =>
            item === entry
              ? {
                  ...item,
                  error: error instanceof Error ? error.message : String(error),
                }
              : item,
          );
          requested.delete(entry.id);
          approvals.delete(entry.id);
          emit();
          queueMicrotask(pump);
          return;
        } finally {
          // A checked row that waits for the chat lock keeps its marker, so
          // a notification meanwhile cannot start a second check that
          // replaces the row this release then rejects as stale.
          if (!marked) releasing.delete(entry.id);
        }
        validated = true;
      }
    }
    if (storage && entry.message && !locked) {
      try {
        await storage.lockChat(entry.channelId, () =>
          storage.lock(entry.id, () => release(entry, true, validated)),
        );
      } catch (error) {
        if (marked) releasing.delete(entry.id);
        revalidating.delete(entry.id);
        entries = entries.map((item) =>
          item === entry
            ? {
                ...item,
                error: error instanceof Error ? error.message : String(error),
              }
            : item,
        );
        emit();
        return;
      }
      // Recovery found no event to resume: check recipients again outside
      // the locks, then take them back for the final checks.
      if (marked) releasing.delete(entry.id);
      if (revalidating.delete(entry.id)) await release(entry);
      else if (marked) pump();
      return;
    }
    if (locked && storage && entry.message) {
      const saved = storage.load().find((row) => row.id === entry.id);
      if (saved) {
        entry.text = saved.text;
        entry.message.text = saved.text;
      }
      // A Stop saved after this Send now's click cancels it, even when a
      // Resume followed. The row goes back to its place in the queue.
      if (requested.has(entry.id) && !approved(entry)) {
        requested.delete(entry.id);
        approvals.delete(entry.id);
        emit();
      }
    }
    if (
      !entries.includes(entry) ||
      publishing.has(entry.id) ||
      removing.has(entry.id) ||
      edits.has(entry.id) ||
      gateOwned.has(entry.id)
    )
      return;
    publishing.add(entry.id);
    let id: string | undefined;
    let awaitingChoices = false;
    let claimed = false;
    // Earlier hand-offs this send leaves unfinished: later rows wait for them.
    let after: FollowUpHandoff[] = [];
    try {
      if (entry.dismissedDelivery && !(await clearDismissed(entry))) return;
      if (storage && entry.message) {
        if (!storage.has(entry.id)) {
          restore();
          return;
        }
        if (!session.outbox)
          throw new Error("Message delivery is unavailable.");
        await session.outbox.ready();
        const previous = await session.outbox.recovery(
          followUpRecovery(entry.id).key,
        );
        if (!previous && entry.deliveryId) {
          entry.dismissedDelivery = entry.deliveryId;
          if (!(await clearDismissed(entry))) return;
        }
        if (previous) {
          entry.deliveryId = previous.event.id;
          if (
            !session.outbox
              .snapshot()
              .some((item) => item.event.id === previous.event.id)
          )
            throw new Error(
              "This message is owned by another window. Reload to recover its delivery.",
            );
          const current = storage.handoff(entry.channelId);
          if (current?.id === entry.id) {
            const handoff = {
              id: entry.id,
              message: previous.event.id,
              recipients: entry.recipients,
              owner: await storage.owner(),
              ...(current.after ? { after: current.after } : {}),
            };
            storage.claim(entry.channelId, handoff);
            handoffs.set(entry.channelId, handoff);
          }
          await session.outbox.recover(
            previous.event.id,
            followUpRecovery(entry.id),
            () => {
              storage.remove(entry.id);
              waitForMessage(entry, previous.event.id);
            },
          );
          entries = entries.filter((item) => item !== entry);
          return;
        }
        // A mark this window's edit left is cleared first; if storage still
        // fails, the row stays queued with the error and can try again.
        clearOwnMark(entry.id);
        const rowState = storage.state(entry.id);
        if (rowState === "absent") return;
        if (rowState === "unreadable")
          throw new Error(
            "The saved queued message could not be read. Try again.",
          );
        if (rowState === "sending")
          throw new Error(
            "This message may already be sending in another window. Reload to recover its delivery. If it was interrupted before sending, check the conversation before removing this row and sending again.",
          );
      }
      // A row whose delivery evidence recovered no event checks its
      // recipients outside the locks, so a Stop can still land before the
      // final checks below.
      if (!validated && entry.beforeRelease) {
        if (deliveryEvidence(entry))
          throw new Error("Message delivery is unavailable. Try again.");
        revalidating.add(entry.id);
        return;
      }
      const owner =
        storage && entry.message ? await storage.owner() : undefined;
      // Under the chat lock, use this marker for all ordering checks and the
      // next claim, so a later read failure cannot erase carried hand-offs.
      const predecessor =
        storage && entry.message ? storage.handoff(entry.channelId) : null;
      // An earlier hand-off this window doesn't own, with no completion evidence.
      const replaces =
        !!storage &&
        !!predecessor &&
        !predecessor.complete &&
        !handoffFinished(predecessor) &&
        predecessor.id !== handoffs.get(entry.channelId)?.id;
      const unresolved =
        storage && predecessor && !requested.has(entry.id) && replaces;
      // A live owner may still be handing it off. After a restart, its former
      // window's exit proves nothing about delivery, so a row restored from
      // storage waits for completion evidence or its own Send.
      const predecessorLive = replaces && (await storage.isLive(predecessor));
      // An earlier hand-off a Send now went past, whose window closed with no
      // completion evidence, leaves this row to its own Send.
      const earlierLost =
        !!storage &&
        !!entry.message &&
        !requested.has(entry.id) &&
        (
          await Promise.all(
            earlierHandoffs(entry.channelId, predecessor).map((handoff) =>
              storage.isLive(handoff),
            ),
          )
        ).some((live) => !live);
      const heldBy = earlierLost
        ? "unresolved"
        : !unresolved
          ? undefined
          : predecessorLive
            ? "live"
            : entry.recovered
              ? "unresolved"
              : undefined;
      const livePredecessor = !!heldBy;
      // Ownership queries can yield to pauses, removals, and new activity.
      // Keep the final publication guards and claim in one synchronous step.
      if (!entries.includes(entry) || removing.has(entry.id)) return;
      // Another window's Remove, saved before this guard, ends the row here.
      // That window waits for this lock to drop the row; this one holds it.
      if (storage && entry.message && storage.removalRequested(entry.id)) {
        storage.removeRequested(entry.id);
        requested.delete(entry.id);
        approvals.delete(entry.id);
        entries = entries.filter((item) => item !== entry);
        return;
      }
      if (
        !requested.has(entry.id) &&
        (entry.restored ||
          isPaused(entry.channelId, true) ||
          (holds.has(entry.channelId) && !passing.has(entry.id)) ||
          blockers(entry.channelId, predecessor))
      ) {
        // Once it waits like a queued message, a hold keeps it like one.
        passing.delete(entry.id);
        return;
      }
      if (storage && entry.message && !storage.has(entry.id)) return;
      const hold =
        !requested.has(entry.id) && entry.message
          ? holdRead(entry.id)
          : undefined;
      if (hold) {
        showHold(entry, hold);
        entries = [...entries];
        return;
      }
      if (entry.ready?.() === false) {
        awaitingChoices = true;
        return;
      }
      if (storage && entry.message) {
        const first = storage
          .load()
          .find(
            (row) =>
              row.channelId === entry.channelId && !gateOwned.has(row.id),
          );
        // A resumed row behind another window still open that is handing off
        // the row ahead waits: its completion or exit releases it. Without
        // owner evidence a hand-off may never finish, so that case still
        // needs the row's own Send.
        if (
          entry.resumed &&
          !requested.has(entry.id) &&
          first?.id === entry.id &&
          heldBy === "live" &&
          predecessor?.owner
        ) {
          liveWaits.set(entry.channelId, {
            id: predecessor.id,
            owner: predecessor.owner,
          });
          watchExit(predecessor.owner);
          return;
        }
        if (
          !requested.has(entry.id) &&
          (first?.id !== entry.id || livePredecessor)
        ) {
          entries = entries.map((item) =>
            item === entry
              ? {
                  ...item,
                  restored: true,
                  resumeCancelled: true,
                  error:
                    heldBy === "unresolved"
                      ? UNRESOLVED_HANDOFF
                      : "Another window may be handling an earlier queued message. Check the conversation, then Send when ready.",
                }
              : item,
          );
          return;
        }
      }
      entry.beforePublish?.();
      requested.get(entry.id)?.();
      if (storage && entry.message) {
        // Sending past an unresolved hand-off replaces its evidence; every
        // other row keeps waiting for its own Send. A live owner still
        // reports its own turn, so later rows follow this one as usual. A
        // marker with no owner evidence looks like a closed window's.
        // Until carried evidence ships, a live owner's hand-off is replaced
        // as any other: later rows wait for their own Send.
        const carries =
          replaces &&
          predecessorLive &&
          !!predecessor?.owner &&
          followUpRelease.durableIntents;
        if (replaces && !carries) holdSuccessors(entry.channelId, entry.id);
        // The replaced hand-off's evidence, and any it carried, stay with
        // this one, so later rows still wait for that earlier work.
        after = [
          ...earlierHandoffs(entry.channelId, predecessor),
          ...(carries && predecessor?.owner
            ? [
                {
                  id: predecessor.id,
                  recipients: predecessor.recipients,
                  owner: predecessor.owner,
                  ...(predecessor.message
                    ? { message: predecessor.message }
                    : {}),
                },
              ]
            : []),
        ];
        // Retain the claim after removing the row: storage events and agent
        // activity in another window may both arrive after this handoff.
        storage.claim(entry.channelId, {
          id: entry.id,
          recipients: entry.recipients,
          ...(owner ? { owner } : {}),
          ...(after.length ? { after } : {}),
        });
        claimed = true;
        storage.sending(entry.id, true);
      }
      entry.sending = true;
      entries = [...entries];
      emit();
      try {
        id = sent(
          entry,
          entry.message ? followUpRecovery(entry.id) : undefined,
        );
        entry.deliveryId = id;
        if (storage && entry.message) {
          const handoff = {
            id: entry.id,
            message: id,
            recipients: entry.recipients,
            ...(owner ? { owner } : {}),
            ...(after.length ? { after } : {}),
          };
          handoffs.set(entry.channelId, handoff);
          storage.claim(entry.channelId, handoff);
        }
      } catch (error) {
        if (storage && entry.message && !id) storage.sending(entry.id, false);
        throw error;
      }
      if (storage && entry.message) {
        if (!session.outbox)
          throw new Error("Message delivery is unavailable.");
        await session.outbox.recover(id, followUpRecovery(entry.id), () =>
          storage.remove(entry.id),
        );
      }
      entries = entries.filter((item) => item !== entry);
    } catch (error) {
      if (claimed && !id)
        handoffs.set(entry.channelId, {
          id: entry.id,
          recipients: entry.recipients,
          complete: true,
          ...(after.length ? { after } : {}),
        });
      entries = entries.map((item) =>
        item === entry
          ? {
              ...item,
              sending: !!item.deliveryId && !item.dismissedDelivery,
              error: error instanceof Error ? error.message : String(error),
            }
          : item,
      );
    } finally {
      publishing.delete(entry.id);
      if (!awaitingChoices && !revalidating.has(entry.id)) {
        requested.delete(entry.id);
        approvals.delete(entry.id);
      }
      if (!entries.some((item) => item.id === entry.id))
        passing.delete(entry.id);
      emit();
      reconcileDelivery();
      queueMicrotask(pump);
    }
    // Presentation failures cannot put an already accepted message back in queue.
    if (id) entry.onSend?.(id);
  }
  /**
   * Remove the saved copy of a row a gate took. Until that succeeds, the row
   * stays marked as handed off, so no window sends it.
   */
  function dropGateOwned(id: string) {
    if (!storage) return;
    storage.remove(id);
    gateOwned.delete(id);
  }
  /** Unfinished hand-offs the chat's marker says a Send now went past. */
  function earlierHandoffs(
    channelId: string,
    handoff?: FollowUpHandoff | null,
  ): FollowUpHandoff[] {
    if (handoff === undefined) {
      try {
        handoff = storage?.handoff(channelId);
      } catch {
        return [];
      }
    }
    return (handoff?.after ?? []).filter(
      (earlier) => !earlier.complete && !handoffFinished(earlier),
    );
  }
  /** Pump again once a window owning an earlier hand-off closes. */
  function watchExit(owner: string) {
    if (watchedOwners.has(owner) || typeof navigator === "undefined") return;
    watchedOwners.add(owner);
    // The owner holds its liveness lock until its document closes.
    void navigator.locks
      ?.request(owner, async () => {
        exited.add(owner);
      })
      .then(() => pump())
      .catch(() => {});
  }
  function handoffFinished(handoff: FollowUpHandoff) {
    const activity = session.agentActivity?.snapshot();
    const message = handoff.message;
    return (
      !!activity &&
      !!message &&
      handoff.recipients.every((agent) =>
        finished(
          {
            agent,
            message,
            ...(resumedRequests.has(`${agent}:${message}`)
              ? { resumed: true as const }
              : {}),
          },
          activity,
        ),
      )
    );
  }
  /**
   * In-memory first, then the saved record another window or a restart left.
   * `strict` (the final guard) fails the release when the record can't be read.
   */
  function isPaused(channelId: string, strict = false) {
    if (!entries.some((entry) => entry.channelId === channelId)) return false;
    if (pauses.has(channelId)) return true;
    try {
      if (!savedPaused(channelId)) return false;
    } catch (error) {
      if (strict) throw error;
      return false;
    }
    pauses.set(channelId, { saved: true });
    pausesChanged();
    emit();
    return true;
  }
  /** Under the chat lock: this Send now's click came after every saved Stop. */
  function approved(entry: Entry) {
    if (!storage) return true;
    const approval = approvals.get(entry.id);
    const state = storage.pauseState(entry.channelId);
    return (
      !!approval &&
      approval.generation === state.generation &&
      approval.seq >= state.lastStopSeq
    );
  }
  /** Under the chat lock. Until saved pauses ship, this build keeps a
   * newer build's pause record up to date but never creates one, so a chat
   * without a record needs no extra write. */
  function writePause(
    channelId: string,
    read: FollowUpPauseState,
    next: FollowUpPauseState,
  ) {
    // A disposed session's community was left and its data purged: a write
    // that waited for the lock would bring the record back.
    if (!storage || disposed) return;
    if (!followUpRelease.durableIntents && pauseUnsaved(read)) return;
    storage.savePauseState(channelId, next);
  }
  /**
   * Save this window's current pause intent under the chat lock, where it
   * takes the record's next `seq`; lock order decides between windows.
   * `handoffBefore` is the chat's handoff marker when Stop was pressed. A
   * release another window held the lock for has finished by then; a new
   * marker with a message means that row went out after Stop, and Stop says
   * so.
   */
  function savePause(
    channelId: string,
    stop?: { handoffBefore: HandoffMark | null | undefined },
  ) {
    if (!storage) return Promise.resolve();
    const resume = stop ? undefined : resumes.get(channelId);
    return storage
      .lockChat(channelId, async () => {
        if (disposed) return;
        const state = storage.pauseState(channelId);
        if (!stop) {
          // A Stop pressed here after this Resume replaced it.
          if (!resume || resumes.get(channelId) !== resume) return;
          if (state.paused && !overrides(resume, state)) {
            // A Stop saved after this Resume was clicked holds the lock order.
            resumes.delete(channelId);
            pauses.set(channelId, { saved: true });
            pausesChanged();
            emit();
            return;
          }
          writePause(channelId, state, {
            ...state,
            seq: state.seq + 1,
            paused: false,
          });
          resumes.delete(channelId);
          emit();
          return;
        }
        // Every Stop saves its `seq`, which cancels every Send now clicked
        // before it in any window, even if a Resume here already followed.
        const seq = state.seq + 1;
        const paused = pauses.has(channelId);
        writePause(channelId, state, {
          ...state,
          seq,
          paused,
          lastStopSeq: seq,
        });
        // This Stop cleared every Send now and Resume of this window's
        // clicked before it; ones still pending here came after it. A Stop
        // another window saved after such a click still cancels it.
        for (const entry of entries) {
          const approval = approvals.get(entry.id);
          if (
            entry.channelId === channelId &&
            approval &&
            approval.generation === state.generation &&
            approval.seq >= state.lastStopSeq
          )
            approvals.set(entry.id, { seq, generation: state.generation });
        }
        const pending = resumes.get(channelId);
        if (pending && overrides(pending, state)) pending.lastStopSeq = seq;
        if (!paused) return;
        const slipped =
          stop.handoffBefore !== undefined &&
          (await sentElsewhereSince(channelId, stop.handoffBefore));
        const current = pauses.get(channelId);
        if (
          current &&
          (!current.saved || (slipped && !current.sentBeforeStop))
        ) {
          const { saveError: _, ...rest } = current;
          pauses.set(channelId, {
            ...rest,
            ...(slipped ? { sentBeforeStop: true as const } : {}),
            saved: true,
          });
          pausesChanged();
          emit();
        }
      })
      .catch((error) => {
        // A Resume this window couldn't save still holds here, and says so,
        // until a newer saved Stop or the queue emptying ends it.
        if (
          resume &&
          resumes.get(channelId) === resume &&
          !pauses.has(channelId)
        ) {
          resumes.set(channelId, { ...resume, failed: true });
          emit();
        }
        const current = pauses.get(channelId);
        if (current) {
          pauses.set(channelId, {
            ...current,
            saved: false,
            saveError:
              "Queue paused in this window only. Couldn’t save the pause, so other windows or a restart may not keep it.",
          });
          pausesChanged();
          emit();
        }
        throw error;
      });
  }
  /** The chat's handoff marker now; undefined when it can't be read. */
  function handoffAt(channelId: string): HandoffMark | null | undefined {
    if (!storage) return undefined;
    try {
      const handoff = storage.handoff(channelId);
      return handoff ? { id: handoff.id, message: handoff.message } : null;
    } catch {
      return undefined;
    }
  }
  /** Whether another window has a saved row of this chat mid-handoff. */
  function sendingElsewhere(channelId: string) {
    if (!storage) return false;
    try {
      return storage
        .load()
        .some(
          (row) =>
            row.channelId === channelId &&
            row.sending === true &&
            !publishing.has(row.id) &&
            !ownMarks.has(row.id) &&
            handedOff(channelId, row.id),
        );
    } catch {
      return false;
    }
  }
  /** The chat's handoff names this row with a recorded message. */
  function handedOff(channelId: string, id: string) {
    const handoff = storage?.handoff(channelId);
    return handoff?.id === id && !!handoff.message;
  }
  /**
   * Under the chat lock: another window recorded a publication since
   * `before`, for a new row or for the row it had claimed by then.
   */
  async function sentElsewhereSince(
    channelId: string,
    before: HandoffMark | null,
  ) {
    if (!storage) return false;
    try {
      const current = storage.handoff(channelId);
      // Only a recorded message is evidence; a claim whose publish threw
      // has none.
      if (
        !current?.message ||
        (current.id === before?.id && current.message === before.message)
      )
        return false;
      return current.owner !== (await storage.owner());
    } catch {
      return false;
    }
  }
  /** Saved rows include ones other windows queued before this one hears of them. */
  function savedRows(channelId: string) {
    if (!storage) return false;
    try {
      return storage.load().some((row) => row.channelId === channelId);
    } catch {
      // Unreadable storage may still hold rows; keep any pause.
      return true;
    }
  }
  /** Whether a row is held behind an unresolved hand-off until its own Send. */
  function held(id: string) {
    return !!holdRead(id);
  }
  /** A saved hold, or an unreadable one, which holds the row just the same. */
  function holdRead(id: string): "held" | "unreadable" | undefined {
    try {
      return storage?.held(id) ? "held" : undefined;
    } catch {
      return "unreadable";
    }
  }
  function showHold(entry: Entry, hold: "held" | "unreadable" = "held") {
    entry.restored = true;
    entry.resumeCancelled = true;
    entry.error ??=
      hold === "unreadable" ? UNREADABLE_HOLD : UNRESOLVED_HANDOFF;
  }
  /**
   * Save a hold on every other row in the chat before anything can replace
   * the unresolved hand-off that is their only ordering evidence. Saved first,
   * so the hold survives a restart and interrupted-turn Resume.
   */
  function holdSuccessors(channelId: string, except?: string) {
    if (!storage) return;
    // Until saved holds ship, the hold applies in this window only.
    if (followUpRelease.durableIntents)
      for (const row of storage.load())
        if (row.channelId === channelId && row.id !== except)
          storage.hold(row.id);
    for (const entry of entries)
      if (entry.channelId === channelId && entry.id !== except) showHold(entry);
  }
  // A pause holds back queued rows. With none left in any window, the next
  // message sends as usual, so an emptied chat clears its pause. Emptiness is
  // decided from saved rows under the chat lock, so a row another window
  // queued keeps the pause.
  function unpauseEmpty(channelId: string) {
    // A Resume this window couldn't save leaves the saved pause in place.
    const holding = () =>
      pauses.has(channelId) || !!resumes.get(channelId)?.failed;
    if (
      !holding() ||
      clearing.has(channelId) ||
      entries.some((entry) => entry.channelId === channelId) ||
      savedRows(channelId)
    )
      return;
    if (!storage) {
      if (pauses.get(channelId)?.sentBeforeStop) stopNotices.add(channelId);
      pauses.delete(channelId);
      pausesChanged();
      return;
    }
    clearing.add(channelId);
    void storage
      .lockChat(channelId, async () => {
        // A Stop that found rows, or a Resume, settles it instead.
        if (disposed || !holding() || savedRows(channelId)) return;
        // A new generation: a row queued into the old pause that this
        // check missed re-pauses the chat when it takes its `seq`.
        const state = storage.pauseState(channelId);
        writePause(channelId, state, {
          ...state,
          seq: state.seq + 1,
          paused: false,
          generation: state.generation + 1,
        });
        // The note that a message went out after Stop outlives the pause.
        if (pauses.get(channelId)?.sentBeforeStop) stopNotices.add(channelId);
        resumes.delete(channelId);
        pauses.delete(channelId);
        pausesChanged();
        emit();
      })
      .catch(() => {})
      .finally(() => clearing.delete(channelId));
  }
  function pump() {
    if (activating) return;
    for (const [channelId, handoff] of handoffs) {
      if (
        !storage ||
        (!handoff.complete && !handoffFinished(handoff)) ||
        settlingHandoffs.has(channelId)
      )
        continue;
      settlingHandoffs.add(channelId);
      void storage
        .lockChat(channelId, async () => {
          if (handoffs.get(channelId) !== handoff) return;
          const current = storage.handoff(channelId);
          if (
            current?.id === handoff.id &&
            (!current.message || current.message === handoff.message)
          ) {
            // The saved marker's earlier evidence is current; another window
            // may have settled some of it since this one claimed.
            const { after: _, ...settled } = handoff;
            storage.claim(channelId, {
              ...settled,
              ...(current.after ? { after: current.after } : {}),
              complete: true,
            });
          } else if (
            handoff.message &&
            current?.after?.some(
              (earlier) =>
                earlier.id === handoff.id &&
                earlier.message === handoff.message,
            )
          ) {
            // A Send now in another window went past this hand-off, and it
            // has now finished: rows waiting behind it may follow.
            const after = current.after.filter(
              (earlier) => earlier.id !== handoff.id,
            );
            const { after: _, ...rest } = current;
            storage.claim(channelId, {
              ...rest,
              ...(after.length ? { after } : {}),
            });
          }
          if (handoffs.get(channelId) === handoff) handoffs.delete(channelId);
        })
        .catch((error) => {
          storageError = error instanceof Error ? error.message : String(error);
          emit();
        })
        .finally(() => {
          settlingHandoffs.delete(channelId);
          if (handoffs.get(channelId) !== handoff) pump();
        });
    }
    for (const channelId of new Set([
      ...waits.keys(),
      ...pauses.keys(),
      ...[...resumes]
        .filter(([, resume]) => resume.failed)
        .map(([channelId]) => channelId),
      ...entries.map((entry) => entry.channelId),
    ])) {
      if (
        entries.some(
          (entry) =>
            entry.channelId === channelId &&
            (publishing.has(entry.id) || releasing.has(entry.id)),
        )
      )
        continue;
      const manual = entries.filter(
        (entry) =>
          entry.channelId === channelId &&
          requested.has(entry.id) &&
          entry.ready?.() !== false,
      );
      if (manual.length) {
        for (const entry of manual) void release(entry);
        continue;
      }
      if (!entries.some((entry) => entry.channelId === channelId))
        unpauseEmpty(channelId);
      if (isPaused(channelId) || blockers(channelId)) {
        // A send that has to wait, even one still being admitted, waits
        // like a queued message, so a hold keeps it like one.
        for (const entry of entries)
          if (entry.channelId === channelId) passing.delete(entry.id);
        continue;
      }
      const first = entries.find((entry) => entry.channelId === channelId);
      if (holds.has(channelId) && !(first && passing.has(first.id))) continue;
      if (first && !first.error && !first.restored && first.ready?.() !== false)
        void release(first);
    }
    if (
      !entries.length &&
      !waits.size &&
      !handoffs.size &&
      !session.outbox
        ?.snapshot()
        .some(
          (item) =>
            item.recovery?.key.startsWith("follow-up:") && !item.acknowledged,
        )
    ) {
      const dispose = stop;
      stop = undefined;
      dispose?.();
      observeStorage();
    }
  }
  async function remove(id: string, locked = false) {
    const entry = entries.find((item) => item.id === id);
    try {
      if (entry?.dismissedDelivery) {
        if (storage && entry.message && !locked) {
          await storage.lockChat(entry.channelId, () =>
            storage.lock(id, () => remove(id, true)),
          );
          reconcileDelivery();
          pump();
          return;
        }
        if (!(await clearDismissed(entry))) return;
      }
      if (entry?.deliveryId || (entry?.sending && publishing.has(id))) {
        declineRemoval(entry);
        return;
      }
      if (entry?.message && storage && navigator.locks && !locked) {
        // A release or another window may hold the row's lock; wait for it
        // rather than drop the click. Marking the row first keeps a release
        // in this window that is already past its awaits from publishing it
        // meanwhile; the saved request does the same for another window's.
        removing.add(id);
        // Until saved Remove requests ship, this window saves none, so the
        // request and its honored record it finds belong to a newer build's
        // Remove and stay for that window to settle.
        const ownsRequest = followUpRelease.durableIntents;
        try {
          // Best effort: with storage full the request cannot be saved, but
          // Remove only frees space, so it still waits for the lock and drops
          // the row, as it would for a window that never saved a request.
          try {
            // Until saved Remove requests ship, only the lock below settles
            // the row.
            if (ownsRequest) storage.requestRemoval(id);
          } catch {
            // Nothing saved; the lock below still settles the row.
          }
          // One read, after the request is saved, says where the row stood.
          // A window that took it for sending before then never reads the
          // request: if that send lands while this waits, its cleanup removes
          // the row, and the note says the Remove came too late. A row still
          // marked sending after the wait is judged below. A row already
          // absent was sent and cleaned up, or removed, in another window
          // before the change reached this one; a record this build can't
          // decode is not absent. A row still queued may yet
          // be claimed by a window that passed its last check before the
          // request; the lock below settles which way it left.
          const seen = storage.state(id);
          const handedOff = seen === "sending" && !ownMarks.has(id);
          const gone = seen === "absent";
          await storage.lock(id, async () => {
            // Under the lock the evidence is settled. A release that honored
            // a saved Remove recorded that apart from the request: this
            // Remove ended the row. Without that record the row left another
            // way, even when it still looked queued here, and even if a
            // later click has saved the request again.
            // A row still being admitted has no saved record, yet it was not
            // sent or removed elsewhere: this click cancels it, so it says
            // nothing.
            if (
              !storage.has(id) &&
              !admitting.has(id) &&
              (handedOff || gone || !storage.honored(id))
            ) {
              // Only a row seen handed off, or with a delivery receipt, is
              // known to be sent. Otherwise the note stays neutral.
              const sent = handedOff || (await deliveredReceipt(id));
              reportRemoval(entry, sent ? "sent" : "gone");
              emit();
            }
            await remove(id, true);
            reconcileDelivery();
            pump();
          });
        } finally {
          removing.delete(id);
          // A row that outlived the request no longer has one pending, and
          // the record of an honored Remove has been read.
          try {
            if (ownsRequest) {
              storage.clearRemoval(id);
              storage.clearHonored(id);
            }
          } catch {
            // Nothing saved to clear.
          }
        }
        // A row the removal left in place may release again.
        pump();
        return;
      }
      if (entry?.message && savedSending(id)) {
        if (!session.outbox) return;
        const receipt = await session.outbox.recovery(followUpRecovery(id).key);
        if (receipt) {
          entry.deliveryId = receipt.event.id;
          declineRemoval(entry);
          return;
        }
      }
      if (entry?.message) storage?.remove(id);
      requested.delete(id);
      approvals.delete(id);
      passing.delete(id);
      entries = entries.filter((item) => item.id !== id);
    } catch (error) {
      entries = entries.map((item) =>
        item.id === id
          ? {
              ...item,
              error: error instanceof Error ? error.message : String(error),
            }
          : item,
      );
    }
    emit();
  }
  /** The roster still lists the chat for sending, or keeps it cached. */
  function chatAvailable(channelId: string) {
    return session.channels
      .list()
      .channels.some(
        (row) => row.id === channelId && (!row.readOnly || row.cached),
      );
  }
  const unavailable = () =>
    new Error("This chat is no longer available for sending.");
  /** Whether the outbox holds a send receipt for this row. */
  async function deliveredReceipt(id: string) {
    try {
      return !!(await session.outbox?.recovery(followUpRecovery(id).key));
    } catch {
      return false;
    }
  }
  /**
   * The message is already sent: its row stays until the send lands, and the
   * chat's note says the Remove came too late, after the row is gone too.
   */
  function declineRemoval(entry: Entry) {
    entry.sending = true;
    entry.removeDeclined = true;
    reportRemoval(entry, "sent");
    entries = [...entries];
    emit();
  }
  function refreshSending() {
    for (const entry of entries) {
      if (!entry.sending || !storage || refreshingSending.has(entry.id))
        continue;
      refreshingSending.add(entry.id);
      // Wait for the current handoff to release ownership, including a window
      // closing or persistence failing without another storage event.
      void storage
        .lock(entry.id, async () => {
          if (!entries.includes(entry) || publishing.has(entry.id)) return;
          if (entry.dismissedDelivery) {
            await clearDismissed(entry);
            return;
          }
          await session.outbox?.ready();
          if (!entries.includes(entry)) return;
          if (!session.outbox) return;
          const receipt = await session.outbox.recovery(
            followUpRecovery(entry.id).key,
          );
          if (!entries.includes(entry)) return;
          if (!receipt && entry.deliveryId) {
            entry.dismissedDelivery = entry.deliveryId;
            await clearDismissed(entry);
            return;
          }
          entry.deliveryId = receipt?.event.id;
          entry.sending = !!entry.deliveryId;
          entries = [...entries];
          emit();
        })
        .catch(() => {})
        .finally(() => refreshingSending.delete(entry.id));
    }
  }
  const onStorage = () => {
    restore();
    if (entries.length) watch();
    emit();
    pump();
  };
  if (entries.length) watch();
  if (storage && session.outbox)
    void session.outbox
      .ready()
      .then(() => {
        if (
          session.outbox
            ?.snapshot()
            .some(
              (item) =>
                item.recovery?.key.startsWith("follow-up:") &&
                !item.acknowledged,
            )
        ) {
          watch();
          reconcileDelivery();
        }
      })
      .catch(() => {});
  return {
    snapshot: () => entries,
    storageError: () => storageError,
    subscribe(listener: () => void) {
      if (storage && !listeners.size) onStorage();
      listeners.add(listener);
      observeStorage();
      return () => {
        listeners.delete(listener);
        observeStorage();
      };
    },
    /** `validated` means the caller checked recipients just now; only a later release revalidates. */
    submit(submitted: Omit<Entry, "id">, validated = false) {
      // A saved row waits on its mentions plus, in an agent DM, that agent.
      const entry = submitted.message
        ? {
            ...submitted,
            recipients: followUpTargets(submitted.message, session.viewer),
          }
        : submitted;
      // Upload completion can arrive after the removal notification, even before
      // this queue exists. Reject before allocating a slot so upload recovery runs.
      if (!chatAvailable(entry.channelId)) throw unavailable();
      if (entry.message) restore();
      // A new message in the chat retires the notes about the last Stop and
      // a Remove that came too late.
      const retired = [
        stopNotices.delete(entry.channelId),
        retireRemovals(entry.channelId),
      ];
      if (retired.some(Boolean)) emit();
      if (entry.message && (!storage || storageError))
        throw new Error(
          storageError ?? "Queued message storage is unavailable.",
        );
      watch();
      const clear =
        !isPaused(entry.channelId) &&
        !blockers(entry.channelId) &&
        !entries.some((item) => item.channelId === entry.channelId);
      if ((validated || !entry.beforeRelease) && clear) return sent(entry);
      if (entries.length >= 50)
        throw new Error(
          "The follow-up queue is full. Send or remove a queued message first.",
        );
      const queueFull = () =>
        new Error("Queue is full: remove one or send now.");
      if (
        entry.message?.dmAgent &&
        entries.filter((item) => item.channelId === entry.channelId).length >=
          DM_QUEUE_LIMIT
      )
        throw queueFull();
      const id = crypto.randomUUID();
      const createdAt = ++sequence;
      const row = { ...entry, id, createdAt, admitted: true };
      if (!entry.message) {
        entries = [...entries, row];
        if (clear) passing.add(id);
        watch();
        emit();
        pump();
        return undefined;
      }
      if (!storage) throw new Error("Queued message storage is unavailable.");
      const message = entry.message;
      // The row shows at once, but its durable admission takes the chat lock,
      // so the queue emptying in another window either sees the saved row
      // or ends its pause before this row reads it.
      admitting.add(id);
      entries = [...entries, row];
      // It only revalidates first, so a hold does not keep it.
      if (clear) passing.add(id);
      watch();
      emit();
      return storage
        .lockChat(entry.channelId, async () => {
          if (!entries.some((item) => item.id === id)) {
            // A row the chat's retirement took was never queued; a Remove
            // clicked on a live chat's row settles it.
            if (!chatAvailable(entry.channelId)) throw unavailable();
            return;
          }
          // A session disposed while this waited (its community was left and
          // its data purged) saves nothing: the row would return in that data.
          if (disposed) throw unavailable();
          // Access revoked while this waited: the roster cleanup's Remove may
          // still be waiting on a receipt, so the row is still listed. Saving
          // it would let the composer retire the draft just before cleanup
          // deletes the row; fail instead so the draft is kept.
          if (!chatAvailable(entry.channelId)) throw unavailable();
          // Another window may have taken the last slot since the check above.
          if (
            message.dmAgent &&
            storage.load().filter((row) => row.channelId === entry.channelId)
              .length >= DM_QUEUE_LIMIT
          )
            throw queueFull();
          let state: FollowUpPauseState | undefined;
          try {
            state = storage.pauseState(entry.channelId);
          } catch {
            // An unreadable pause also fails this row's release.
          }
          // A saved pause no row holds and no Stop here claims is left over:
          // a new queue starts unpaused, in a new generation as when the
          // queue empties.
          if (
            state?.paused &&
            !pauses.has(entry.channelId) &&
            !savedRows(entry.channelId)
          )
            state = {
              ...state,
              paused: false,
              generation: state.generation + 1,
            };
          // The `seq` first: a failed row save then leaves only a gap in it.
          if (state)
            try {
              writePause(entry.channelId, state, {
                ...state,
                seq: state.seq + 1,
              });
            } catch {
              throw new Error(
                "Could not save the queued message. Your draft has been kept.",
              );
            }
          storage.save({ ...message, id, createdAt });
          // Queued into the saved pause this same read found.
          const resume = resumes.get(entry.channelId);
          if (
            state?.paused &&
            !pauses.has(entry.channelId) &&
            !(resume && overrides(resume, state))
          ) {
            resumes.delete(entry.channelId);
            pauses.set(entry.channelId, { saved: true });
            pausesChanged();
          }
        })
        .then(
          () => {
            admitting.delete(id);
            emit();
            pump();
            return undefined;
          },
          (error: unknown) => {
            // Nothing was saved: the caller restores the draft.
            admitting.delete(id);
            entries = entries.filter((item) => item.id !== id);
            emit();
            pump();
            throw error;
          },
        );
    },
    /** Resume only the chats the runner is actually recovering. Seed the
     * request barriers before it reads/restarts them, including reconnects. */
    resumeAfter(
      agent: string,
      turns: Readonly<Record<string, string>>,
      beforePublish?: (entry: Pick<Entry, "channelId" | "recipients">) => void,
    ) {
      restore();
      const channels = new Set(Object.values(turns).filter(Boolean));
      for (const [message, channelId] of Object.entries(turns)) {
        if (!channelId) continue;
        let handoff: FollowUpHandoff | null | undefined;
        try {
          handoff = storage?.handoff(channelId);
        } catch (error) {
          storageError = error instanceof Error ? error.message : String(error);
        }
        const resumedHandoff =
          handoff &&
          !handoff.complete &&
          handoff.message === message &&
          handoff.recipients.includes(agent)
            ? handoff
            : undefined;
        if (resumedHandoff && storage) {
          handoffs.set(channelId, resumedHandoff);
          void storage
            .lockChat(channelId, async () => {
              const current = storage.handoff(channelId);
              if (current?.id !== resumedHandoff.id || current.complete) return;
              resumedHandoff.owner = await storage.owner();
              storage.claim(channelId, {
                ...current,
                owner: resumedHandoff.owner,
              });
            })
            .catch((error) => {
              storageError =
                error instanceof Error ? error.message : String(error);
              emit();
            });
        }
        if (
          !resumedHandoff &&
          !entries.some((entry) => entry.channelId === channelId)
        )
          continue;
        resumedRequests.add(`${agent}:${message}`);
        waits.set(channelId, [
          ...(waits.get(channelId) ?? []),
          { agent, message, resumed: true },
        ]);
      }
      entries = entries.map((entry) => {
        if (
          (entry.restored || entry.resumedBy) &&
          !entry.resumeCancelled &&
          !held(entry.id) &&
          channels.has(entry.channelId)
        ) {
          entry.resumedBy ??= new Set();
          for (const [request, channelId] of Object.entries(turns))
            if (channelId === entry.channelId)
              entry.resumedBy.add(`${agent}:${request}`);
          entry.restored = false;
          entry.beforePublish = () => beforePublish?.(entry);
        }
        return entry;
      });
      if (entries.length || handoffs.size) watch();
      emit();
      // Other agents in the same Resume decision seed their barriers first.
      queueMicrotask(pump);
    },
    /** A request positively abandoned by the runner is not completion evidence. */
    pauseAfter(agent: string, turns: Readonly<Record<string, string>>) {
      const channels = new Set(Object.values(turns));
      for (const channelId of channels) {
        if (!storage) continue;
        void storage
          .lockChat(channelId, async () => {
            const marker = storage.handoff(channelId);
            if (!marker) return;
            const abandoned = (earlier: FollowUpHandoff) =>
              !!earlier.message &&
              earlier.message in turns &&
              earlier.recipients.includes(agent);
            // A newer build's marker may carry the abandoned request as an
            // earlier hand-off a Send now went past; it settles the same way.
            const carried = (marker.after ?? []).flatMap((earlier) => {
              if (!abandoned(earlier)) return [earlier];
              const recipients = earlier.recipients.filter(
                (recipient) => recipient !== agent,
              );
              return recipients.length ? [{ ...earlier, recipients }] : [];
            });
            const dropped = carried.length !== (marker.after?.length ?? 0);
            const trimmed =
              dropped ||
              carried.some(
                (earlier, index) => earlier !== marker.after?.[index],
              );
            if (!abandoned(marker) && !trimmed) return;
            const { after: _, ...rest } = marker;
            const after = carried.length ? { after: carried } : {};
            if (!abandoned(marker)) {
              storage.claim(channelId, { ...rest, ...after });
              return;
            }
            const recipients = marker.recipients.filter(
              (recipient) => recipient !== agent,
            );
            if (recipients.length)
              storage.claim(channelId, { ...rest, recipients, ...after });
            // Earlier hand-offs a Send now went past still hold later rows:
            // the abandoned one settles, as a finished one does, and they
            // stay.
            else if (carried.length)
              storage.claim(channelId, { ...rest, ...after, complete: true });
            else storage.retire(channelId);
          })
          .catch((error) => {
            storageError =
              error instanceof Error ? error.message : String(error);
            emit();
          });
      }
      for (const [channelId, handoff] of handoffs)
        if (
          handoff.message &&
          handoff.message in turns &&
          handoff.recipients.includes(agent)
        ) {
          const recipients = handoff.recipients.filter(
            (recipient) => recipient !== agent,
          );
          if (recipients.length)
            handoffs.set(channelId, { ...handoff, recipients });
          else handoffs.delete(channelId);
        }
      for (const [channelId, current] of waits) {
        const remaining = current.filter(
          (wait) =>
            !(
              wait.resumed &&
              wait.agent === agent &&
              wait.message &&
              wait.message in turns
            ),
        );
        if (remaining.length) waits.set(channelId, remaining);
        else waits.delete(channelId);
      }
      entries = entries.map((entry) => {
        if (
          (entry.recovered || entry.resumedBy) &&
          channels.has(entry.channelId)
        ) {
          entry.restored = true;
          entry.resumeCancelled = true;
        }
        return entry;
      });
      emit();
      pump();
    },
    edit(id: string) {
      const entry = entries.find((item) => item.id === id);
      if (
        !entry?.message ||
        !storage ||
        entry.sending ||
        publishing.has(id) ||
        edits.has(id)
      )
        throw new Error("This queued message is no longer available to edit.");
      // Its save still waits for the chat lock; there is nothing to edit yet.
      if (admitting.has(id))
        throw new Error("This message is still being queued. Try again.");
      const originalText = entry.text;
      edits.add(id);
      let closed = false;
      const cancel = () => {
        if (closed) return;
        closed = true;
        if (!ownMarks.has(id)) {
          edits.delete(id);
          pump();
          return;
        }
        // Put the original back now if storage allows; otherwise its next
        // release, Send now, edit or Remove here clears the mark.
        void storage
          .lock(id, async () => clearOwnMark(id))
          .catch(() => {})
          .finally(() => {
            edits.delete(id);
            pump();
          });
      };
      return {
        cancel,
        /**
         * `decide` is the send gates' answer for the changed text, asked under
         * the row's lock: `true` when a gate holds it, so the gate delivers it
         * and the queue drops the row; a refusal keeps the edit open.
         */
        async save(
          text: string,
          decide?: (text: string) => boolean | { refuse: string },
        ) {
          if (closed) throw new Error("This edit is no longer available.");
          if (
            !text.trim() &&
            !entry.message?.attachments.length &&
            !entry.message?.forward
          )
            throw new Error("Enter a message or keep an attachment.");
          await storage.lock(id, async () => {
            if (closed) throw new Error("This edit is no longer available.");
            // A gate already took this edit; a retry only finishes cleanup.
            if (gateOwned.has(id)) return dropGateOwned(id);
            const found = storage.load().find((row) => row.id === id);
            // A mark this edit left after a failed write is not a send.
            let saved = found;
            if (found?.sending && ownMarks.has(id) && !entry.deliveryId) {
              const { sending: _mark, ...original } = found;
              saved = original;
            }
            if (!saved || saved.sending || entry.deliveryId)
              throw new Error(
                "This message has already been sent or removed. Your edit has been kept.",
              );
            if (saved.text !== originalText)
              throw new Error(
                "This message changed in another window. Your edit has been kept.",
              );
            // A Remove another window saved wins over this edit: nothing is
            // sent, and no gate sees it.
            if (storage.removalRequested(id)) {
              storage.removeRequested(id);
              requested.delete(id);
              approvals.delete(id);
              entries = entries.filter((item) => item !== entry);
              emit();
              throw new Error(
                "This message was removed in another window. Your edit has been kept.",
              );
            }
            // A gate's answer covers the text it saw; changed text asks again.
            if (text !== originalText && decide) {
              // Before a gate can take it, the saved row is marked as handed
              // off, which every window and older builds already refuse to
              // send, on their own or by Send now. Without that mark nothing
              // is handed off, and the edit stays open.
              storage.sending(id, true);
              ownMarks.add(id);
              let verdict: ReturnType<typeof decide>;
              try {
                verdict = decide(text);
              } catch (error) {
                storage.save(saved);
                ownMarks.delete(id);
                throw error;
              }
              if (verdict === true) {
                // The gate owns it now, whatever happens to the saved row.
                gateOwned.add(id);
                ownMarks.delete(id);
                requested.delete(id);
                approvals.delete(id);
                entries = entries.filter((item) => item !== entry);
                emit();
                return dropGateOwned(id);
              }
              // Not taken: the row is queued again, changed only if allowed.
              if (verdict) {
                storage.save(saved);
                ownMarks.delete(id);
                throw new Error(verdict.refuse);
              }
            }
            try {
              storage.save({ ...saved, text });
              ownMarks.delete(id);
            } catch (error) {
              // The edit didn't fit: put the original back so it can still be
              // sent. If that fails too, a retry or cancel still can.
              if (ownMarks.has(id)) {
                storage.save(saved);
                ownMarks.delete(id);
              }
              throw error;
            }
            entry.text = text;
            if (entry.message) entry.message.text = text;
            entries = [...entries];
            emit();
          });
          cancel();
        },
      };
    },
    /** This chat's pause, if any; a new Map whenever any pause changes. */
    pauses: () => pauseView,
    /** Notes that outlive a pause, or a Resume this window couldn't save. */
    notices,
    /**
     * Stop pauses the chat's queue synchronously, before any await, so
     * automatic release stops in this window at once. Saving the pause runs
     * in parallel; its promise reports only that save, never the Stop.
     */
    pause(channelId: string): Promise<void> {
      if (
        !entries.some((entry) => entry.channelId === channelId) &&
        !savedRows(channelId)
      ) {
        // Nothing to hold; the last Stop's note no longer describes this one.
        if (stopNotices.delete(channelId)) emit();
        return Promise.resolve();
      }
      const handedOff = entries.some(
        (entry) =>
          entry.channelId === channelId &&
          entry.sending &&
          publishing.has(entry.id),
      );
      // Stop is the later intent: a Send now still short of its Outbox
      // handoff goes back to being a paused row. A later Send now still works.
      for (const entry of entries)
        if (
          entry.channelId === channelId &&
          requested.has(entry.id) &&
          !(entry.sending && publishing.has(entry.id))
        ) {
          requested.delete(entry.id);
          approvals.delete(entry.id);
        }
      resumes.delete(channelId);
      stopNotices.delete(channelId);
      const current = pauses.get(channelId);
      pauses.set(channelId, {
        ...(current?.sentBeforeStop || handedOff || sendingElsewhere(channelId)
          ? { sentBeforeStop: true as const }
          : {}),
      });
      pausesChanged();
      emit();
      return savePause(channelId, { handoffBefore: handoffAt(channelId) });
    },
    /**
     * Resume queue: release this chat's held rows in order again. `check` is
     * the final guard a row restored from storage lacks, asked right before
     * each of them publishes; it throws to keep the row queued.
     */
    async resume(
      channelId: string,
      check?: (entry: Pick<Entry, "channelId" | "recipients">) => void,
    ): Promise<void> {
      // This Resume overrides only the saved Stop it sees now.
      if (storage) {
        let state: FollowUpPauseState | undefined;
        try {
          state = storage.pauseState(channelId);
        } catch {
          // The save below reports the same failure.
        }
        resumes.set(channelId, {
          lastStopSeq: state?.lastStopSeq ?? -1,
          generation: state?.generation ?? -1,
        });
      }
      pauses.delete(channelId);
      stopNotices.delete(channelId);
      pausesChanged();
      releaseRestored(channelId, await unresolvedHandoff(channelId), check);
      emit();
      const saved = savePause(channelId);
      watch();
      pump();
      return saved;
    },
    /** Keeps a chat's queued messages from sending on their own until the
     * returned release, for a page that has yet to confirm the chat. Explicit
     * Send still releases one, and a send with nothing queued goes out, also
     * one that revalidates its recipients first. */
    hold(channelId: string) {
      holds.set(channelId, (holds.get(channelId) ?? 0) + 1);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        const count = (holds.get(channelId) ?? 1) - 1;
        if (count) holds.set(channelId, count);
        else holds.delete(channelId);
        pump();
      };
    },
    sendNow(id: string, beforePublish?: () => void) {
      const entry = entries.find((item) => item.id === id);
      if (entry) {
        requested.set(id, beforePublish);
        approvals.delete(id);
        if (storage && entry.message)
          try {
            const state = storage.pauseState(entry.channelId);
            approvals.set(id, {
              seq: state.seq,
              generation: state.generation,
            });
          } catch {
            // Without an approval the row waits in its place.
          }
        void release(entry);
      }
    },
    remove(id: string) {
      // A new Remove starts fresh: the answers to earlier ones in the chat,
      // already shown, give way. Removes still settling keep theirs.
      const channelId = entries.find((item) => item.id === id)?.channelId;
      if (channelId !== undefined && retireRemovals(channelId)) emit();
      remove(id);
      reconcileDelivery();
      pump();
    },
    discardable: orphaned,
    /** Discard an unconfirmed send whose queue record is gone. */
    async discard(id: string) {
      const outbox = session.outbox;
      const current = () =>
        outbox?.snapshot().find((item) => item.event.id === id);
      const recovery = current()?.recovery;
      const changed = () =>
        new Error(
          "This message’s delivery changed. Cancel to see its current status.",
        );
      if (!storage || !outbox || !recovery || !orphaned(current()))
        throw changed();
      await storage.lock(recovery.value, async () => {
        if (!orphaned(current())) throw changed();
        await outbox.dismiss(id, recovery);
      });
    },
  };
}
