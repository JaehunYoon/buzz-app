import { forwardReference, type ForwardReference } from "./forward-clipboard";
import {
  clearView,
  readView,
  viewRevision,
  writeView,
} from "../../shared/view-state";
import {
  isUploadedAttachment,
  type UploadedAttachment,
} from "../relay/attachments";
import type { MentionPicks } from "../relay/messages";
import type { ComposerToken } from "./composer-token";
import { messageTokenTags } from "./message-tokens";

export type FollowUpMessage = {
  channelId: string;
  forward?: ForwardReference;
  text: string;
  recipients: readonly string[];
  explicitRecipientIds?: readonly string[];
  /** In the owner's DM with their agent: the agent this row waits on and
   * revalidates. Publication tags it as the transport recipient, as the
   * relay layer tags an immediate DM send's agent partner; the owner's
   * mention evidence stays `explicitRecipientIds`. */
  dmAgent?: string;
  attachments: readonly UploadedAttachment[];
  references: readonly string[];
  picks: MentionPicks;
  /** The message's chips; publication signs them. */
  tokens?: readonly ComposerToken[];
};
export type SavedFollowUp = FollowUpMessage & {
  id: string;
  createdAt: number;
  sending?: true;
};
export type FollowUpHandoff = {
  id: string;
  message?: string;
  recipients: readonly string[];
  complete?: true;
  owner?: string;
  /**
   * Earlier hand-offs, still in live windows, that a Send now went past.
   * Later automatic rows wait for them too. Older readers ignore this.
   */
  after?: readonly FollowUpHandoff[];
};
/**
 * A chat's saved pause. `seq` counts every intent saved under the chat lock;
 * `lastStopSeq` is the latest Stop's; `generation` moves on each time the
 * chat's queue empties.
 */
export type FollowUpPauseState = Readonly<{
  seq: number;
  paused: boolean;
  lastStopSeq: number;
  generation: number;
}>;
const NO_PAUSE: FollowUpPauseState = {
  seq: 0,
  paused: false,
  lastStopSeq: 0,
  generation: 0,
};
/** `pauseState` found no saved record for the chat. */
export const pauseUnsaved = (state: FollowUpPauseState) => state === NO_PAUSE;
const prefix = "follow-up:";
/** The agents a queued row waits on: its mentions, plus a DM's agent. The
 * viewer never answers a turn, so a self-mention is never a target. */
export const followUpTargets = (
  message: Pick<FollowUpMessage, "recipients" | "dmAgent">,
  viewer?: string,
): readonly string[] => {
  const targets =
    message.dmAgent && !message.recipients.includes(message.dmAgent)
      ? [...message.recipients, message.dmAgent]
      : message.recipients;
  return viewer && targets.includes(viewer)
    ? targets.filter((key) => key !== viewer)
    : targets;
};
export const followUpRecovery = (id: string) => ({
  key: prefix + id,
  value: id,
});

/** Separate view records avoid overwriting another conversation/window's queue. */
export function followUpStorage(scope: string) {
  const key = (id: string) => prefix + id;
  /** A saved true/false decision. A failed or garbled read is not "no decision". */
  function readDecision(name: string): boolean {
    const revision = viewRevision(scope, name);
    if (revision === null) return false;
    const flag = revision?.trim();
    if (flag === "true") return true;
    if (flag === "false") return false;
    throw new Error("Queued message storage is unavailable. Try again.");
  }
  let owner: Promise<string> | undefined;
  return {
    owner() {
      if (!navigator.locks) throw new Error("Window ownership is unavailable.");
      owner ??= new Promise<string>((resolve, reject) => {
        const name = `buzz-follow-up-window:${crypto.randomUUID()}`;
        void navigator.locks
          .request(name, () => {
            resolve(name);
            // The browser releases this liveness lock when the document closes.
            return new Promise<void>(() => {});
          })
          .catch(reject);
      });
      return owner;
    },
    async isLive(handoff: FollowUpHandoff) {
      // Older markers have no owner evidence; explicit dismissal still retires them.
      if (!handoff.owner || !navigator.locks?.query) return true;
      return (
        (await navigator.locks.query()).held?.some(
          (lock) => lock.name === handoff.owner,
        ) ?? true
      );
    },
    retire(channelId: string) {
      clearView(scope, `follow-up-handoff:${channelId}`);
    },
    load(): SavedFollowUp[] {
      const records: SavedFollowUp[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const storageKey = localStorage.key(i);
        if (!storageKey?.startsWith("buzz-view.v1:")) continue;
        let pair: unknown;
        try {
          pair = JSON.parse(storageKey.slice("buzz-view.v1:".length));
        } catch {
          continue;
        }
        if (
          !Array.isArray(pair) ||
          pair[0] !== scope ||
          typeof pair[1] !== "string" ||
          !pair[1].startsWith(prefix)
        )
          continue;
        const value = readView<unknown>(scope, pair[1], null);
        if (!valid(value) || pair[1] !== key(value.id))
          throw new Error(
            "A saved queued message could not be read. Its saved copy has been kept.",
          );
        records.push(value);
      }
      return records.sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );
    },
    has(id: string) {
      const revision = viewRevision(scope, key(id));
      if (revision === undefined)
        throw new Error("Queued message storage is unavailable. Try again.");
      return revision !== null;
    },
    sending(id: string, sending: boolean) {
      const saved = readView<unknown>(scope, key(id), null);
      if (!valid(saved))
        throw new Error("The saved queued message is unavailable.");
      if (
        !writeView(scope, key(id), { ...saved, sending: sending || undefined })
      )
        throw new Error("Could not save queued message delivery. Try again.");
    },
    /** Where a row stands, from a single read of its record. Only a missing
     * record is absent: one this build can't decode is still there. */
    state(id: string): "absent" | "queued" | "sending" | "unreadable" {
      // One read: a failed read throws instead of looking like no row.
      const revision = viewRevision(scope, key(id));
      if (revision === undefined)
        throw new Error("Queued message storage is unavailable. Try again.");
      if (revision === null) return "absent";
      let saved: unknown;
      try {
        saved = JSON.parse(revision);
      } catch {
        return "unreadable";
      }
      if (!valid(saved) || saved.id !== id) return "unreadable";
      return saved.sending === true ? "sending" : "queued";
    },
    /** A row this build can't read may already be handed off, so it counts
     * as sending; a failed read throws rather than saying "not sending". */
    isSending(id: string) {
      const state = this.state(id);
      return state === "sending" || state === "unreadable";
    },
    save(value: SavedFollowUp) {
      if (!writeView(scope, key(value.id), value))
        throw new Error(
          "Could not save the queued message. Your draft has been kept.",
        );
    },
    remove(id: string) {
      clearView(scope, key(id));
      clearView(scope, `follow-up-held:${id}`);
      clearView(scope, `follow-up-removed:${id}`);
    },
    /**
     * Drops a row for a saved Remove and records that a Remove ended it,
     * apart from the request, which a later click can save again. A window
     * whose Remove waits for the lock reads the record to know the removal
     * was its own, then clears it. The record is best-effort: with storage
     * full the row still goes, and that window then reports it as gone
     * rather than as its own Remove, which never hides an outcome.
     */
    removeRequested(id: string) {
      writeView(scope, `follow-up-honored:${id}`, true);
      clearView(scope, key(id));
      clearView(scope, `follow-up-held:${id}`);
      clearView(scope, `follow-up-removed:${id}`);
    },
    /** Whether a saved Remove, not a send or cleanup, ended the row. */
    honored(id: string) {
      return readView<unknown>(scope, `follow-up-honored:${id}`, null) === true;
    },
    clearHonored(id: string) {
      clearView(scope, `follow-up-honored:${id}`);
    },
    /**
     * A Remove click, saved before it waits for the row's lock. The window
     * holding the lock reads it at its final publication guard and drops the
     * row instead of sending it.
     */
    requestRemoval(id: string) {
      if (!writeView(scope, `follow-up-removed:${id}`, true))
        throw new Error("Could not remove the queued message. Try again.");
    },
    removalRequested(id: string) {
      return readDecision(`follow-up-removed:${id}`);
    },
    clearRemoval(id: string) {
      clearView(scope, `follow-up-removed:${id}`);
    },
    /** A row behind an unresolved hand-off waits for its own Send, across restarts. */
    held(id: string) {
      return readDecision(`follow-up-held:${id}`);
    },
    hold(id: string) {
      if (!writeView(scope, `follow-up-held:${id}`, true))
        throw new Error("Could not save the hold on a queued message.");
    },
    handoff(channelId: string): FollowUpHandoff | null {
      const name = `follow-up-handoff:${channelId}`;
      const revision = viewRevision(scope, name);
      if (revision === null) return null;
      const value = readView<unknown>(scope, name, null);
      if (
        revision === undefined ||
        !handoffRecord(value) ||
        (value.after !== undefined &&
          (!Array.isArray(value.after) ||
            !value.after.every(
              (earlier: unknown) =>
                handoffRecord(earlier) && earlier.after === undefined,
            )))
      )
        throw new Error("Queued message ordering is unavailable. Try again.");
      return value;
    },
    /**
     * The chat's pause record. Every change is written under the chat lock
     * and takes the next `seq`, so the lock orders all pause intents.
     */
    pauseState(channelId: string): FollowUpPauseState {
      const name = `follow-up-pause:${channelId}`;
      const revision = viewRevision(scope, name);
      if (revision === null) return NO_PAUSE;
      const value = readView<unknown>(scope, name, null);
      if (revision === undefined || !pauseState(value))
        throw new Error("The queue pause is unavailable. Try again.");
      return value;
    },
    /** Call only under the chat lock. */
    savePauseState(channelId: string, state: FollowUpPauseState) {
      if (!writeView(scope, `follow-up-pause:${channelId}`, state))
        throw new Error("Could not save the queue pause.");
    },
    claim(channelId: string, handoff: FollowUpHandoff) {
      if (!writeView(scope, `follow-up-handoff:${channelId}`, handoff))
        throw new Error("Could not save queued message ordering. Try again.");
    },
    async lockChat<T>(channelId: string, run: () => Promise<T>) {
      if (!navigator.locks)
        throw new Error(
          "This browser cannot safely send saved queued messages.",
        );
      return navigator.locks.request(
        `buzz-follow-up-chat:${scope}:${channelId}`,
        run,
      );
    },
    async lock<T>(id: string, run: () => Promise<T>) {
      if (!navigator.locks)
        throw new Error(
          "This browser cannot safely send saved queued messages. Use a current browser.",
        );
      return navigator.locks.request(`buzz-follow-up:${scope}:${id}`, run);
    },
  };
}

function pauseState(value: unknown): value is FollowUpPauseState {
  if (!value || typeof value !== "object") return false;
  const v = value as FollowUpPauseState;
  // Not negative, which is the queue's own "no pause seen" sentinel, and
  // short of the largest safe integer, so the next write can add one.
  const counter = (n: unknown) =>
    Number.isSafeInteger(n) &&
    (n as number) >= 0 &&
    (n as number) < Number.MAX_SAFE_INTEGER;
  return (
    counter(v.seq) &&
    typeof v.paused === "boolean" &&
    counter(v.lastStopSeq) &&
    counter(v.generation) &&
    v.lastStopSeq <= v.seq
  );
}
function handoffRecord(value: unknown): value is FollowUpHandoff {
  if (!value || typeof value !== "object") return false;
  const v = value as FollowUpHandoff;
  return (
    typeof v.id === "string" &&
    strings(v.recipients) &&
    (v.message === undefined || typeof v.message === "string") &&
    // The owner is a Web Lock name this window will request, so it must be
    // one of the window locks it names. Older builds saved none.
    (v.owner === undefined ||
      (typeof v.owner === "string" &&
        v.owner.startsWith("buzz-follow-up-window:"))) &&
    (v.complete === undefined || v.complete === true)
  );
}

function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}
function valid(value: unknown): value is SavedFollowUp {
  if (!value || typeof value !== "object") return false;
  const v = value as SavedFollowUp;
  // Malformed chips stay in storage; this build cannot send them.
  try {
    if (v.tokens !== undefined) {
      if (!Array.isArray(v.tokens)) return false;
      messageTokenTags(v.tokens);
    }
  } catch {
    return false;
  }
  return (
    typeof v.id === "string" &&
    typeof v.channelId === "string" &&
    typeof v.text === "string" &&
    (v.forward === undefined || !!forwardReference(v.forward)) &&
    (v.sending === undefined || v.sending === true) &&
    Number.isFinite(v.createdAt) &&
    strings(v.recipients) &&
    (v.explicitRecipientIds === undefined ||
      (strings(v.explicitRecipientIds) &&
        v.explicitRecipientIds.length <= 32 &&
        v.explicitRecipientIds.every((id) => v.recipients.includes(id)))) &&
    (v.dmAgent === undefined ||
      (typeof v.dmAgent === "string" && /^[0-9a-f]{64}$/.test(v.dmAgent))) &&
    strings(v.references) &&
    Array.isArray(v.attachments) &&
    v.attachments.every(isUploadedAttachment) &&
    !!v.picks &&
    typeof v.picks === "object" &&
    !Array.isArray(v.picks) &&
    Object.values(v.picks).every(
      (pick) =>
        pick &&
        (pick.model === undefined || typeof pick.model === "string") &&
        (pick.effort === undefined || typeof pick.effort === "string"),
    )
  );
}
