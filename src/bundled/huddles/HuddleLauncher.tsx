import type { Agents } from "../../features/agents/service";
import { useAgentsSnapshot } from "../../features/agents/react";
import { useAgentChoices } from "../../features/agents/use-choices";
import { dmVoiceAgent } from "../../features/huddle/dm-agent";
import type { ChatMenuProps } from "../../features/conversation/service";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ChannelLauncherProps } from "../../features/panels/service";
import {
  huddleCreatesCard,
  huddlePostingLocation,
  type HuddleDestination,
} from "../../features/huddle/bridge";
import type { RelayData } from "../../features/relay/service";
import { useRelayConnection } from "../../features/relay/react";
import { useIncomingHuddle } from "../../features/huddle/use-incoming";
import type { Huddles } from "../../features/huddle/service";
import {
  HeadphonesIcon,
  PhoneDisconnectIcon,
  CaretDownIcon,
  LinkIcon,
  UsersIcon,
} from "../../shared/design-system/icons";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Switch } from "../../shared/design-system/ui/Switch";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuRoot,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuIcon,
  MenuNote,
} from "../../shared/design-system/ui/Menu";
import { ChannelMembersDialog } from "../channels/ChannelMembersDialog";
import styles from "./Huddles.module.css";
import { useHuddleJoin } from "./HuddleJoinDialog";
import { writeClipboardText } from "../../shared/clipboard";

type Props = Pick<ChannelLauncherProps, "available" | "openMembers"> & {
  context: HuddleDestination;
  relay: RelayData;
  huddles: Huddles;
  showWindow(): Promise<void>;
  menu?: HuddleMenuPrompts["open"];
  contextMenuFocus?: (() => HTMLElement | null) | undefined;
  prompt?: {
    room?: string;
    returnFocus?: HTMLElement | undefined;
    close(): void;
  };
  agents?: Agents;
};
const focusPlayer = () => document.getElementById("huddle-capsule")?.focus();

type MenuSelection = Pick<Props, "context" | "available"> & {
  room?: string;
  returnFocus?: HTMLElement | undefined;
};

export function createHuddleMenuPrompts() {
  let current: (MenuSelection & { id: number }) | undefined;
  let sequence = 0;
  const listeners = new Set<() => void>();
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open(selection: MenuSelection) {
      current = { ...selection, id: ++sequence };
      for (const listener of listeners) listener();
    },
    close(id: number) {
      if (current?.id !== id) return;
      current = undefined;
      for (const listener of listeners) listener();
    },
  };
}
type HuddleMenuPrompts = ReturnType<typeof createHuddleMenuPrompts>;

/** Keeps the selected action alive after its menu closes. */
export function HuddleMenuPrompt({
  prompts,
  ...props
}: Pick<Props, "relay" | "huddles" | "showWindow" | "agents"> & {
  prompts: HuddleMenuPrompts;
}) {
  const selection = useSyncExternalStore(prompts.subscribe, prompts.snapshot);
  if (!selection) return null;
  return (
    <HuddleLauncher
      {...props}
      key={selection.id}
      context={selection.context}
      available={selection.available}
      prompt={{
        ...(selection.room && { room: selection.room }),
        returnFocus: selection.returnFocus,
        close: () => prompts.close(selection.id),
      }}
    />
  );
}

/** The same call action, contributed to Solo's existing action menus. */
export function SoloHuddleMenu({
  session,
  channelId,
  root,
  contextMenuFocus,
  prompts,
  agents,
  relay,
  huddles,
  showWindow,
}: ChatMenuProps &
  Pick<Props, "relay" | "huddles" | "showWindow" | "agents"> & {
    prompts: HuddleMenuPrompts;
    root?: string;
    contextMenuFocus?: (() => HTMLElement | null) | undefined;
  }) {
  const connection = useRelayConnection(relay);
  const list = useSyncExternalStore(
    session.channels.subscribeList,
    session.channels.list,
  );
  const channel = list.channels.find((item) => item.id === channelId);
  if (
    connection.session !== session ||
    !connection.scope ||
    !connection.viewer ||
    (!root && channel?.channelType !== "solo") ||
    !channel ||
    channel.archived ||
    channel.readOnly ||
    channel.cached
  )
    return null;
  const context = {
    scope: connection.scope,
    viewer: connection.viewer,
    channelId,
    channelName: channel.name,
    ...(root && { root }),
    relayUrl: connection.scope
      .slice(0, -(connection.viewer.length + 1))
      .replace(/^https:/, "wss:")
      .replace(/^http:/, "ws:"),
  };
  return (
    <HuddleLauncher
      menu={prompts.open}
      contextMenuFocus={contextMenuFocus}
      {...(agents && { agents })}
      context={context}
      relay={relay}
      huddles={huddles}
      showWindow={showWindow}
      available={() => {
        const current = relay.snapshot();
        const target = current.session.channels
          .list()
          .channels.find((item) => item.id === channelId);
        return (
          current.session === session &&
          current.scope === connection.scope &&
          current.viewer === connection.viewer &&
          !!target &&
          !target.cached &&
          !target.archived &&
          !target.readOnly
        );
      }}
    />
  );
}

export function HuddleLauncher(props: Props) {
  const { context, available, huddles, prompt } = props;
  const agents = useAgentsSnapshot(props.agents);
  const call = useSyncExternalStore(huddles.subscribe, huddles.snapshot);
  const connection = useRelayConnection(props.relay);
  const incoming = useIncomingHuddle(
    !prompt &&
      connection.scope === context.scope &&
      connection.viewer === context.viewer
      ? connection.session
      : undefined,
    context.channelId,
    context.root,
  );
  const list = useSyncExternalStore(
    connection.session.channels.subscribeList,
    connection.session.channels.list,
  );
  const parent = list.channels.find(
    (channel) => channel.id === context.channelId,
  );
  // Bind a pending confirmation to its conversation so it never starts another.
  const target = [
    context.scope,
    context.viewer,
    context.channelId,
    context.root,
  ].join("\n");
  const join = useHuddleJoin(huddles, target);
  const [confirming, setConfirming] = useState(() =>
    prompt && !prompt.room ? target : undefined,
  );
  if (confirming && confirming !== target) setConfirming(undefined);
  const proceed = useRef<HTMLButtonElement>(null);
  const [transcribe, setTranscribe] = useState(true);
  const canTranscribe = useSyncExternalStore(
    huddles.subscribe,
    huddles.canTranscribe,
  );
  const active = ["connecting", "connected", "leaving"].includes(call.phase);
  const sameDestination =
    call.destination?.scope === context.scope &&
    call.destination.viewer === context.viewer &&
    call.destination.channelId === context.channelId &&
    call.destination.root === context.root;
  const here = call.phase === "connected" && sameDestination;
  // Load archive evidence so an archived agent is never offered or invited.
  useAgentChoices(connection.session, false, true);
  const voiceAgent =
    props.agents && dmVoiceAgent(connection, context, props.agents);
  const soloInvitees =
    parent?.channelType === "solo" && props.agents && confirming
      ? huddles.autoInvite(context)
      : undefined;
  const soloAgents = soloInvitees?.map(
    (key) =>
      agents?.running.find((agent) => agent.pubkey === key)?.name ?? "An agent",
  );
  const readJoinPolicy = useEffectEvent((room: string) =>
    join.ask(context, room, available, {
      onClose: () => prompt?.close(),
      returnFocus: prompt?.returnFocus,
    }),
  );
  const promptedRoom = prompt?.room;
  const promptUnavailable =
    active ||
    parent?.archived ||
    parent?.readOnly ||
    connection.scope !== context.scope ||
    connection.viewer !== context.viewer;
  useEffect(() => {
    if (promptedRoom && !promptUnavailable) readJoinPolicy(promptedRoom);
  }, [promptedRoom, promptUnavailable]);
  const dismissPrompt = useEffectEvent(() => prompt?.close());
  useEffect(() => {
    if (promptUnavailable) dismissPrompt();
  }, [promptUnavailable]);
  if (parent?.archived) return null;
  if (props.menu && active)
    return sameDestination &&
      (call.phase === "connected" || call.phase === "connecting") ? (
      <MenuItem onClick={() => void huddles.leave()}>Leave huddle</MenuItem>
    ) : null;
  if (!prompt && here && call.id)
    return <ActiveHuddle key={call.id} {...props} callId={call.id} />;
  const joinable =
    !active && incoming && huddles.canJoin(context.scope, incoming.id);
  const label =
    call.phase === "connecting"
      ? "Cancel Huddle connection"
      : active
        ? "Show active Huddle"
        : joinable
          ? parent?.channelType === "solo"
            ? "Join huddle"
            : `Join active huddle (${incoming.participants} ${incoming.participants === 1 ? "participant" : "participants"})`
          : voiceAgent
            ? `Talk with ${voiceAgent.name}`
            : parent?.channelType === "solo"
              ? "Start a huddle"
              : "Start or join a huddle";
  const activate = () => {
    if (!available()) return;
    if (call.phase === "connecting") void huddles.leave();
    else if (active) {
      if (document.getElementById("huddle-capsule")) focusPlayer();
      else void props.showWindow().catch(() => {});
    } else if (joinable) join.ask(context, incoming.id, available);
    else setConfirming(target);
  };
  const close = () => {
    setConfirming(undefined);
    prompt?.close();
  };
  const postTo = huddlePostingLocation(
    parent?.name ?? context.channelName,
    parent?.channelType,
    !!context.root || huddleCreatesCard(parent?.channelType),
  );
  const microphoneNotice = voiceAgent
    ? `Your microphone will turn on and ${voiceAgent.name} will join automatically and hear your audio.`
    : soloAgents?.length
      ? `Your microphone will turn on. ${new Intl.ListFormat().format(soloAgents)} will join automatically and hear your audio.`
      : "Your microphone will turn on.";
  const confirmation = confirming === target && (
    <AlertDialog
      title="Start a huddle?"
      description={`${microphoneNotice} ${canTranscribe ? "Chat and any transcripts go" : "Chat goes"} to ${postTo}.`}
      initialFocus={proceed}
      finalFocus={
        prompt?.returnFocus &&
        (() =>
          prompt.returnFocus?.isConnected ? prompt.returnFocus : undefined)
      }
      onClose={close}
      actions={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            ref={proceed}
            variant="primary"
            onClick={() => {
              close();
              if (!available() || active) return;
              const destination = {
                ...context,
                transcription:
                  huddles.canTranscribe() && transcribe ? "origin" : "off",
              } as const;
              if (soloInvitees) void huddles.start(destination, soloInvitees);
              else void huddles.start(destination);
            }}
          >
            Start huddle
          </Button>
        </>
      }
    >
      {canTranscribe && (
        <Switch
          label="Transcription by default"
          checked={transcribe}
          onCheckedChange={setTranscribe}
        />
      )}
    </AlertDialog>
  );
  if (props.menu) {
    const select = props.menu;
    return (
      <MenuItem
        onClick={(event) => {
          if (available()) {
            const menu = event.currentTarget.closest('[role="menu"]');
            const anchor = menu?.getAttribute("aria-labelledby");
            const returnFocus =
              (anchor && document.getElementById(anchor)) ||
              (menu?.id &&
                document.querySelector<HTMLElement>(
                  `[aria-haspopup="menu"][aria-controls="${CSS.escape(menu.id)}"]`,
                )) ||
              (menu?.hasAttribute("data-context-menu") &&
                (props.contextMenuFocus?.() ??
                  document.querySelector<HTMLElement>(
                    `[data-solo-destination-id="${CSS.escape(context.channelId)}"]`,
                  ))) ||
              undefined;
            select({
              context,
              returnFocus,
              available,
              ...(joinable && { room: incoming.id }),
            });
          }
        }}
      >
        <MenuIcon>
          <HeadphonesIcon size={16} />
        </MenuIcon>
        {context.root && !joinable ? "Start huddle in thread" : label}
      </MenuItem>
    );
  }
  if (prompt)
    return promptUnavailable ? null : (
      <>
        {confirmation}
        {join.dialog}
      </>
    );
  // Keep active/incoming calls visible; idle Solo calls live in Chat actions.
  if (parent?.channelType === "solo" && !active && !joinable) return null;
  return (
    <span className={joinable ? styles.activeLauncher : undefined}>
      <IconButton
        size="toolbar"
        variant="ghost"
        icon={<HeadphonesIcon size={16} aria-hidden="true" />}
        style={joinable ? { color: "var(--status-online)" } : undefined}
        aria-label={label}
        title={label}
        onClick={() => activate()}
      />
      {confirmation}
      {join.dialog}
    </span>
  );
}

function ActiveHuddle({
  context,
  available,
  relay,
  huddles,
  callId,
}: Props & { callId: string }) {
  const connection = useRelayConnection(relay);
  const call = useSyncExternalStore(huddles.subscribe, huddles.snapshot);
  const [membersOpen, setMembersOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useSyncExternalStore(
    connection.session.channels.subscribeList,
    connection.session.channels.list,
  );
  const room =
    list.channels.find((c) => c.id === call.room) ??
    (call.room ? connection.session.channels.get?.(call.room) : undefined);
  const canInvite =
    !!room &&
    room.huddle === true &&
    room.parentChannelId === context.channelId &&
    !room.archived;
  useEffect(() => {
    if (call.room)
      void connection.session.channels.resolve?.([call.room]).catch(() => {});
  }, [connection.session, call.room]);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const current = () =>
    available() &&
    huddles.snapshot().id === callId &&
    huddles.snapshot().phase === "connected";
  // Buzz links open the originating conversation through its membership checks.
  // Joining still requires the recipient to choose Join in that conversation.
  const link = context.root
    ? `buzz://message?${new URLSearchParams({ channel: context.channelId, id: context.root, thread: context.root })}`
    : `buzz://channel/${encodeURIComponent(context.channelId)}`;
  return (
    <>
      <fieldset
        className={styles.activeLauncher}
        aria-label="Active Huddle in this chat"
      >
        <IconButton
          size="toolbar"
          variant="ghost"
          style={{ color: "var(--status-online)" }}
          data-huddle-leave=""
          aria-label="Leave huddle"
          title="Leave huddle"
          icon={
            <span className={styles.leaveGlyph} aria-hidden="true">
              <HeadphonesIcon size={16} className={styles.headphonesGlyph} />
              <PhoneDisconnectIcon
                size={16}
                className={styles.disconnectGlyph}
              />
            </span>
          }
          onClick={() => {
            if (current()) void huddles.leave();
          }}
        />
        <span className={styles.launcherDivider} aria-hidden="true" />
        <MenuRoot
          onOpenChange={(open) => {
            if (open) {
              setCopied(false);
              setError(false);
            }
          }}
        >
          <MenuTrigger
            render={
              <IconButton
                size="toolbar"
                variant="ghost"
                style={{ color: "var(--status-online)" }}
                ref={trigger}
                aria-label="Huddle options"
                icon={<CaretDownIcon size={16} aria-hidden="true" />}
              />
            }
          />
          <MenuPopup align="end" size="compact">
            <MenuItem
              disabled={!canInvite}
              onClick={() => {
                if (current()) setMembersOpen(true);
              }}
            >
              <MenuIcon>
                <UsersIcon size={16} />
              </MenuIcon>
              Add someone
            </MenuItem>
            <MenuItem
              closeOnClick={false}
              onClick={async () => {
                if (!current()) return;
                setError(false);
                try {
                  await writeClipboardText(link);
                  setCopied(true);
                } catch {
                  setError(true);
                }
              }}
            >
              <MenuIcon>
                <LinkIcon size={16} />
              </MenuIcon>
              {copied ? "Link copied" : "Copy link"}
            </MenuItem>
            {error && (
              <MenuNote role="alert">
                Couldn’t copy. You can copy this link manually: {link}
              </MenuNote>
            )}
          </MenuPopup>
        </MenuRoot>
      </fieldset>
      {membersOpen && current() && canInvite && call.room && (
        <ChannelMembersDialog
          session={connection.session}
          channelId={call.room}
          title="Huddle members"
          nonMemberLabel="Not yet added to this Huddle"
          description="Only members of the original conversation can be added to this Huddle."
          close={() => setMembersOpen(false)}
          trigger={trigger}
        />
      )}
    </>
  );
}
