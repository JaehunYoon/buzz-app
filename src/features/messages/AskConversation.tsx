import { ChannelCopyLinkMenuItem } from "../../bundled/channels/ChannelCopyLinkMenuItem";
import { SidebarGroupIcon } from "../../bundled/channels/SidebarGroupIcon";
import { useLifecycleOffer } from "../../bundled/channels/useLifecycleOffer";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { isAskWorkspace } from "../solo/ask-workspace";
import { NewWorkspace } from "../solo/NewWorkspace";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { avatarMedia } from "../../shared/avatar-source";
import {
  ArchiveIcon,
  CaretLeftIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  PlusIcon,
  SidebarRightIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import type { ConversationExtensions } from "../conversation/contracts";
import type {
  ChannelMessage,
  ChannelSummary,
  Profile,
} from "../relay/contracts";
import { useChannelWindow } from "../relay/react";
import type { RelaySession } from "../relay/session";
import { ownSolo } from "../solo/labels";
import { SoloChatTitle } from "../solo/SoloChatTitle";
import { MessageAttachments, useAttachmentGroups } from "./MessageAttachments";
import { TypingIndicator } from "./TypingIndicator";
import { MessageComposer, type MessageComposerProps } from "./MessageComposer";
import { MessageMarkdown } from "./MessageMarkdown";
import { hostComposerProvenance } from "./mention-draft";
import styles from "./Messages.module.css";

type Recipient = { pubkey: string; name: string };

export const askConversationSpring = {
  type: "spring",
  stiffness: 440,
  damping: 40,
} as const;

export function AskConversation({
  session,
  channel,
  agent,
  extensions,
  firstSend,
  droppedLink,
  onBack,
  onOpenChat,
  onOpenSidePane,
  onArchive,
  onOpenLink,
}: {
  session: RelaySession;
  channel: ChannelSummary;
  agent: Recipient;
  extensions?: ConversationExtensions | undefined;

  firstSend: boolean;
  droppedLink?: MessageComposerProps["droppedLink"];
  onBack(): void;
  onOpenChat(): void;
  onOpenSidePane?: (() => void) | undefined;
  onArchive?: ((channel: ChannelSummary) => void) | undefined;
  onOpenLink(url: string): boolean;
}) {
  const preferences = session.sidebarPreferences;
  const sidebar = useSyncExternalStore(
    preferences.subscribe,
    preferences.snapshot,
  );
  const workspaces =
    sidebar.data?.sections?.filter(({ id }) => !isAskWorkspace(id)) ?? [];
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [moving, setMoving] = useState(false);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const notify = useToastNotification();
  const moveToWorkspace = async (id: string) => {
    setMoving(true);
    try {
      await preferences.assign(channel.id, id);
      onOpenChat();
    } catch {
      notify("Could not move the chat. Try again.", "error");
    } finally {
      setMoving(false);
    }
  };
  const history = useChannelWindow(session.channels, channel.id);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const authors = JSON.stringify([
    ...new Set(history.rows.map((row) => row.authorId)),
  ]);
  useEffect(() => {
    void session.profiles
      .ensure(JSON.parse(authors) as string[])
      .catch(() => {});
  }, [session, authors]);
  const scroll = useRef<HTMLElement>(null);
  const reduceMotion = useReducedMotion();
  const previousRows = useRef<{
    ids: ReadonlySet<string>;
    tailTime: number;
  } | null>(null);
  const previousPrompt = useRef<string | undefined>(undefined);
  const [anchoredPrompt, setAnchoredPrompt] = useState<string>();
  const initialized = useRef(false);
  const earlier = useRef<number | undefined>(undefined);
  const promptAnchor = useRef<HTMLDivElement>(null);
  const rows = history.rows.filter(
    (row) => row.audience !== "agents" && !row.membership && !row.threadTitle,
  );
  const latestId = rows.at(-1)?.id;
  const latestPromptId = rows
    .filter((row) => row.authorId === session.viewer)
    .at(-1)?.id;
  // Opening saved history should lay out the last exchange at its natural
  // height. Only prompts sent during this visit need room for a live reply.
  const newLivePrompt =
    latestPromptId !== undefined &&
    previousPrompt.current !== latestPromptId &&
    (initialized.current || firstSend) &&
    earlier.current === undefined;
  const reservePromptSpace =
    newLivePrompt ||
    (latestPromptId !== undefined && anchoredPrompt === latestPromptId);
  const previous = previousRows.current;
  const exchanges: ChannelMessage[][] = [];
  for (const row of rows) {
    const exchange = exchanges.at(-1);
    if (!exchange || row.authorId === session.viewer) exchanges.push([row]);
    else exchange.push(row);
  }
  useLayoutEffect(() => {
    const tail = rows.at(-1);
    if (!tail) return;
    previousRows.current = {
      ids: new Set(rows.map((row) => row.id)),
      tailTime: tail.createdAtMs ?? tail.createdAt * 1000,
    };
  });
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || !latestId) return;
    const initial = !initialized.current;
    const newPrompt = previousPrompt.current !== latestPromptId;
    initialized.current = true;
    previousPrompt.current = latestPromptId;

    if (earlier.current !== undefined && !history.loadingOlder) {
      node.scrollTop += node.scrollHeight - earlier.current;
      earlier.current = undefined;
    } else if (newPrompt && promptAnchor.current && (!initial || firstSend)) {
      setAnchoredPrompt(latestPromptId);
      const top =
        node.scrollTop +
        promptAnchor.current.getBoundingClientRect().top -
        node.getBoundingClientRect().top -
        16;
      node.scrollTo({
        top,
        behavior: initial || reduceMotion ? "instant" : "smooth",
      });
    } else if (initial) {
      node.scrollTop = node.scrollHeight - node.clientHeight;
    }
  }, [firstSend, history.loadingOlder, latestId, latestPromptId, reduceMotion]);

  const activity = (
    <TypingIndicator
      audience="agents"
      inFlow
      animateEntrance={!reduceMotion}
      session={session}
      channelId={channel.id}
      previousAuthor={rows.at(-1)?.authorId}
      openActivity={onOpenLink}
    />
  );
  return (
    <div className="flex h-[var(--ask-max-height)] min-h-0 flex-col">
      <div className="relative z-10 mb-2 flex shrink-0 items-center px-1 pt-[var(--space-half)]">
        <IconButton
          aria-label="Back to Ask"
          icon={<CaretLeftIcon size={16} aria-hidden="true" />}
          onClick={onBack}
        />
        <h2 className="min-w-0 flex-1 ps-2 text-label">
          <SoloChatTitle
            key={channel.id}
            channelId={channel.id}
            title={channel.name}
            details={session.channelDetails}
          />
        </h2>
        <div className="ms-2 flex shrink-0 items-center gap-1">
          <MenuRoot modal={false}>
            <MenuTrigger
              render={
                <IconButton
                  ref={actionsTrigger}
                  aria-label="Chat actions"
                  title="Chat actions"
                  variant="glass"
                  shape="round"
                  size="sm"
                  icon={<DotsThreeIcon size={16} aria-hidden="true" />}
                />
              }
            />
            <MenuPopup aria-label="Chat actions" align="end">
              {onOpenSidePane && (
                <MenuItem onClick={onOpenSidePane}>
                  <MenuIcon>
                    <SidebarRightIcon size={14} />
                  </MenuIcon>
                  Open chat in side panel
                </MenuItem>
              )}
              <MenuSubmenu>
                <MenuSubmenuTrigger
                  disabled={
                    !preferences.writable ||
                    moving ||
                    !isAskWorkspace(sidebar.data?.assignments[channel.id])
                  }
                >
                  <MenuIcon>
                    <FolderSimpleIcon size={14} />
                  </MenuIcon>
                  Move to workspace
                </MenuSubmenuTrigger>
                <MenuSubmenuPopup aria-label="Move to workspace">
                  <MenuGroup>
                    <MenuGroupLabel>Move to…</MenuGroupLabel>
                    {workspaces.map(({ id, name, icon }) => (
                      <MenuItem
                        key={id}
                        onClick={() => void moveToWorkspace(id)}
                      >
                        <MenuIcon>
                          {icon ? (
                            <SidebarGroupIcon icon={icon} session={session} />
                          ) : (
                            <FolderSimpleIcon size={14} />
                          )}
                        </MenuIcon>
                        {name}
                      </MenuItem>
                    ))}
                  </MenuGroup>
                  <MenuSeparator />
                  <MenuItem
                    disabled={!preferences.sectionCreationWritable}
                    onClick={() => setCreatingWorkspace(true)}
                  >
                    <MenuIcon>
                      <PlusIcon size={14} />
                    </MenuIcon>
                    Create new…
                  </MenuItem>
                </MenuSubmenuPopup>
              </MenuSubmenu>
              <ChannelCopyLinkMenuItem channelId={channel.id} />
              {onArchive && !channel.cached && !channel.readOnly && (
                <ArchiveAskChat
                  session={session}
                  channel={channel}
                  onArchive={() => onArchive(channel)}
                />
              )}
            </MenuPopup>
          </MenuRoot>
          {creatingWorkspace && (
            <NewWorkspace
              session={session}
              moveConversation
              finalFocus={actionsTrigger}
              close={() => setCreatingWorkspace(false)}
              create={(section) =>
                preferences.createAndAssign(channel.id, section)
              }
              onCreated={onOpenChat}
            />
          )}
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <LayoutGroup>
          <motion.section
            layoutScroll
            ref={scroll}
            aria-label="Chat messages"
            data-scroll-fade="always"
            tabIndex={0}
            className="-mx-2 min-h-0 flex-1 [container-type:size] overflow-y-auto overscroll-contain px-3 pt-4 [&_[data-conversation-activity]]:ps-1"
          >
            {history.status === "error" && (
              <p className="px-2 text-body-sm text-subtle" role="status">
                Chat history is unavailable.
              </p>
            )}
            {history.status === "loading" && !history.rows.length && (
              <p className="px-2 text-body-sm text-subtle" role="status">
                Loading chat…
              </p>
            )}
            {history.status === "ready" && history.hasMore && (
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={history.loadingOlder}
                  onClick={() => {
                    earlier.current = scroll.current?.scrollHeight;
                    session.channels.loadOlder(channel.id);
                  }}
                >
                  Load earlier messages
                </Button>
              </div>
            )}
            <div className="flex min-w-0 flex-col gap-4 pb-4">
              {exchanges.map((exchange) => {
                const first = exchange[0];
                const latest = exchange === exchanges.at(-1);
                const anchor = latest && first?.id === latestPromptId;
                return (
                  <div
                    key={first?.id}
                    ref={anchor ? promptAnchor : undefined}
                    className={
                      anchor && reservePromptSpace
                        ? "flex min-h-[calc(100cqh-16px)] flex-col gap-4"
                        : "flex flex-col gap-4"
                    }
                  >
                    {exchange.map((row) => (
                      <AskMessage
                        key={row.id}
                        row={row}
                        enter={
                          !reduceMotion &&
                          (previous
                            ? !history.loadingOlder &&
                              earlier.current === undefined &&
                              !previous.ids.has(row.id) &&
                              (row.createdAtMs ?? row.createdAt * 1000) >=
                                previous.tailTime
                            : firstSend)
                        }
                        session={session}
                        profiles={profiles}
                        agent={agent}
                        extensions={extensions}
                        onOpenLink={onOpenLink}
                      />
                    ))}
                    {latest && activity}
                  </div>
                );
              })}
              {exchanges.length === 0 && activity}
            </div>
          </motion.section>
        </LayoutGroup>
      </div>
      <div
        className="shrink-0"
        data-ask-chat-prompt=""
        data-attachment-drop-zone=""
      >
        <MessageComposer
          evidenceOwner={hostComposerProvenance}
          session={session}
          scope={session.scope}
          channelId={channel.id}
          channelName={channel.name}
          label={`Message ${agent.name}`}
          soloConversation
          ownSoloConversation={ownSolo(channel, session.viewer)}
          requireMention
          defaultMention={agent}
          queryPresentation
          focusRequest={1}
          droppedLink={droppedLink}
          extensions={extensions}
          onOpenLink={onOpenLink}
        />
      </div>
    </div>
  );
}

function ArchiveAskChat({
  session,
  channel,
  onArchive,
}: {
  session: RelaySession;
  channel: ChannelSummary;
  onArchive(): void;
}) {
  const offer = useLifecycleOffer(session, channel);
  if (!session.channelLifecycle.available || !offer?.canArchive) return null;
  return (
    <>
      <MenuSeparator />
      <MenuItem onClick={onArchive}>
        <MenuIcon>
          <ArchiveIcon size={14} />
        </MenuIcon>
        Archive chat
      </MenuItem>
    </>
  );
}

function AskMessage({
  row,
  enter: animateOnMount,
  session,
  profiles,
  agent,
  extensions,
  onOpenLink,
}: {
  row: ChannelMessage;
  enter: boolean;
  session: RelaySession;
  profiles: ReadonlyMap<string, Profile>;
  agent: Recipient;
  extensions?: ConversationExtensions | undefined;
  onOpenLink(url: string): boolean;
}) {
  const [enter] = useState(animateOnMount);
  const own = row.authorId === session.viewer;
  const name =
    profiles.get(row.authorId)?.name ??
    (row.authorId === agent.pubkey ? agent.name : own ? "You" : row.authorId);
  const { groups, drawn } = useAttachmentGroups(row, extensions, {
    claimed: () => false,
    gallery: false,
  });
  const media = (url: string, size?: "small") =>
    session.media(url, size, row.channelId);
  return (
    <div
      className={`${styles.askMessage} flex items-end gap-3 ${own ? "flex-row-reverse" : ""}`}
    >
      <Avatar
        src={avatarMedia(profiles.get(row.authorId)?.picture, session.media)}
        fallback={name}
        alt={name}
        shape={row.authorId === agent.pubkey ? "squircle" : "circle"}
        size="default"
      />
      <motion.div
        initial={enter && own ? { opacity: 0, y: 12 } : false}
        animate={enter && own ? { opacity: 1, y: 0 } : false}
        transition={{ delay: 0.12, duration: 0.2, ease: "easeOut" }}
        className={styles.messageBubble}
        data-ask-message=""
        data-own={own || undefined}
      >
        <MessageMarkdown
          row={row}
          session={session}
          scope={session.scope}
          participantProfiles={profiles}
          extensions={extensions}
          media={media}
          onOpenLink={onOpenLink}
        />
        {groups.length > 0 && (
          <MessageAttachments
            row={row}
            groups={groups}
            drawn={drawn}
            session={session}
            extensions={extensions}
            media={media}
            onOpenLink={onOpenLink}
          />
        )}
      </motion.div>
    </div>
  );
}
