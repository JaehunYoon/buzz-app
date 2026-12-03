import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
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
import type { OutgoingMessage } from "./outgoing-message";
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
 * was never delivered. */
export type QuestionOutcome =
  | { status: "delivered" }
  | { status: "dismissed" }
  | { status: "refused" | "not-sent" | "unconfirmed"; reason: string };

/** Settles with the first outcome the outbox reaches for the event `id`, once
 * it was sent: the relay accepting it, refusing it, or the attempt ending
 * without an answer. While the outbox is still delivering it, nothing is
 * known. An event the outbox no longer holds was confirmed, unless it was
 * discarded: `dismissed()` returns the entry as it was when the user removed
 * it, which may have happened before this was called. */
export function questionOutcome(
  outbox: Pick<Outbox, "snapshot" | "subscribe"> | undefined,
  id: string,
  dismissed?: () => OutgoingEvent | undefined,
): Promise<QuestionOutcome> {
  if (!outbox)
    return Promise.resolve({
      status: "unconfirmed",
      reason: "This connection can’t report whether the question arrived.",
    });
  return new Promise((resolve) => {
    let stop: (() => void) | undefined;
    let settled = false;
    const inspect = () => {
      if (settled) return;
      const found = outbox.snapshot().find((entry) => entry.event.id === id);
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
      settled = true;
      stop?.();
      resolve(outcome);
    };
    stop = outbox.subscribe(inspect);
    inspect();
  });
}

/** Hands a question for a Solo chat that already exists to that chat's
 * follow-up queue, as an ordinary send to it goes. It returns the id of the
 * question it published at once, or nothing when the queue holds it behind an
 * agent still working there or follow-ups queued earlier; `onSend` then hears
 * its id once the queue publishes it. */
export type AskQueue = (
  message: FollowUpMessage,
  onSend: (id: string) => void,
) => string | undefined;

/** What a send gate answers for a message: it keeps it, refuses it, or lets it
 * through (see `SendGate`). */
export type AskGate = (
  message: OutgoingMessage,
) => boolean | Readonly<{ refuse: string }>;

/**
 * Asks `ask.agent` in your Solo chat with it for this channel: the one an
 * earlier ask from here started, or a new one when that chat is gone,
 * archived, or no longer private to you and the agent. Each chat is one conversation, so
 * later asks from the same channel continue it. Returns the chat's id and
 * `ready`, which rejects with `ChatNotStarted` when the relay never made the
 * chat: then the chat and the question are withdrawn (see
 * `channelWrites.start`). The chat existing says nothing of the question, so
 * `delivery()` settles with the question's own outcome once the chat is ready
 * (rejecting as `ready` does). Throws, without creating or sending, when
 * nothing can be asked.
 *
 * `gate` sees the question as it would go out: addressed to the Solo chat it
 * is asked in (the chat's id is known before it exists), never to the source
 * channel, where nothing here may publish it. A refusal throws, creating
 * nothing. When it keeps the question (`held`), the chat is still made, so a
 * message the gate publishes later has somewhere to land, but nothing is sent.
 */
export function askInSolo(
  session: Pick<
    RelaySession,
    "channels" | "channelWrites" | "messages" | "outbox" | "viewer" | "scope"
  > &
    Partial<Pick<RelaySession, "channelDetails">>,
  ask: SoloAsk,
  gate?: AskGate,
  /** An ask in a chat that already exists goes through this when given, so it
   * keeps its place among the follow-ups queued there. */
  queue?: AskQueue,
): {
  channelId: string;
  reused: boolean;
  held: boolean;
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
  const text = soloAskMessage(ask, session.scope);
  if (!text)
    throw new Error("This thread can’t be linked yet. Your draft is kept.");
  const existing = soloAskChat(session, ask.agent.pubkey, ask.channelId);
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
  // A gate that keeps the question owns it for good: there is no taking it
  // back. So everything that can stop the chat from starting (a full outbox,
  // a closed connection, a name the relay won't take) is checked before the
  // gate is asked, and a failure throws with nothing handed over and the
  // draft kept.
  // The question goes out right behind the chat's create, so both are
  // admitted together or the ask stops here: with room for only one, the chat
  // would be made and the question refused, leaving an empty chat beside an
  // error and a kept draft.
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
  // A source channel id a label can't hold is saved before the chat starts.
  if (!existing && !label && !writeView(session.scope, key, channelId))
    throw new Error(
      "This chat couldn’t be saved on this device. Your draft is kept.",
    );
  const answer = gate?.({
    channelId,
    text,
    recipients: [ask.agent.pubkey],
    references: [],
    attachments: [],
    picks,
    ...(ask.tokens?.length ? { tokens: ask.tokens } : {}),
  });
  if (answer && answer !== true) {
    if (!existing && !label) writeView(session.scope, key, null);
    throw new Error(answer.refuse);
  }
  // A gate that keeps the question does not stop the chat: the private Solo
  // chat is still created (below) while the plugin holds the question, so a
  // message the gate publishes later has somewhere to land. Nothing is sent
  // from here. If the relay then refuses the chat, the chat is withdrawn and
  // the composer gives the question back to its draft (or keeps it beside
  // the draft), exactly as for an ordinary ask; a retry asks again.
  const held = answer === true;
  let ready = Promise.resolve();
  if (!existing) {
    // The chat lists at once and the question goes out behind its create.
    ({ ready } = session.channelWrites.start(
      channelId,
      chatName,
      [ask.agent.pubkey],
      chatLifetime,
      // Named on purpose, so a first-message title never replaces it.
      true,
      undefined,
      chatOptions,
    ));
  }
  if (held)
    return {
      channelId,
      reused: !!existing,
      held,
      queued: false,
      ready,
      delivery: () =>
        ready.then(() => ({ status: "delivered" }) as QuestionOutcome),
    };
  // Watched from the moment the question exists, not from when the chat is
  // ready: a question that fails while its chat is still starting can be
  // discarded before then, and a question the outbox no longer holds would
  // otherwise read as delivered.
  const follow = (question: string) => {
    let discarded: OutgoingEvent | undefined;
    const stop = session.outbox?.observeDismiss((item) => {
      if (item.event.id !== question) return;
      discarded = item;
      stop?.();
    });
    void ready.catch(() => stop?.());
    return {
      outcome: () =>
        ready
          .then(() =>
            questionOutcome(session.outbox, question, () => discarded),
          )
          .finally(() => stop?.()),
    };
  };
  // A chat that already exists may have follow-ups queued, or an agent still
  // working: the question joins that queue, behind them, as any send to the
  // chat does.
  let sentLater: ((id: string) => void) | undefined;
  const later = new Promise<string>((resolve) => (sentLater = resolve));
  const question =
    existing && queue
      ? queue(
          {
            channelId,
            text,
            recipients: [ask.agent.pubkey],
            attachments: [],
            references: [],
            picks,
            ...(ask.tokens?.length ? { tokens: ask.tokens } : {}),
          },
          (id) => sentLater?.(id),
        )
      : signMessageTokens(ask.tokens ?? [], () =>
          ask.pick
            ? session.messages.send(
                channelId,
                text,
                [ask.agent.pubkey],
                [],
                undefined,
                [],
                picks,
              )
            : session.messages.send(channelId, text, [ask.agent.pubkey]),
        );
  if (question === undefined)
    return {
      channelId,
      reused: true,
      held,
      queued: true,
      ready,
      // Settles once the queue has published the question and the relay has
      // answered it; never, when it is removed from the queue first.
      delivery: () => later.then((id) => follow(id).outcome()),
    };
  const watching = follow(question);
  return {
    channelId,
    reused: !!existing,
    held,
    queued: false,
    ready,
    delivery: () => watching.outcome(),
  };
}
