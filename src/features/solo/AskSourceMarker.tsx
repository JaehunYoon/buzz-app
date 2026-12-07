import { useSyncExternalStore } from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { Button } from "../../shared/design-system/ui/Button";
import { ChatCircleIcon } from "../../shared/design-system/icons";
import { askSources } from "./ask-sources";
import { openAskChat } from "./ask-workspace";
import { ownSolo } from "./labels";

const noSubscribe = () => () => {};
const noChats = () => "[]";

/** A private shortcut derived from the viewer's own chats, never a source write. */
export function AskSourceMarker({
  session,
  message,
  onOpenLink,
}: {
  session: RelaySession;
  message: ChannelMessage;
  onOpenLink(url: string): void;
}) {
  // The host owns inventory loading. Subscribe only to this message's shortcuts;
  // unrelated activity and a read-only host without inventory change nothing.
  const saved = useSyncExternalStore(
    session.channels.subscribeList ?? noSubscribe,
    () =>
      JSON.stringify(
        (session.channels.list?.().channels ?? [])
          .filter(
            (chat) =>
              ownSolo(chat, session.viewer) &&
              chat.private &&
              !chat.cached &&
              chat.viewerMembership?.joined !== false &&
              askSources(chat.description).some(
                (source) =>
                  source.channelId === message.channelId &&
                  source.messageId === message.id,
              ),
          )
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
          .map(({ id, name }) => ({ id, name })),
      ),
    noChats,
  );
  const chats = JSON.parse(saved) as readonly { id: string; name: string }[];
  if (!chats.length) return null;
  return (
    <div>
      {chats.map((chat) => (
        <Button
          key={chat.id}
          variant="subtle"
          size="inline"
          title={chat.name}
          onClick={() => {
            if (!openAskChat(session, chat.id))
              onOpenLink(`buzz://channel/${encodeURIComponent(chat.id)}`);
          }}
        >
          <ChatCircleIcon size={14} aria-hidden="true" />
          {chats.length > 1 ? chat.name : "Your agent chat"}
        </Button>
      ))}
    </div>
  );
}
