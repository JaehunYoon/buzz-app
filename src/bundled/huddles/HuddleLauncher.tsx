import type { Agents } from "../../features/agents/service";
import { useAgentsSnapshot } from "../../features/agents/react";
import { useAgentChoices } from "../../features/agents/use-choices";
import { dmVoiceAgent } from "../../features/huddle/dm-agent";
import type { ChatMenuProps } from "../../features/conversation/service";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChannelLauncherProps } from "../../features/panels/service";
import type {
  HuddleDestination,
  HuddleTranscription,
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
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Select } from "../../shared/design-system/ui/Select";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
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
  menu?: boolean;
  agents?: Agents;
  onActivate?: () => void;
};
const focusPlayer = () => document.getElementById("huddle-capsule")?.focus();

/** The same call action, contributed to Solo's existing action menus. */
export function SoloHuddleMenu({
  session,
  channelId,
  root,
  onActivate,
  agents,
  relay,
  huddles,
  showWindow,
}: ChatMenuProps &
  Pick<Props, "relay" | "huddles" | "showWindow" | "onActivate" | "agents"> & {
    root?: string;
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
      menu
      {...(agents && { agents })}
      context={context}
      relay={relay}
      huddles={huddles}
      showWindow={showWindow}
      {...(onActivate && { onActivate })}
      available={() => relay.snapshot() === connection}
    />
  );
}

export function HuddleLauncher(props: Props) {
  const { context, available, huddles } = props;
  const agents = useAgentsSnapshot(props.agents);
  const call = useSyncExternalStore(huddles.subscribe, huddles.snapshot);
  const connection = useRelayConnection(props.relay);
  const incoming = useIncomingHuddle(
    connection.scope === context.scope && connection.viewer === context.viewer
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
  const [confirming, setConfirming] = useState<string>();
  if (confirming && confirming !== target) setConfirming(undefined);
  const proceed = useRef<HTMLButtonElement>(null);
  const [transcribe, setTranscribe] = useState(true);
  const [transcriptTarget, setTranscriptTarget] =
    useState<Exclude<HuddleTranscription, "off">>("origin");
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
  if (parent?.archived) return null;
  if (props.menu && active)
    return sameDestination &&
      (call.phase === "connected" || call.phase === "connecting") ? (
      <MenuItem onClick={() => void huddles.leave()}>Leave huddle</MenuItem>
    ) : null;
  if (here && call.id)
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
  const activate = (transcription?: HuddleTranscription) => {
    if (!available()) return;
    if (call.phase === "connecting") void huddles.leave();
    else if (active) {
      if (document.getElementById("huddle-capsule")) focusPlayer();
      else void props.showWindow().catch(() => {});
    } else if (transcription) {
      const destination = { ...context, transcription };
      if (soloInvitees) void huddles.start(destination, soloInvitees);
      else void huddles.start(destination);
    } else if (joinable)
      join.ask(context, incoming.id, available, props.onActivate);
    else setConfirming(target);
  };
  const close = () => setConfirming(undefined);
  const confirmation = confirming === target && (
    <Dialog
      open
      size="compact"
      footerGap="compact"
      dismissOnOutsideClick={false}
      title="Start a huddle"
      description={
        voiceAgent
          ? `Your microphone will turn on and ${voiceAgent.name} will join automatically and hear your audio.`
          : soloAgents?.length
            ? `Your microphone will turn on. ${new Intl.ListFormat().format(soloAgents)} will join automatically and hear your audio.`
            : "Your microphone will turn on."
      }
      initialFocus={proceed}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      actions={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            ref={proceed}
            variant="primary"
            onClick={() => {
              close();
              activate(transcribe ? transcriptTarget : "off");
              props.onActivate?.();
            }}
          >
            Start huddle
          </Button>
        </>
      }
    >
      <SettingsGroup layout="form">
        <SwitchPreferenceRow
          label="Live transcript"
          description="Post speech as messages during the call."
          checked={transcribe}
          onCheckedChange={setTranscribe}
        />
        <Select
          label="Chat location"
          description={
            transcribe
              ? "Typed messages and the transcript go here."
              : "With the transcript off, chat stays here."
          }
          variant="field"
          value={transcribe ? transcriptTarget : "origin"}
          disabled={!transcribe}
          groups={[
            {
              label: "",
              options: [
                {
                  value: "origin",
                  label: "Original conversation",
                  description: "Keep the chat with the Huddle card.",
                },
                {
                  value: "room",
                  label: "Temporary channel",
                  description: "Open a separate chat from the Huddle card.",
                },
              ],
            },
          ]}
          onValueChange={(value) =>
            setTranscriptTarget(value === "room" ? "room" : "origin")
          }
        />
      </SettingsGroup>
    </Dialog>
  );
  if (props.menu)
    return (
      <>
        <MenuItem closeOnClick={false} onClick={() => activate()}>
          <MenuIcon>
            <HeadphonesIcon size={16} />
          </MenuIcon>
          {context.root && !joinable ? "Start huddle in thread" : label}
        </MenuItem>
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
  // Existing Buzz channel links preserve membership checks. Joining remains an
  // explicit headphone click in the destination, never automatic mic capture.
  const link = `buzz://channel/${encodeURIComponent(context.channelId)}`;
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
