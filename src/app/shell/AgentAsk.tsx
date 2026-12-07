import { useChannelNavigation } from "../../features/channel-navigation/ChannelNavigationState";
import {
  askSidePane,
  subscribeAskSidePane,
} from "../../features/solo/ask-side-pane";
import {
  AnimatePresence,
  motion,
  useIsPresent,
  useReducedMotion,
} from "motion/react";
import {
  useCallback,
  useId,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type RefObject,
} from "react";
import { canMessageAgent } from "../../features/agents/choices";
import { useAgentChoices } from "../../features/agents/use-choices";
import {
  conversationTarget,
  matchesConversation,
} from "../../features/channel-navigation/routes";
import type { ConversationExtensions } from "../../features/conversation/contracts";
import {
  carriesLinkDrag,
  readLinkDrag,
} from "../../features/navigation/link-drag";
import {
  AskConversation,
  askConversationSpring,
} from "../../features/messages/AskConversation";
import { buzzLinkTarget } from "../../features/navigation/buzz-links";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { MessageComposerProps } from "../../features/messages/MessageComposer";
import type { Navigation } from "../../features/navigation/controller";
import {
  useChannelList,
  useProfileGeneration,
} from "../../features/relay/react";
import { splitPartition } from "../../features/relay/partition";
import type { RelaySession } from "../../features/relay/session";
import { askWorkspaceId } from "../../features/solo/ask-workspace";
import { useSavedAgentState } from "../../features/solo/default-agent";
import { SoloDraft } from "../../features/solo/SoloDraft";
import { compareRecent } from "../../bundled/channels/sidebar-sections";
import {
  CaretDownIcon,
  CheckIcon,
  SparklesIcon,
} from "../../shared/design-system/icons";
import { avatarMedia } from "../../shared/avatar-source";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { TypingDots } from "../../shared/design-system/ui/TypingDots";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { readView, writeView } from "../../shared/view-state";

const lastAgentKey = "ask:last-agent";

export function AgentAsk({
  session,
  navigation,
  extensions,
}: {
  session: RelaySession;
  navigation: Navigation;
  extensions?: ConversationExtensions | undefined;
}) {
  const { scope } = session;
  const handoff = useChannelNavigation();
  const choices = useAgentChoices(session, true, true);
  const agents = choices.selectable.filter(canMessageAgent);
  const saved = useSavedAgentState(session, scope);
  const [picked, setPicked] = useState(() => readView(scope, lastAgentKey, ""));
  const active =
    agents.find(({ pubkey }) => pubkey === (picked || saved.agent)) ??
    (picked || saved.read || saved.error ? agents[0] : undefined);
  const name = active?.managedName ?? active?.name ?? "";
  const pickAgent = (pubkey: string) => {
    setPicked(pubkey);
    writeView(scope, lastAgentKey, pubkey);
  };
  const [open, setOpen] = useState(false);
  const reduceMotion = useReducedMotion();
  const [conversation, setConversation] = useState<{
    channel: ChannelSummary;
    firstSend?: boolean | undefined;
    agent: { pubkey: string; name: string };
  }>();
  const channelList = useChannelList(session.channels);
  const currentChannel = conversation
    ? (channelList.channels.find(({ id }) => id === conversation.channel.id) ??
      conversation.channel)
    : undefined;
  if (currentChannel?.archived) setConversation(undefined);
  const [choosingAgent, setChoosingAgent] = useState(false);
  const agentOptionsId = useId();
  const agentPicker = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [droppedLink, setDroppedLink] = useState<
    | (NonNullable<MessageComposerProps["droppedLink"]> & {
        agent: string;
        chatId?: string;
      })
    | undefined
  >();
  const queueDroppedLink = (url: string, agent: string, chatId?: string) => {
    const request = {
      url,
      agent,
      ...(chatId && { chatId }),
      onHandled: () =>
        setDroppedLink((current) =>
          current === request ? undefined : current,
        ),
    };
    setDroppedLink(request);
  };
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const attachContent = useCallback((node: HTMLDivElement | null) => {
    content.current = node;
    setContentNode(node);
  }, []);
  const [panelHeight, setPanelHeight] = useState<number>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: Measure the new conversation before its entry animation starts.
  useLayoutEffect(() => {
    if (!open || reduceMotion || !contentNode) {
      setPanelHeight(undefined);
      return;
    }

    const measure = () => setPanelHeight(contentNode.offsetHeight || undefined);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(contentNode);
    return () => observer.disconnect();
  }, [open, reduceMotion, conversation, contentNode]);
  const openingChat = useRef(false);
  const canOpenSidePane = useSyncExternalStore(
    subscribeAskSidePane,
    () =>
      !!conversation &&
      (askSidePane(session)?.canOpen(conversation.channel.id) ?? false),
    () => false,
  );
  const closeForHandoff = () => {
    openingChat.current = true;
    setOpen(false);
    setChoosingAgent(false);
    setConversation(undefined);
  };
  const openChat = (channelId: string) => {
    closeForHandoff();
    void navigation.open(conversationTarget(session.scope, channelId));
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) openingChat.current = false;
        else {
          setChoosingAgent(false);
          setConversation(undefined);
        }
        setOpen(next);
      }}
      preventClose={busy}
      onEscape={() => {
        if (conversation) {
          setConversation(undefined);
          return true;
        }
        if (!choosingAgent || busy) return false;
        setChoosingAgent(false);
        agentPicker.current?.focus();
        return true;
      }}
      title="Ask an agent"
      presentation="search"
      placement="topbar"
      modal={!!conversation}
      trigger={
        <IconButton
          ref={trigger}
          data-agent-ask=""
          size="sm"
          shape="round"
          variant="glass"
          aria-label="Ask an agent"
          icon={
            active ? (
              <span className={open ? "opacity-60" : undefined}>
                <AskAvatar session={session} agent={active} size="small" />
              </span>
            ) : (
              <SparklesIcon size={16} aria-hidden="true" />
            )
          }
          onDragOver={(event) => {
            if (!active || busy || !carriesLinkDrag(event.dataTransfer)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            openingChat.current = false;
            setOpen(true);
          }}
          onDrop={(event) => {
            const url = readLinkDrag(event.dataTransfer);
            if (!active || busy || !url) return;
            event.preventDefault();
            event.stopPropagation();
            queueDroppedLink(url, active.pubkey);
            openingChat.current = false;
            setOpen(true);
          }}
        />
      }
      footerGap="none"
      bodyLayout="flex"
      initialFocus={() =>
        content.current?.querySelector<HTMLElement>('[role="textbox"]') ??
        content.current
      }
      finalFocus={() => (openingChat.current ? false : trigger.current)}
    >
      {open && (
        <motion.div
          className="box-content pt-1 [overflow-y:clip]"
          initial={false}
          animate={{
            height: panelHeight ?? "auto",
          }}
          transition={reduceMotion ? { duration: 0 } : askConversationSpring}
        >
          {/* biome-ignore lint/a11y/noStaticElementInteractions: Delegate arrow-key navigation. */}
          <div
            ref={attachContent}
            data-ask-content=""
            tabIndex={-1}
            className="relative flex max-h-[var(--ask-max-height)] [--ask-max-height:min(var(--ask-height),calc(var(--dialog-available-height)-2*var(--dialog-padding)-2px))] [--ask-height:min(24rem,60dvh)] data-[expanded]:[--ask-height:min(40rem,85dvh)] min-h-0 flex-col gap-2"
            data-expanded={!!conversation || choosingAgent || undefined}
            onKeyDown={(event) => {
              if (
                busy ||
                event.defaultPrevented ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229 ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                (event.key !== "ArrowDown" && event.key !== "ArrowUp")
              )
                return;
              const prompt =
                event.currentTarget.querySelector<HTMLElement>(
                  '[role="textbox"]',
                );
              const rows = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  "section:not([inert]) button[data-ask-option]:enabled",
                ),
              );
              const index =
                event.target instanceof HTMLButtonElement
                  ? rows.indexOf(event.target)
                  : -1;
              const down = event.key === "ArrowDown";
              const next =
                down &&
                (event.target === prompt ||
                  (choosingAgent && event.target === agentPicker.current))
                  ? rows[0]
                  : index < 0
                    ? undefined
                    : down
                      ? rows[index + 1]
                      : index === 0
                        ? prompt
                        : rows[index - 1];
              if (!next) return;
              event.preventDefault();
              next.focus();
            }}
          >
            <div
              key={conversation?.channel.id ?? "recent"}
              className="flex min-h-0 flex-col"
            >
              {conversation ? (
                <AskConversation
                  key={conversation.channel.id}
                  session={session}
                  channel={currentChannel ?? conversation.channel}
                  agent={conversation.agent}
                  droppedLink={
                    droppedLink?.chatId === conversation.channel.id &&
                    droppedLink.agent === conversation.agent.pubkey
                      ? droppedLink
                      : undefined
                  }
                  firstSend={conversation.firstSend ?? false}
                  extensions={extensions}
                  onOpenChat={() => openChat(conversation.channel.id)}
                  onArchive={
                    handoff?.session === session && !handoff.lifecycleDialog
                      ? (chat) => {
                          closeForHandoff();
                          handoff.openLifecycle(
                            chat,
                            "archive",
                            trigger.current ?? undefined,
                            undefined,
                            {
                              close() {},
                              depart() {
                                if (
                                  matchesConversation(
                                    navigation.snapshot().entry.target,
                                    scope,
                                    chat.id,
                                  )
                                )
                                  handoff.openSuccessor.current?.(chat.id);
                              },
                            },
                          );
                        }
                      : undefined
                  }
                  onOpenSidePane={
                    canOpenSidePane
                      ? () => {
                          if (
                            askSidePane(session)?.open(conversation.channel.id)
                          )
                            closeForHandoff();
                        }
                      : undefined
                  }
                  onBack={() => setConversation(undefined)}
                  onOpenLink={(url) => {
                    const community = splitPartition(scope);
                    const target = community && buzzLinkTarget(url, community);
                    if (!target) return false;
                    openingChat.current = true;
                    setConversation(undefined);
                    setOpen(false);
                    void navigation.open(target);
                    return true;
                  }}
                />
              ) : (
                <AgentAskContent
                  choices={choices}
                  agents={agents}
                  saved={saved}
                  active={active}
                  name={name}
                  pickAgent={(pubkey) => {
                    pickAgent(pubkey);
                    setChoosingAgent(false);
                    content.current
                      ?.querySelector<HTMLElement>('[role="textbox"]')
                      ?.focus();
                  }}
                  choosingAgent={choosingAgent}
                  toggleAgentPicker={() =>
                    setChoosingAgent((current) => !current)
                  }
                  agentPicker={agentPicker}
                  agentOptionsId={agentOptionsId}
                  session={session}
                  extensions={extensions}
                  busy={busy}
                  setBusy={setBusy}
                  onStartFailed={(channelId) => {
                    setConversation((current) =>
                      current?.channel.id === channelId ? undefined : current,
                    );
                  }}
                  showChat={(channel, firstSend, url) => {
                    if (!active) return;
                    if (url) queueDroppedLink(url, active.pubkey, channel.id);
                    setConversation({
                      channel,
                      firstSend,
                      agent: { pubkey: active.pubkey, name },
                    });
                  }}
                  droppedLink={
                    droppedLink?.chatId === undefined &&
                    droppedLink?.agent === active?.pubkey
                      ? droppedLink
                      : undefined
                  }
                />
              )}
            </div>
          </div>
        </motion.div>
      )}
    </Dialog>
  );
}

function AgentAskContent({
  choices,
  agents,
  saved,
  active,
  name,
  pickAgent,
  choosingAgent,
  toggleAgentPicker,
  agentPicker,
  agentOptionsId,
  session,
  extensions,
  busy,
  setBusy,
  onStartFailed,
  showChat,
  droppedLink,
}: {
  choices: ReturnType<typeof useAgentChoices>;
  agents: ReturnType<typeof useAgentChoices>["selectable"];
  saved: ReturnType<typeof useSavedAgentState>;
  active: ReturnType<typeof useAgentChoices>["selectable"][number] | undefined;
  name: string;
  pickAgent: (pubkey: string) => void;
  choosingAgent: boolean;
  toggleAgentPicker: () => void;
  agentPicker: RefObject<HTMLButtonElement | null>;
  agentOptionsId: string;
  session: RelaySession;
  extensions?: ConversationExtensions | undefined;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onStartFailed: (channelId: string) => void;
  showChat: (chat: ChannelSummary, firstSend?: boolean, url?: string) => void;
  droppedLink: MessageComposerProps["droppedLink"];
}) {
  const { scope, sidebarPreferences: preferences } = session;
  const project = active ? askWorkspaceId(active.pubkey) : undefined;
  const [dropTarget, setDropTarget] = useState<string>();
  useEffect(() => {
    if (!dropTarget) return;
    const clear = () => setDropTarget(undefined);
    document.addEventListener("dragend", clear);
    return () => document.removeEventListener("dragend", clear);
  }, [dropTarget]);
  const list = useChannelList(session.channels);
  const sidebar = useSyncExternalStore(
    preferences.subscribe,
    preferences.snapshot,
  );
  useEffect(() => {
    void preferences.ensure();
  }, [preferences]);
  const chats = project
    ? list.channels
        .filter(
          (chat) =>
            sidebar.data?.assignments[chat.id] === project &&
            chat.channelType === "solo" &&
            chat.private &&
            !chat.archived &&
            !chat.cached &&
            !chat.metadataCached &&
            chat.viewerMembership?.joined !== false,
        )
        .sort(compareRecent)
    : [];
  // A partial discovery can mark the channel list ready before the roster finishes.
  const readRosterState = () => session.live.snapshot().roster.state;
  const rosterState = useSyncExternalStore(
    session.live.subscribe,
    readRosterState,
    readRosterState,
  );
  const loadingChats =
    !choosingAgent &&
    (list.status === "idle" ||
      list.status === "loading" ||
      (chats.length === 0 && rosterState === "pending") ||
      ((!sidebar.data || sidebar.cached) &&
        (sidebar.status === "idle" || sidebar.status === "loading")));
  const chatLoadingStatus = loadingChats && (
    <span role="status" className="inline-flex items-center px-2">
      <span className="sr-only">Loading recent chats…</span>
      <TypingDots size="small" />
    </span>
  );
  const notify = useToastNotification();
  const fileChat = async (id: string, projectId: string) => {
    try {
      await preferences.ensure();
      if (
        preferences.snapshot().data?.sections.some(({ id }) => id === projectId)
      )
        await preferences.assign(id, projectId);
      else
        await preferences.createAndAssign(id, {
          id: projectId,
          name: `Chats with ${name}`.slice(0, 256),
        });
    } catch {
      notify(
        "Chat started, but it couldn’t be filed in your agent history.",
        "error",
        {
          label: "Retry filing",
          onClick: () =>
            void preferences.refresh().then(() => fileChat(id, projectId)),
          timeout: Infinity,
        },
      );
    }
  };
  return (
    <>
      {active && project ? (
        <>
          <div className="shrink-0">
            <SoloDraft
              key={project}
              session={session}
              scope={scope}
              extensions={extensions}
              focusRequest={1}
              compact={{
                promptAccessory: (
                  <SurfaceButton
                    ref={agentPicker}
                    type="button"
                    className="buzz-artwork-picker-trigger motion-safe:transition-transform motion-safe:active:scale-95"
                    aria-label={`Choose agent. Selected: ${name}`}
                    aria-expanded={choosingAgent}
                    aria-controls={choosingAgent ? agentOptionsId : undefined}
                    disabled={busy}
                    onClick={toggleAgentPicker}
                  >
                    <span aria-hidden="true">
                      <AskAvatar
                        session={session}
                        agent={active}
                        size="default"
                      />
                    </span>
                    <CaretDownIcon
                      size={14}
                      className="buzz-dropdown-chevron text-subtle"
                      aria-hidden="true"
                    />
                  </SurfaceButton>
                ),
                promptStatus: chatLoadingStatus,
                draftKey: "ask",
                droppedLink,
                recipient: { pubkey: active.pubkey, name },
                onBusyChange: setBusy,
                onConfirmed: (id) => void fileChat(id, project),
              }}
              onStarted={(id) =>
                showChat(
                  session.channels
                    .list()
                    .channels.find((chat) => chat.id === id) ?? {
                    id,
                    name: `Chat with ${name}`,
                    channelType: "solo",
                    private: true,
                    pending: true,
                  },
                  true,
                )
              }
              onFailed={(channelId, message, retry) => {
                const action = retry
                  ? {
                      label: "Retry restoring message",
                      onClick: () => void retry(),
                      timeout: Infinity,
                    }
                  : undefined;
                notify(message, "error", action);
                onStartFailed(channelId);
              }}
            />
          </div>
          <div className="relative flex min-h-0 flex-col has-[section]:mt-[var(--space-half)] -me-2">
            <AnimatePresence initial={false} mode="popLayout">
              {choosingAgent ? (
                <AskListFade
                  key="agents"
                  id={agentOptionsId}
                  aria-label="Your agents"
                  className="grid min-h-0 min-w-0 auto-rows-max overflow-y-auto overscroll-contain pe-2 pb-3"
                >
                  {agents.map((agent) => {
                    const selected = agent.pubkey === active.pubkey;
                    return (
                      <NavigationItem
                        key={agent.pubkey}
                        data-ask-option=""
                        variant="search"
                        label={
                          <span className="text-label">
                            {agent.managedName ?? agent.name}
                          </span>
                        }
                        icon={
                          <AskAvatar
                            session={session}
                            agent={agent}
                            size="default"
                          />
                        }
                        selected={selected}
                        aria-current={selected}
                        trailing={
                          selected && <CheckIcon size={16} aria-hidden="true" />
                        }
                        disabled={busy}
                        onClick={() => pickAgent(agent.pubkey)}
                      />
                    );
                  })}
                </AskListFade>
              ) : (
                chats.length > 0 && (
                  <AskListFade
                    key="chats"
                    aria-label="Suggested chats"
                    className="grid min-h-0 min-w-0 auto-rows-max overflow-y-auto overscroll-contain pe-2"
                  >
                    {chats.map((chat) => (
                      <NavigationItem
                        key={chat.id}
                        data-ask-option=""
                        variant="search"
                        label={<span className="text-label">{chat.name}</span>}
                        icon={
                          <AskAvatar
                            session={session}
                            agent={active}
                            size="small"
                          />
                        }
                        disabled={busy}
                        data-drop-target={
                          (!busy && dropTarget === chat.id) || undefined
                        }
                        onClick={() => showChat(chat)}
                        onDragOver={(event) => {
                          if (busy || !carriesLinkDrag(event.dataTransfer))
                            return;
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "copy";
                          setDropTarget(chat.id);
                        }}
                        onDragLeave={(event) => {
                          if (
                            event.relatedTarget instanceof Node &&
                            event.currentTarget.contains(event.relatedTarget)
                          )
                            return;
                          setDropTarget((current) =>
                            current === chat.id ? undefined : current,
                          );
                        }}
                        onDrop={(event) => {
                          setDropTarget(undefined);
                          const url = readLinkDrag(event.dataTransfer);
                          if (busy || !url) return;
                          event.preventDefault();
                          event.stopPropagation();
                          showChat(chat, false, url);
                        }}
                      />
                    ))}
                  </AskListFade>
                )
              )}
            </AnimatePresence>
          </div>
        </>
      ) : (
        <p role="status" className="px-2 pb-2 text-body-sm text-subtle">
          {choices.error
            ? "Your agents are unavailable."
            : choices.pending || (!saved.read && !saved.error)
              ? "Loading your agents…"
              : "Create an agent to start a chat."}
        </p>
      )}
    </>
  );
}

function AskListFade(props: ComponentProps<typeof motion.section>) {
  const present = useIsPresent();
  const reduceMotion = useReducedMotion();
  return (
    <motion.section
      {...props}
      inert={!present}
      aria-hidden={!present || undefined}
      initial={reduceMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduceMotion ? 0 : 0.16 }}
    />
  );
}

function AskAvatar({
  session,
  agent,
  size = "compact",
}: {
  session: RelaySession;
  agent: ReturnType<typeof useAgentChoices>["selectable"][number];
  size?: "compact" | "small" | "default";
}) {
  const { profiles } = session;
  const generation = useProfileGeneration(profiles);
  const picture = useSyncExternalStore(
    profiles.subscribe,
    () => profiles.snapshot().get(agent.pubkey)?.picture,
  );
  useEffect(() => {
    void generation;
    void profiles.ensure([agent.pubkey]).catch(() => {});
  }, [profiles, agent.pubkey, generation]);
  const source =
    avatarMedia(picture, session.media) ??
    avatarMedia(agent.avatar, session.media);
  return (
    <Avatar
      src={source}
      fallback={agent.managedName ?? agent.name}
      alt=""
      shape="squircle"
      size={size}
    />
  );
}
