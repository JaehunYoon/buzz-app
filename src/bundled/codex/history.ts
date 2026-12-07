import { readEventPages } from "../../features/relay/event-pages";
import { readSubthread } from "../../features/relay/subthread";
import { readAuthorNames } from "../../features/agent-harness/author-names";
import {
  CONTENT_LIMIT,
  contentFields,
  editedTags,
  quoted,
  withNames,
} from "../../features/agent-harness/turn-records";
import { attestedOwner } from "../../features/agents/owner-attestation";
import type { AgentReads } from "../../features/agents/reads";
import { hasEventProof } from "../../features/relay/events";
import type {
  EventData,
  ReadFilter,
  RelayEvent,
} from "../../features/relay/events";
import { foldMessages, messageAuthor } from "../../features/relay/fold";
import { compareMessages, eventMs } from "../../features/relay/message-order";
import type { Conversation } from "./prompt";

/** Reuse the message owner's edits/deletions projection on verified relay reads. */
async function conversationMessages(
  event: EventData | undefined,
  conversation: Conversation,
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  profiles?: Pick<AgentReads, "profiles" | "profile" | "authorNames">,
  signingAuthority?: string,
  /** Messages this Codex thread was already given: they are left out, and the
   * ones given now are added to `pending` for the caller to keep once the
   * turn is delivered. Like Claude's, an edit to a message already given is
   * not given again. */
  cursor?: { shown: ReadonlySet<string>; pending: string[] },
) {
  const { channelId, root } = conversation;
  const filter = {
    kinds: [9, 40002],
    "#h": [channelId],
    ...(event && { until: event.created_at }),
  };
  const found = await read(
    root
      ? [
          {
            ...filter,
            ids: [
              ...new Set([
                root,
                ...(conversation.sourceRoot ? [conversation.sourceRoot] : []),
              ]),
            ],
            limit: conversation.sourceRoot ? 2 : 1,
          },
          { ...filter, "#e": [conversation.sourceRoot ?? root], limit: 50 },
        ]
      : [{ ...filter, ...(!event && { top_level: true }), limit: 50 }],
  );
  const cutoff = event && {
    id: event.id,
    createdAt: event.created_at,
    createdAtMs: eventMs(event),
  };
  // The cutoff selects messages, not revisions. Apply current edits/deletions
  // so history agrees with the conversation rather than reviving replaced text.
  const history =
    conversation.sourceRoot && root && event?.id !== root
      ? (
          await readSubthread(
            found,
            { channel: channelId, root: conversation.sourceRoot, anchor: root },
            filter.kinds,
            read,
          )
        ).events
      : found;
  const earlier = history.filter(
    (item) =>
      !cutoff ||
      compareMessages(
        { id: item.id, createdAt: item.created_at, createdAtMs: eventMs(item) },
        cutoff,
      ) < 0,
  );
  return (
    await projectMessages(
      channelId,
      earlier,
      read,
      profiles,
      signingAuthority,
      event,
    )
  )
    .filter(({ message }) =>
      root
        ? !!conversation.sourceRoot ||
          message.id === root ||
          message.threadRootId === root
        : !!event || !message.threadRootId,
    )
    .slice(-50)
    .filter(({ message }) => !cursor?.shown.has(message.id))
    .map(({ message, original, revision }) =>
      withNames(
        {
          id: message.id,
          pubkey: message.authorId,
          created_at: message.createdAt,
          ...contentFields(
            message.sourceContent ?? message.content,
            editedTags(
              original?.tags ?? [],
              revision?.tags ?? [],
              (message.emoji ?? []).map(({ shortcode, url }) => [
                "emoji",
                shortcode,
                url,
              ]),
            ),
            root,
          ),
        },
        profiles?.authorNames?.(message.authorId),
      ),
    );
}

async function projectMessages(
  channelId: string,
  events: readonly EventData[],
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  profiles:
    | Pick<AgentReads, "profiles" | "profile" | "authorNames">
    | undefined,
  signingAuthority: string | undefined,
  event?: EventData,
) {
  const ids = events.map((message) => message.id);
  const changes = ids.length
    ? await readEventPages(read, {
        kinds: [40003, 5, 9005],
        "#h": [channelId],
        "#e": ids,
        limit: 500,
      })
    : [];
  const owners = new Map<string, { owner: string; profile: RelayEvent }>();
  const authors = [
    ...new Set(events.map((item) => messageAuthor(item, signingAuthority))),
  ];
  if (profiles && events.length)
    // The event's author too, so the turn can name them beside its pubkey.
    await profiles
      .profiles([...new Set([...(event ? [event.pubkey] : []), ...authors])])
      .catch(() => {});
  // With no history, only the name is wanted, which a slow read can skip.
  else if (event) await readAuthorNames(profiles, [event]);
  if (profiles && events.length) {
    await Promise.all(
      authors.map(async (author) => {
        const profile = profiles.profile(author);
        if (!profile || !hasEventProof(profile)) return;
        const owner = await attestedOwner(profile);
        if (owner && profiles.profile(author) === profile)
          owners.set(author, { owner, profile });
      }),
    );
  }
  const raw = new Map([...events, ...changes].map((item) => [item.id, item]));
  return foldMessages(channelId, "", [...events, ...changes], {
    includeReplies: true,
    signingAuthority,
    agentOwner: (author) => {
      const verified = owners.get(author);
      return verified && profiles?.profile(author) === verified.profile
        ? verified.owner
        : undefined;
    },
  }).map((message) => ({
    message,
    original: raw.get(message.id),
    revision: raw.get(message.editId ?? message.id),
  }));
}

export async function conversationHistory(
  event: EventData,
  conversation: Conversation,
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  profiles?: Pick<AgentReads, "profiles" | "profile" | "authorNames">,
  signingAuthority?: string,
  cursor?: { shown: ReadonlySet<string>; pending: string[] },
) {
  const messages = await conversationMessages(
    event,
    conversation,
    read,
    profiles,
    signingAuthority,
    cursor,
  );
  cursor?.pending.push(...messages.map(({ id }) => id));
  if (cursor?.shown.size && !messages.length) return "";
  const section = conversation.root ? "thread-context" : "conversation-context";
  const text = quoted({
    note: `Recent context, not new requests. Previously supplied context may repeat. Up to 50 messages, ${CONTENT_LIMIT} characters each.`,
    messages,
  });
  return `<${section}>\n${text}\n</${section}>\n`;
}

export async function recentVoiceHistory(
  conversation: Conversation,
  reads: AgentReads,
  signal: AbortSignal,
) {
  const messages = await conversationMessages(
    undefined,
    conversation,
    (filters) => reads.read(filters, signal),
    reads,
    reads.workflowAuthority(),
  );
  return messages
    .slice(-20)
    .map((message) => voiceMessage(message, reads, conversation.channelId));
}

function voiceMessage(
  message: Pick<EventData, "id" | "pubkey" | "content">,
  reads: AgentReads,
  channelId?: string,
) {
  return {
    id: message.id,
    ...(channelId && {
      conversation: (reads.channelLabel(channelId)?.name ?? channelId).slice(
        0,
        100,
      ),
    }),
    speaker: (
      reads.authorNames?.(message.pubkey)?.display_name ||
      reads.name(message.pubkey) ||
      "Unnamed speaker"
    ).slice(0, 100),
    text: message.content.slice(0, 400),
  };
}

export async function readVoiceSessionMessages(
  ids: readonly string[],
  reads: AgentReads,
  signal: AbortSignal,
) {
  if (!ids.length) return [];
  const events = await reads.read(
    [{ kinds: [9, 40002], ids, limit: ids.length }],
    signal,
  );
  const wanted = new Set(ids);
  const byChannel = new Map<string, EventData[]>();
  for (const event of events) {
    const channelId = event.tags.find(([name]) => name === "h")?.[1];
    if (!channelId || !wanted.has(event.id)) continue;
    if (event.kind !== 9 && event.kind !== 40002) continue;
    const channel = byChannel.get(channelId) ?? [];
    channel.push(event);
    byChannel.set(channelId, channel);
  }
  const messages = await Promise.all(
    [...byChannel].map(async ([channelId, channel]) =>
      (
        await projectMessages(
          channelId,
          channel,
          (filters) => reads.read(filters, signal),
          reads,
          reads.workflowAuthority(),
        )
      ).flatMap(({ message }) => {
        const content = message.sourceContent ?? message.content;
        return content.trim()
          ? [
              {
                order: message,
                context: voiceMessage(
                  { id: message.id, pubkey: message.authorId, content },
                  reads,
                  channelId,
                ),
              },
            ]
          : [];
      }),
    ),
  );
  return messages
    .flat()
    .sort((a, b) => compareMessages(a.order, b.order))
    .slice(-20)
    .map(({ context }) => context);
}
