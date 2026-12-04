import { resolveForward, type ResolvedForward } from "./resolve-forward";
import type { RelaySession } from "../relay/session";
import type { OutboxRecovery } from "../relay/outbox";
import type { EventData } from "../relay/events";
import { ownSolo } from "../solo/labels";
import { archivedMention } from "./mention-admission";
import type { FollowUpMessage } from "./follow-up-storage";
import { signMessageTokens } from "./message-tokens";
import { sendWithOwnerMentions } from "../relay/owner-mentions";
import { soloAskBlocked, soloAskHeld } from "./solo-ask";

/** Recreated after restart; no composer closures or old membership authority. */
export function followUpMessage(
  session: RelaySession,
  message: FollowUpMessage,
  source?: Pick<ResolvedForward, "row" | "name">,
  /** Called with a Solo ask's event as the Outbox admits it, before it can be
   * saved or sent. A throw queues nothing. */
  prepared?: (event: EventData) => void,
) {
  return {
    ready() {
      const choices = session.agentChoices.snapshot();
      return (
        choices.complete !== false ||
        message.recipients.every((key) =>
          choices.selectable.some((agent) => agent.pubkey === key),
        )
      );
    },
    async beforeRelease() {
      if (message.forward)
        source = await resolveForward(
          session,
          message.forward,
          new AbortController().signal,
        );
      // The read carries the chat's signed visibility with its roster, so an
      // unchanged two-person roster can't hide that a Solo chat was opened up.
      const channel = await session.channelWrites.refreshMembership(
        message.channelId,
      );
      if (message.recipients.some((key) => !channel.members?.includes(key)))
        throw new Error(
          "A queued recipient is no longer a member of this chat.",
        );
      // A question asked from another channel goes only to a chat that is
      // still private to the viewer and the agent, read from the roster just
      // fetched. Otherwise it stays queued, with the reason.
      const blocked =
        message.soloAsk &&
        soloAskBlocked(session, channel, message.soloAsk.agent);
      if (blocked) throw new Error(blocked);
    },
    publish(recovery?: OutboxRecovery) {
      const channel = session.channels
        .list()
        .channels.find((row) => row.id === message.channelId);
      if (!channel || channel.archived || channel.readOnly)
        throw new Error("This chat is no longer available for sending.");
      // The last check before it goes out, whether it waited or not.
      const blocked =
        message.soloAsk &&
        soloAskBlocked(session, channel, message.soloAsk.agent);
      if (blocked) throw new Error(blocked);
      if (
        !ownSolo(channel, session.viewer) ||
        message.recipients.some(
          (key) =>
            archivedMention(session, key) ||
            !session.agentChoices
              .snapshot()
              .selectable.some((agent) => agent.pubkey === key),
        )
      )
        throw new Error(
          "This Solo chat or its recipients are no longer available.",
        );
      return sendWithOwnerMentions(
        session,
        message.explicitRecipientIds,
        () => {
          if (message.forward) {
            if (!source)
              throw new Error(
                "Reload this forwarded message before sending it.",
              );
            const resolved = source;
            const send = () =>
              session.messages.forward(
                message.channelId,
                resolved.row,
                resolved.name,
                message.text,
                recovery,
                {
                  mentions: message.recipients,
                  attachments: message.attachments,
                  references: message.references,
                  picks: message.picks,
                },
              );
            return message.tokens?.length
              ? signMessageTokens(message.tokens, send)
              : send();
          }
          // A Solo ask is dispatched only while its chat stays private to
          // the viewer and the agent, in every attempt after this one too.
          const base = message.soloAsk
            ? soloAskHeld(session, message.channelId, message.soloAsk.agent)
            : undefined;
          const held =
            base && prepared
              ? {
                  ...base,
                  prepared: {
                    before(event: EventData) {
                      base.prepared.before(event);
                      prepared(event);
                    },
                  },
                }
              : base;
          if (message.tokens?.length || held)
            return signMessageTokens(message.tokens ?? [], () =>
              session.messages.send(
                message.channelId,
                message.text,
                message.recipients,
                message.attachments,
                recovery,
                message.references,
                message.picks,
                held,
              ),
            );
          if (
            !recovery &&
            !message.references.length &&
            !Object.keys(message.picks).length
          )
            return session.messages.send(
              message.channelId,
              message.text,
              message.recipients,
              message.attachments,
            );
          return session.messages.send(
            message.channelId,
            message.text,
            message.recipients,
            message.attachments,
            recovery,
            message.references,
            message.picks,
          );
        },
      );
    },
  };
}
