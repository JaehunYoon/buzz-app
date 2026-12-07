import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
import type { EventData } from "../relay/events";
import type { Outbox, OutgoingEvent } from "../relay/outbox";
import type { ChannelDetailsCapability } from "../relay/channel-details";
import type { RelaySession } from "../relay/session";
import { validChannelLabel } from "../relay/channel-labels";
import { eligibleSolo, ownSolo } from "../solo/labels";
import { readDefaultLifetime } from "../solo/default-lifetime";
import { readView, writeView } from "../../shared/view-state";
import { messageCopyLink } from "./message-copy";
import type { ComposerToken } from "./composer-token";
import type { RunPick } from "../relay/messages";
import { signMessageTokens } from "./message-tokens";
import { recordSoloAskDelivery, soloAskDelivery } from "./solo-ask-delivery";
import type { SoloAskHandoff } from "../conversation/contracts";
import type { HeldQuestion, PreparedEvent } from "./kept-questions";
import type { FollowUpMessage } from "./follow-up-storage";

/** A question for an agent that can't reply where it was written (Viewing
 * only, or not in the channel), asked in your Solo chat with it instead. */
export type SoloAsk = {
  agent: {
    pubkey: string;
    name: string;
    /** The viewer owns it (its signed profile says so), so the new chat makes
     * it an Admin, as any Solo chat the viewer starts with it does. */
    own?: boolean | undefined;
  };
  question: string;
  /** The message exactly as it is sent, with the link to where it came from,
   * for a question Buzz kept already worded (see `HeldQuestion.text`). Left
   * out, it is made from `question` and where it came from. */
  message?: string | undefined;
  channelId: string;
  channelName: string;
  threadRootId?: string | undefined;
  /** The message in that thread the question was aimed at ("Replying to …"),
   * when it is not the thread's root. The question links to it. */
  replyParentId?: string | undefined;
  /** The question's chips, signed with it as an ordinary send signs them. */
  tokens?: readonly ComposerToken[] | undefined;
  /** The model and effort chosen for the agent's run, sent as an ordinary
   * send sends them. */
  pick?: RunPick | undefined;
};

/** Lowercase words joined by single hyphens, with no `#`, spaces or marks. */
function slug(value: string, fallback: string, limit: number) {
  const words = value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, limit)
    .replace(/^-+|-+$/g, "");
  return words || fallback;
}

/** The chat's name, following channel naming: `<channel>-ask-<agent>`,
 * e.g. `buzz-team-ask-bestie`. Only a label: asks find the chat by its agent
 * and source channel, so a rename or two agents with one name don't matter. */
export function soloAskName(channelName: string, agentName: string) {
  return `${slug(channelName, "channel", 56)}-ask-${slug(agentName, "agent", 56)}`;
}

/** The chat's About line, with a link to the source channel. */
export function soloAskAbout(
  ask: Pick<SoloAsk, "agent" | "channelId" | "channelName">,
) {
  return `Questions for ${ask.agent.name} from #${ask.channelName}: ${channelLink(ask.channelId)}`;
}

const channelLink = (id: string) => `buzz://channel/${encodeURIComponent(id)}`;

/** The source channel, recorded on the chat itself so any device finds it. */
const askLabel = (channelId: string) => {
  const label = `buzz.ask:${channelId}`;
  return validChannelLabel(label) ? label : undefined;
};
/** A source channel id a label can't hold is remembered on this device only
 * (for the account and community: the view scope). */
const askKey = (agent: string, channelId: string) =>
  `solo:ask:${agent}:${channelId}`;

/** Only you and `agent` can read it: confirmed private, or still starting
 * on this device (always private), with no one else in it. Sharing a Solo
 * chat keeps its labels, so a shared one is left for a new chat. */
function privateWith(chat: ChannelSummary, viewer: string, agent: string) {
  const members = chat.members ?? [];
  return (
    (chat.pending ||
      (chat.visibility === "private" &&
        !chat.metadataCached &&
        !chat.cached)) &&
    members.length === 2 &&
    members.includes(viewer) &&
    members.includes(agent) &&
    // A Viewing-only agent there could read the question but never answer.
    !chat.guests?.includes(agent)
  );
}

/** Why `chat` can no longer take a question of `agent`'s asks, or nothing when
 * it still can: it must stay private to the viewer and the agent, who must be
 * able to post in it. Checked right before the question is published, not only
 * when the chat was chosen, since a question can wait in a queue, and a roster
 * can change, in between. */
export function soloAskBlocked(
  session: Pick<RelaySession, "viewer"> &
    Partial<Pick<RelaySession, "outbox" | "channelDetails">>,
  chat: ChannelSummary,
  agent: string,
): string | undefined {
  const viewer = session.viewer;
  if (!viewer) return "Solo chats are unavailable right now.";
  if (chat.guests?.includes(agent))
    return "The agent can no longer reply in this Solo chat, so the question wasn’t sent.";
  if (!chat.pending && (chat.cached || chat.metadataCached))
    return "Buzz can’t confirm yet that this Solo chat is still private to you and the agent. Try again in a moment.";
  if (
    !privateWith(chat, viewer, agent) ||
    audienceChanging(session.outbox, chat.id) ||
    detailsUnsettled(session.channelDetails, chat.id)
  )
    return "This Solo chat is no longer private to you and the agent, so the question wasn’t sent.";
  return undefined;
}

/** Commands that change who can read a chat: members added or removed, or its
 * metadata (visibility) edited. */
const AUDIENCE_KINDS: readonly number[] = [9000, 9001, 9002];

/** A command this device has queued that may change who can read `chat` has
 * not landed yet, so the roster read from the relay no longer says who will
 * read what is sent next, and the question would go out behind it. */
function audienceChanging(
  outbox: Pick<Outbox, "snapshot"> | undefined,
  chat: string,
) {
  return !!outbox
    ?.snapshot()
    .some(
      (item) =>
        AUDIENCE_KINDS.includes(item.event.kind) &&
        item.event.tags.some(([name, value]) => name === "h" && value === chat),
    );
}

/** A General access (or other details) change to `chat` that this device
 * published directly, not through the outbox, has not settled: still being
 * signed and sent, or sent with no answer yet. The channel summary can keep
 * saying Private until it does, though the chat may be opening to others. */
function detailsUnsettled(
  details: Pick<ChannelDetailsCapability, "snapshot"> | undefined,
  chat: string,
) {
  return !!details?.snapshot(chat);
}

/** What every delivery of a Solo ask waits for, given to `messages.send`: the
 * chat's roster and visibility are read from the relay, and the question goes
 * only if it is still private to the viewer and `agent`, whenever it is
 * dispatched: after signing, on reconnect, on Retry. The synchronous `active`
 * check repeats it from what this device holds right before the transport,
 * which catches a change that arrives while a delivery waits for a slot.
 * Restored after a reload, the entry has neither, and Retry refuses it. */
export function soloAskHeld(
  session: Pick<
    RelaySession,
    "channels" | "channelWrites" | "viewer" | "scope"
  > &
    Partial<Pick<RelaySession, "outbox" | "channelDetails">>,
  channelId: string,
  agent: string,
) {
  const blocked = (chat: ChannelSummary | undefined) =>
    chat
      ? soloAskBlocked(session, chat, agent)
      : "This Solo chat is no longer available, so the question wasn’t sent.";
  return {
    async hold() {
      const chat = await session.channelWrites.refreshMembership(channelId);
      const reason = blocked(chat);
      if (reason) throw new Error(reason);
    },
    active: () =>
      !blocked(
        session.channels.list().channels.find((item) => item.id === channelId),
      ),
    /** Buzz's record that it made this event, saved before the Outbox can
     * save or send it, which is what `soloAskRetry` looks for. When it can't
     * be saved the event is never queued. */
    prepared: {
      before(event: { id: string }) {
        if (
          !recordSoloAskDelivery(
            session.scope,
            session.viewer,
            event.id,
            channelId,
            agent,
          )
        )
          throw new Error(
            "Couldn’t save this question on this device, so it wasn’t sent.",
          );
      },
    },
  };
}

/** Retries the Solo question the Outbox holds as `eventId`: the same event, never a
 * new one. A saved entry's privacy guard is lost with the page that made it,
 * so it is made again from the chat and agent the question was sent to, and
 * the chat is read as it is now before anything is attempted; each delivery
 * then checks it again, as the first did. Throws, retrying nothing, when the
 * chat is no longer private to the viewer and the agent. */
export function retrySoloAsk(
  session: Pick<
    RelaySession,
    "channels" | "channelWrites" | "viewer" | "scope"
  > &
    Partial<Pick<RelaySession, "outbox" | "channelDetails">>,
  chat: string,
  agent: string,
  eventId: string,
) {
  const outbox = session.outbox;
  if (!outbox) throw new Error("Message delivery is unavailable.");
  const summary = session.channels
    .list()
    .channels.find((item) => item.id === chat);
  const reason = summary
    ? soloAskBlocked(session, summary, agent)
    : "This Solo chat is no longer available, so the question wasn’t sent.";
  if (reason) throw new Error(reason);
  const guard = soloAskHeld(session, chat, agent);
  outbox.retry(eventId, guard.active, guard.hold);
}

/** The chat and agent a saved Solo question names, read from the saved event
 * itself: its chat tag and its one mention. Undefined for anything else. */
export function soloAskTarget(entry: {
  event: { kind: number; tags: readonly (readonly string[])[] };
}) {
  if (entry.event.kind !== 9) return undefined;
  const chats = entry.event.tags.filter(([name]) => name === "h");
  const agents = entry.event.tags.filter(([name]) => name === "p");
  const chat = chats[0]?.[1];
  const agent = agents[0]?.[1];
  return chats.length === 1 && agents.length === 1 && chat && agent
    ? { chat, agent }
    : undefined;
}

/** The Retry for a held Outbox entry that Buzz itself sent as a Solo question
 * to one of the viewer's own Solo chats, or undefined for any other held
 * entry, which only its plugin may release. Buzz's own record of the send
 * (`soloAskDelivery`, saved when Buzz made the event) must match the entry's
 * event id, this account and community, and the chat and agent the event
 * names: an entry that only has a Solo question's shape, such as a plugin's
 * own held message to one agent in a private Solo chat, has no such record,
 * and a record that is missing, unreadable or another account's or community's
 * is none. The saved entry lost its privacy guard with the page that made it;
 * Retry makes it again from the event's chat and agent, reads the chat as it
 * is now, and resends the same signed event. It throws, sending nothing, when
 * the chat has gained a reader, or lost the agent. */
export function soloAskRetry(
  session: Pick<
    RelaySession,
    "channels" | "channelWrites" | "viewer" | "scope"
  > &
    Partial<Pick<RelaySession, "outbox" | "channelDetails">>,
  entry: {
    event: { id: string; kind: number; tags: readonly (readonly string[])[] };
  },
): (() => void) | undefined {
  const target = soloAskTarget(entry);
  const sent = target
    ? soloAskDelivery(session.scope, session.viewer, entry.event.id)
    : undefined;
  const chat = target
    ? session.channels.list().channels.find((item) => item.id === target.chat)
    : undefined;
  if (
    !target ||
    sent?.chat !== target.chat ||
    sent.agent !== target.agent ||
    !chat ||
    !eligibleSolo(chat, session.viewer) ||
    !ownSolo(chat, session.viewer)
  )
    return undefined;
  return () => retrySoloAsk(session, target.chat, target.agent, entry.event.id);
}

/** Your Solo chat with `agent` for asks from `channelId`: one you started,
 * still open and private to the two of you, that records this source
 * channel. */
export function soloAskChat(
  session: Pick<RelaySession, "channels" | "viewer" | "scope"> &
    Partial<Pick<RelaySession, "outbox" | "channelDetails">>,
  agent: string,
  channelId: string,
): ChannelSummary | undefined {
  const viewer = session.viewer;
  if (!viewer) return;
  const label = askLabel(channelId);
  const saved = label
    ? undefined
    : readView<unknown>(session.scope, askKey(agent, channelId), null);
  return session.channels
    .list()
    .channels.filter(
      (chat) =>
        eligibleSolo(chat, viewer) &&
        ownSolo(chat, viewer) &&
        privateWith(chat, viewer, agent) &&
        !audienceChanging(session.outbox, chat.id) &&
        !detailsUnsettled(session.channelDetails, chat.id) &&
        (label ? !!chat.labels?.includes(label) : chat.id === saved),
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
}

/** `soloAskChat`, once the relay has confirmed who can read the chat it
 * finds: its roster and visibility are read fresh, as this device's copy may
 * be older. A chat that no longer qualifies gives way to the next, which is
 * read in turn, so the chat a question is finally sent to is never one that
 * only looked private. Nothing qualifying leaves a new chat to be made. A chat
 * still starting is left for `askInSolo`, which asks to wait. Throws when a
 * read fails, so nothing is asked on a guess. */
export async function refreshedSoloAskChat(
  session: Pick<RelaySession, "channels" | "viewer" | "scope"> &
    Pick<RelaySession, "channelWrites"> &
    Partial<Pick<RelaySession, "outbox" | "channelDetails">>,
  agent: string,
  channelId: string,
  signal?: AbortSignal,
): Promise<ChannelSummary | undefined> {
  const refreshed = new Set<string>();
  for (;;) {
    const chat = soloAskChat(session, agent, channelId);
    if (
      !chat ||
      refreshed.has(chat.id) ||
      session.channelWrites.starting(chat.id)
    )
      return chat;
    refreshed.add(chat.id);
    await session.channelWrites.refreshMembership(chat.id);
    signal?.throwIfAborted();
  }
}

/** The ask's message: the question, then where it came from. The link renders
 * as the channel or message it names, so the name isn't repeated. */
export function soloAskMessage(
  ask: SoloAsk,
  scope: string,
): string | undefined {
  // A reply target other than the root is the message that was meant.
  const aimed =
    ask.threadRootId && ask.replyParentId !== ask.threadRootId
      ? ask.replyParentId
      : undefined;
  const link = ask.threadRootId
    ? messageCopyLink(
        {
          id: aimed ?? ask.threadRootId,
          channelId: ask.channelId,
          threadRootId: ask.threadRootId,
        } as ChannelMessage,
        scope,
      )
    : channelLink(ask.channelId);
  if (!link) return;
  return `${ask.question}\n\n(${
    aimed
      ? `Asked about ${link}, in a thread you can’t reply in.`
      : ask.threadRootId
        ? `Asked from a thread you can’t reply in: ${link}`
        : `Asked from ${link}, where you can’t reply.`
  })`;
}

/** What became of a question once its chat existed. Only `delivered` means
 * the relay took it. `refused`: the relay said no. `not-sent`: it never left
 * this device, or the relay asked it to wait. `unconfirmed`: it may or may
 * not have arrived. The last three leave the question in the outbox, where
 * Retry resends the same signed event, so it can't arrive twice. `dismissed`:
 * it was discarded from the outbox before the relay took it, so it is gone and
 * was never delivered. `held`: a send gate kept it, and owns what becomes of
 * it. */
export type QuestionOutcome =
  | { status: "delivered" }
  | { status: "held" }
  | { status: "dismissed" }
  | { status: "refused" | "not-sent" | "unconfirmed"; reason: string };

/** Settles with the first outcome the outbox reaches for the event `id`, once
 * it was sent: the relay accepting it, refusing it, or the attempt ending
 * without an answer. While the outbox is still delivering it, nothing is
 * known. An event the outbox no longer holds was confirmed, unless it was
 * discarded: `dismissed()` returns the entry as it was when the user removed
 * it, which may have happened before this was called. When `closed` aborts
 * (the connection that holds the outbox is closed or replaced) with no answer
 * yet, the question is `unconfirmed`: the closed outbox tells no one more, so
 * waiting on it would never end, and "delivered" would be a guess. Its entry
 * stays in the Outbox, where the next connection restores it and Retry sends
 * the same event. */
export function questionOutcome(
  outbox: Pick<Outbox, "snapshot" | "subscribe"> | undefined,
  id: string,
  dismissed?: () => OutgoingEvent | undefined,
  closed?: AbortSignal,
): Promise<QuestionOutcome> {
  if (!outbox)
    return Promise.resolve({
      status: "unconfirmed",
      reason: "This connection can’t report whether the question arrived.",
    });
  return new Promise((resolve) => {
    let stop: (() => void) | undefined;
    let settled = false;
    let rechecked = false;
    const finish = (outcome: QuestionOutcome) => {
      settled = true;
      stop?.();
      closed?.removeEventListener("abort", close);
      resolve(outcome);
    };
    const close = () => {
      if (settled) return;
      // What the outbox held when it closed still counts: a question it had
      // already settled is read as it was.
      inspect();
      if (!settled)
        finish({
          status: "unconfirmed",
          reason:
            "The connection closed before the relay confirmed the question. It’s still in the Outbox of your Solo chat, where Retry sends the same one.",
        });
    };
    const inspect = () => {
      if (settled) return;
      const found = outbox.snapshot().find((entry) => entry.event.id === id);
      // The outbox tells its listeners an entry is gone before it says the
      // user removed it. Look once more after that has been said, so a
      // discarded question is not read as delivered.
      if (!found && dismissed && !dismissed() && !rechecked) {
        rechecked = true;
        void Promise.resolve().then(inspect);
        return;
      }
      // Gone from the outbox is confirmed delivery only if the user didn't
      // remove it; a removed entry counts by what was known when it went.
      const gone = found ? undefined : dismissed?.();
      const item = found ?? gone;
      const reason = item?.error ?? "The question wasn’t delivered.";
      const outcome: QuestionOutcome | undefined =
        item?.delivery === "accepted" || item?.delivery === "seen"
          ? { status: "delivered" }
          : !item
            ? { status: "delivered" }
            : gone
              ? { status: "dismissed" }
              : item.delivery === "unknown"
                ? { status: "unconfirmed", reason }
                : item.delivery === "failed"
                  ? { status: item.refused ? "refused" : "not-sent", reason }
                  : undefined;
      if (!outcome) return;
      finish(outcome);
    };
    stop = outbox.subscribe(inspect);
    inspect();
    if (settled) return;
    if (closed?.aborted) close();
    else closed?.addEventListener("abort", close, { once: true });
  });
}

/** Why a question left the queue without being sent: the user removed it, or
 * its chat went away. */
export type AskRemoval = "removed" | "unavailable";

/** Hands a question for a Solo chat that already exists to that chat's
 * follow-up queue, as an ordinary send to it goes. It returns the id of the
 * question it published at once, or nothing when the queue holds it behind an
 * agent still working there or follow-ups queued earlier; `onSend` then hears
 * its id once the queue publishes it, and `onRemove` hears that the queue let
 * it go unsent. */
export type AskQueue = (
  message: FollowUpMessage,
  onSend: (id: string) => void,
  onRemove: (why: AskRemoval) => void,
) => string | undefined;

/** The question of a new chat was never sent, though the chat was made: a send
 * gate refused it, or the send failed. Nothing of it reached the relay, so the
 * draft it came from can take it back. `message` says why. */
export class QuestionNotSent extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuestionNotSent";
  }
}

/** The question of a new chat was taken back before it was sent: put back in
 * a draft or discarded, from another window or after a restart. Nothing of it
 * is sent, and nothing is left to give back. */
export class QuestionTakenBack extends Error {
  constructor() {
    super("The question was taken back before it was sent.");
    this.name = "QuestionTakenBack";
  }
}

/** Where a question waits, kept on this device, while it exists only in
 * memory: for a new chat until the relay has made it, and for a queued ask
 * until the queue publishes it. */
export type QuestionCustody = {
  /** Saves the question durably, before anything is made, queued or sent.
   * Throws when it can't be saved, so nothing is asked and the draft stays. */
  keep(): void;
  /** Takes the question out of keeping, just before it is handed on. False
   * when it was taken back meanwhile: send nothing, and there is nothing to
   * give back. Throws when this device can't release it (its storage
   * failed): send nothing, and the question stays kept, where it can be
   * copied or put back. */
  claim(): boolean;
  /** Runs `run` exclusively with another window's Put back or Discard of this
   * question, as `claim` must run when nothing else holds that exclusion. */
  exclusive?<T>(run: () => T): Promise<T>;
  /** Marks the kept question as taken by a plugin's send gate, saving it
   * durably with everything needed to send it, before that plugin is told
   * of it, and returns what was saved, handle included. Throws
   * `QuestionTakenBack` when it was taken back meanwhile, and another error
   * when it can't be saved: then the plugin is not asked. A later `keep` or
   * `claim` ends it, which is how a plugin that passes loses it. */
  hold(held: Omit<HeldQuestion, "handle" | "at">): HeldQuestion;
  /** Ends a gate's hold of the question for good: the question is this page's
   * own again, and the handle it was given is revoked, as saved on this device
   * (not only in this page's memory). False when that can't be saved: the gate
   * may still hold a good handle, so the question stays held by it. */
  revoke(): boolean;
  /** For a question Buzz sends itself from its kept copy, with no queue: called
   * with the event just made, after Buzz's record of sending it is saved and
   * before the Outbox can save or send it. It saves the event on the kept
   * question, durably and read back, so every later look, in this window or
   * another, finds that one delivery. Throws when that can't be saved: then
   * nothing is queued. */
  prepared?(event: PreparedEvent): void;
};

/** A send gate that takes Solo questions (see `SendGate.soloAsks`), in the
 * order gates are asked: the plugin it belongs to, and its answer for the
 * handoff it is shown. */
export type AskGateEntry = Readonly<{
  plugin: string;
  name: string;
  hold(handoff: SoloAskHandoff): boolean | Readonly<{ refuse: string }>;
}>;
export type AskGate = readonly AskGateEntry[];

/**
 * Asks `ask.agent` in your Solo chat with it for this channel: the one an
 * earlier ask from here started, or a new one when that chat is gone,
 * archived, or no longer private to you and the agent. Each chat is one
 * conversation, so later asks from the same channel continue it. Returns the
 * chat's id and `ready`, which rejects with `ChatNotStarted` when the relay
 * never made the chat. Throws, without creating or sending, when nothing can
 * be asked.
 *
 * For a chat that exists the question is sent (or queued) at once. For a new
 * chat nothing is asked or sent until the relay has made it: `delivery()`
 * then settles with the question's own outcome, and rejects with
 * `ChatNotStarted` when the chat was refused, or `QuestionNotSent` when the
 * gate refused the question or it could not be sent, in which case the
 * confirmed chat stays, empty, for the next ask to continue. Either way the
 * gate was never shown a question for a chat that does not exist.
 *
 * `gate` is asked about the question in turn, with a handoff that is only an
 * opaque handle: never a message, and nothing of the question, its chat or
 * its agent, so what it is shown can't be published or read. A refusal
 * sends nothing. When one keeps the question, nothing is sent from here: the
 * question stays on this device, held for that plugin, which sends it later
 * by releasing the handle, into the chat made for it.
 */
export function askInSolo(
  session: Pick<
    RelaySession,
    "channels" | "channelWrites" | "messages" | "outbox" | "viewer" | "scope"
  > &
    Partial<Pick<RelaySession, "channelDetails" | "lifetimeSignal">>,
  ask: SoloAsk,
  gate?: AskGate,
  /** An ask in a chat that already exists goes through this when given, so it
   * keeps its place among the follow-ups queued there. */
  queue?: AskQueue,
  /** For a question that is not sent at once: a new chat, or the queue. */
  custody?: QuestionCustody,
  /** The chat the caller has read from the relay just now (see
   * `refreshedSoloAskChat`), or null when none qualified. The question goes
   * only there, or to a new chat; no other chat is looked for, since one
   * that was not read may be shared. Left out, the chat is looked for here
   * from what this device holds. */
  destination?: ChannelSummary | null,
  /** Refuse, creating and sending nothing, when `destination` is not the chat
   * the question can go to, instead of making a new chat. For a question that
   * belongs to one chat already. */
  onlyThere?: boolean,
): {
  channelId: string;
  reused: boolean;
  /** The queue holds the question behind earlier work in the chat: it is not
   * sent yet. */
  queued: boolean;
  ready: Promise<void>;
  delivery: () => Promise<QuestionOutcome>;
} {
  if (!session.viewer || !session.channelWrites.available)
    throw new Error(
      "Solo chats are unavailable right now. Your draft is kept.",
    );
  const text = ask.message || soloAskMessage(ask, session.scope);
  if (!text)
    throw new Error("This thread can’t be linked yet. Your draft is kept.");
  const found = soloAskChat(session, ask.agent.pubkey, ask.channelId);
  const existing =
    destination === undefined
      ? found
      : // Still the best chat, and the one that was read.
        destination && found?.id === destination.id
        ? found
        : undefined;
  if (!existing && onlyThere)
    throw new Error(
      "This Solo chat is no longer private to you and the agent, so the question wasn’t sent.",
    );
  // A chat an earlier ask is still starting can still be refused, and a
  // refusal withdraws every question queued behind it; only the draft it
  // came from could take one back. So a later ask waits, its draft kept.
  if (existing && session.channelWrites.starting(existing.id))
    throw new Error(
      `Your Solo chat with ${ask.agent.name} is still starting. Ask again once it’s ready. Your draft is kept.`,
    );
  const channelId = existing?.id ?? crypto.randomUUID();
  const picks = ask.pick ? { [ask.agent.pubkey]: ask.pick } : {};
  const label = askLabel(ask.channelId);
  const key = askKey(ask.agent.pubkey, ask.channelId);
  const chatName = soloAskName(ask.channelName, ask.agent.name);
  const chatLifetime = readDefaultLifetime(session.scope);
  const chatOptions = {
    ...(label ? { labels: [label] } : {}),
    about: soloAskAbout(ask),
    // Any Solo chat the viewer starts makes an agent they own an Admin,
    // and holds its first message until that is done.
    ...(ask.agent.own ? { admins: [ask.agent.pubkey] } : {}),
  };
  // Everything that can stop the chat from starting (a full outbox, a closed
  // connection, a name the relay won't take) is checked before anything is
  // made or the gate is asked, so a failure throws with nothing handed over
  // and the draft kept. The question's admission is checked with it: with
  // room for the chat's create but not for the question, the chat would be
  // made and the question refused, leaving an empty chat beside an error.
  if (!existing)
    session.channelWrites.canStart(
      channelId,
      chatName,
      [ask.agent.pubkey],
      chatLifetime,
      true,
      chatOptions,
      [
        signMessageTokens(ask.tokens ?? [], () =>
          session.messages.sendInput(
            channelId,
            text,
            [ask.agent.pubkey],
            [],
            [],
            picks,
          ),
        ),
      ],
    );
  // Held on this device before anything is made: a question that exists only
  // in memory while its chat starts is lost if the page closes.
  if (!existing) custody?.keep();
  // A source channel id a label can't hold is saved before the chat starts.
  if (!existing && !label && !writeView(session.scope, key, channelId))
    throw new Error(
      "This chat couldn’t be saved on this device. Your draft is kept.",
    );
  // Gates that take Solo questions are asked about it one at a time. Each
  // gets its own handle, saved with the question on this device before the
  // gate hears of it, so a release can never come before there is something
  // to release. A gate that passes loses its handle.
  const gates = gate ?? [];
  const consult = () => {
    for (const entry of gates) {
      if (!custody)
        return { refuse: "This question couldn’t be saved on this device." };
      let held: HeldQuestion;
      try {
        held = custody.hold({
          gate: entry.plugin,
          gateName: entry.name,
          chat: channelId,
          agent: ask.agent.pubkey,
          text,
          ...(ask.tokens?.length ? { tokens: ask.tokens } : {}),
          picks,
        });
      } catch (error) {
        // The question couldn't be kept for it, or was taken back: nothing
        // is shown to this gate, or to any later one.
        if (error instanceof QuestionTakenBack) throw error;
        return {
          refuse: error instanceof Error ? error.message : "Not sent.",
        };
      }
      let answer: ReturnType<AskGateEntry["hold"]>;
      try {
        // Only the handle: the question, its chat and its agent stay in Buzz.
        answer = entry.hold(Object.freeze({ handle: held.handle }));
      } catch {
        // A plugin that throws has not taken the question. Its handle ends
        // first, for good, so it can never release the question later; the
        // next gate is asked only then. When that can't be saved, the
        // handle may still be good: the question stays held by this gate,
        // kept and visible for the person to take back, and no later gate
        // is asked.
        if (!custody.revoke()) return true;
        continue;
      }
      if (answer === true) return true;
      if (typeof answer === "object" && answer?.refuse?.trim())
        return { refuse: answer.refuse };
    }
    return undefined;
  };
  // Watched from the moment the question exists: a question the outbox no
  // longer holds would otherwise read as delivered.
  const follow = (question: string) => {
    let discarded: OutgoingEvent | undefined;
    const stop = session.outbox?.observeDismiss((item) => {
      if (item.event.id !== question) return;
      discarded = item;
      stop?.();
    });
    return () =>
      questionOutcome(
        session.outbox,
        question,
        () => discarded,
        session.lifetimeSignal,
      ).finally(() => stop?.());
  };
  // Every delivery of the question, its retries included, rechecks that the
  // chat is still private to you and the agent.
  const held = soloAskHeld(session, channelId, ask.agent.pubkey);
  const guard = custody?.prepared
    ? {
        ...held,
        prepared: {
          before(event: EventData) {
            held.prepared.before(event);
            custody.prepared?.({
              id: event.id,
              pubkey: event.pubkey,
              created_at: event.created_at,
              kind: event.kind,
              content: event.content,
              tags: event.tags.map((tag) => [...tag]),
            });
          },
        },
      }
    : held;
  const sendNow = () =>
    signMessageTokens(ask.tokens ?? [], () =>
      session.messages.send(
        channelId,
        text,
        [ask.agent.pubkey],
        [],
        undefined,
        [],
        picks,
        guard,
      ),
    );
  if (!existing) {
    // The chat lists at once. Only once the relay has made it is the gate
    // shown the question, so a plugin that keeps it is never left holding a
    // message for a chat that was refused, and a chat that was never made
    // costs nothing but the question going back to its draft. If the gate
    // then refuses, the confirmed chat stays, empty and private to the agent
    // and you: the next ask from this channel continues it.
    const { ready } = session.channelWrites.start(
      channelId,
      chatName,
      [ask.agent.pubkey],
      chatLifetime,
      // Named on purpose, so a first-message title never replaces it.
      true,
      undefined,
      chatOptions,
    );
    const delivered = ready.then(async (): Promise<QuestionOutcome> => {
      // Out of keeping only now, with the chat made: until then the draft's
      // other window, or a restart, can still take the question back. With
      // gates to ask, the question stays kept while they are, marked as held
      // by the one that takes it, and is taken out once none does.
      const claimOrThrow = (claim: () => boolean) => {
        let claimed: boolean;
        try {
          claimed = claim();
        } catch (error) {
          // Not released: nothing is sent, and it is still kept.
          throw new QuestionNotSent(
            error instanceof Error
              ? error.message
              : "Couldn’t take this question to send.",
          );
        }
        if (!claimed) throw new QuestionTakenBack();
      };
      // Exclusive with another window's Put back or Discard where the
      // composer can say so: one of the two has the question. Without that,
      // the claim runs at once, as before.
      const takeOut = (): void | Promise<void> => {
        if (!custody) return;
        const { exclusive } = custody;
        if (!exclusive) return claimOrThrow(() => custody.claim());
        return exclusive(() => custody.claim()).then(
          (claimed) => claimOrThrow(() => claimed),
          (error: unknown) =>
            claimOrThrow(() => {
              throw error;
            }),
        );
      };
      if (!gates.length) {
        const taking = takeOut();
        if (taking) await taking;
      }
      try {
        // With gates, asking them and taking the question out run as one
        // step, exclusive with another window's Put back, Discard or release
        // of it: the handle a gate is given is saved with the question, and
        // another window's release of that handle could otherwise queue it
        // before the claim here takes it out and sends it again. Under the
        // lock the release waits, and finds it gone, or held.
        const decide = () => {
          const answer = consult();
          if (answer !== true && custody) claimOrThrow(() => custody.claim());
          return answer;
        };
        const answer = !gates.length
          ? consult()
          : custody?.exclusive
            ? await custody.exclusive(decide)
            : decide();
        // A gate that keeps the question owns what becomes of it: it is kept
        // here, held for that plugin, which releases it into the confirmed
        // chat.
        if (answer === true) return { status: "held" };
        if (answer) throw new Error(answer.refuse);
        return await follow(sendNow())();
      } catch (error) {
        if (
          error instanceof QuestionNotSent ||
          error instanceof QuestionTakenBack
        )
          throw error;
        throw new QuestionNotSent(
          error instanceof Error ? error.message : "The question wasn’t sent.",
        );
      }
    });
    // The caller reads the outcome from `delivery()`.
    void delivered.catch(() => {});
    return {
      channelId,
      reused: false,
      queued: false,
      ready,
      delivery: () => delivered,
    };
  }
  // A chat that already exists was confirmed by an earlier ask, so the gate
  // sees the question now: a refusal throws, creating and sending nothing.
  // Kept first, so a gate that takes it has something durable to hold.
  if (gates.length) custody?.keep();
  const answer = consult();
  if (answer && answer !== true) throw new Error(answer.refuse);
  if (answer === true)
    return {
      channelId,
      reused: true,
      queued: false,
      ready: Promise.resolve(),
      delivery: () => Promise.resolve({ status: "held" }),
    };
  // No gate took it: it is no longer held, and goes on as any question does.
  if (gates.length && !queue && custody && !custody.claim())
    throw new QuestionTakenBack();
  // The chat may have follow-ups queued, or an agent still working: the
  // question joins that queue, behind them, as any send to the chat does.
  // What becomes of a question that waits: the queue publishes it, lets it
  // go unsent, or the connection it waits in is replaced first. The first of
  // these settles it.
  let settleLater:
    | ((end: { id: string } | { gone: AskRemoval | "replaced" }) => void)
    | undefined;
  const later = new Promise<{ id: string } | { gone: AskRemoval | "replaced" }>(
    (resolve) => (settleLater = resolve),
  );
  const lifetime = session.lifetimeSignal;
  if (queue && lifetime) {
    const replaced = () => settleLater?.({ gone: "replaced" });
    if (lifetime.aborted) replaced();
    else lifetime.addEventListener("abort", replaced, { once: true });
    void later.then(() => lifetime.removeEventListener("abort", replaced));
  }
  if (queue) custody?.keep();
  const question = queue
    ? queue(
        {
          channelId,
          text,
          recipients: [ask.agent.pubkey],
          attachments: [],
          references: [],
          picks,
          ...(ask.tokens?.length ? { tokens: ask.tokens } : {}),
          // The queue publishes it into this chat only while the chat is
          // still private to you and the agent.
          soloAsk: { agent: ask.agent.pubkey },
        },
        (id) => settleLater?.({ id }),
        (why) => settleLater?.({ gone: why }),
      )
    : sendNow();
  if (question === undefined)
    return {
      channelId,
      reused: true,
      queued: true,
      ready: Promise.resolve(),
      // Settles once the queue has published the question and the relay has
      // answered it. Removed from the queue first, it is gone: nothing was
      // sent and nothing is left to give back. Its chat going away, or the
      // connection being replaced, leaves it unsent, to give back.
      delivery: () =>
        later.then((end): Promise<QuestionOutcome> => {
          if ("id" in end) return follow(end.id)();
          if (end.gone === "removed")
            return Promise.resolve({ status: "dismissed" });
          return Promise.reject(
            new QuestionNotSent(
              end.gone === "replaced"
                ? "The connection was replaced first."
                : "Its Solo chat is no longer available.",
            ),
          );
        }),
    };
  const outcome = follow(question);
  return {
    channelId,
    reused: true,
    queued: false,
    ready: Promise.resolve(),
    delivery: () => outcome(),
  };
}
