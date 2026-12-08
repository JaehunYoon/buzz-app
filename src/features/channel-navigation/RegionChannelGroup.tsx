import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChannelHeaderMenu } from "../../bundled/channels/ChannelHeaderMenu";
import { canStartLinkedChat } from "../../bundled/channels/StartLinkedChat";
import { channelTabs } from "../../bundled/channels/useChannelTabState";
import { channelIcon } from "../channels/channel-icon";
import { NavigationCard } from "../../shared/design-system/ui/NavigationItem";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { MenuIcon, MenuItem } from "../../shared/design-system/ui/Menu";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import { PlusIcon } from "../../shared/design-system/icons";
import type { ChannelSummary } from "../relay/contracts";
import { viewerMember } from "../relay/membership";
import type { RelaySession } from "../relay/session";
import type {
  SoloChannelGroupProps,
  SoloRowLead,
} from "./solo-navigation-contract";
import { RegionDestinationContext } from "./SoloDestination";
import { SoloDisclosure } from "./SoloDisclosure";
import { SpringLoadedNavigationItem } from "./SpringLoadedNavigationItem";
import { conversationTarget, matchesConversation } from "./routes";
import rowStyles from "../../bundled/channels/SoloWorkspaces.module.css";
import styles from "./RegionChannelGroup.module.css";

const ChannelGroupsContext = createContext<ReadonlyMap<string, ChannelSummary>>(
  new Map(),
);

/** One local roster lookup shared by every group; mounting groups starts no reads. */
export function RegionChannelGroups({
  session,
  children,
}: {
  session: RelaySession;
  children: ReactNode;
}) {
  const list = useSyncExternalStore(
    session.channels.subscribeList,
    session.channels.list,
    session.channels.list,
  );
  const channels = useMemo(
    () => new Map(list.channels.map((channel) => [channel.id, channel])),
    [list],
  );
  return (
    <ChannelGroupsContext value={channels}>{children}</ChannelGroupsContext>
  );
}

/** A group that asked for a Team row. `activate` opens its Lead, if it has one. */
type TeamRowOwner = { activate?: (() => void) | undefined };
type TeamRowGroup = Readonly<{
  owner: TeamRowOwner | undefined;
  slot: HTMLElement | undefined;
  /** The owner's Lead chip wording; the row reserves its place after the name. */
  lead: TeamRowLead | undefined;
  /** Where the row shows the Lead chip, a sibling of its button. */
  leadSlot: HTMLElement | undefined;
}>;
type TeamRowLead = Readonly<Pick<SoloRowLead, "text" | "menuLabel">>;
type TeamRowEntry = {
  owners: TeamRowOwner[];
  slots: HTMLElement[];
  leads: (TeamRowLead & { owner: TeamRowOwner })[];
  leadSlots: HTMLElement[];
  snapshot?: TeamRowGroup;
};
const teamRowStores = new WeakMap<
  RelaySession,
  ReturnType<typeof createTeamRowGroups>
>();

/** Which group holds each channel's Team row, and where that row shows it. */
function createTeamRowGroups() {
  const entries = new Map<string, TeamRowEntry>();
  const listeners = new Map<string, Set<() => void>>();
  const publish = (id: string) => {
    const entry = entries.get(id);
    if (
      entry &&
      entry.owners.length +
        entry.slots.length +
        entry.leads.length +
        entry.leadSlots.length
    ) {
      // The first group keeps the row; the newest mounted row shows it.
      const owner = entry.owners[0];
      entry.snapshot = {
        owner,
        slot: entry.slots.at(-1),
        lead: owner && entry.leads.find((lead) => lead.owner === owner),
        leadSlot: entry.leadSlots.at(-1),
      };
    } else entries.delete(id);
    for (const listener of [...(listeners.get(id) ?? [])]) listener();
  };
  const hold = <T,>(
    id: string,
    key: "owners" | "slots" | "leads" | "leadSlots",
    item: T,
  ) => {
    const entry = entries.get(id) ?? {
      owners: [],
      slots: [],
      leads: [],
      leadSlots: [],
    };
    entries.set(id, entry);
    (entry[key] as T[]).push(item);
    publish(id);
    return () => {
      const items = entries.get(id)?.[key] as T[] | undefined;
      const index = items?.indexOf(item) ?? -1;
      if (index < 0) return;
      items?.splice(index, 1);
      publish(id);
    };
  };
  return {
    get: (id: string) => entries.get(id)?.snapshot,
    subscribe(id: string, listener: () => void) {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set.add(listener));
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(id);
      };
    },
    claim: (id: string, owner: TeamRowOwner) => hold(id, "owners", owner),
    show: (id: string, slot: HTMLElement) => hold(id, "slots", slot),
    lead: (id: string, owner: TeamRowOwner, lead: TeamRowLead) =>
      hold(id, "leads", { ...lead, owner }),
    showLead: (id: string, slot: HTMLElement) => hold(id, "leadSlots", slot),
  };
}

function teamRowGroups(session: RelaySession) {
  let store = teamRowStores.get(session);
  if (!store) {
    store = createTeamRowGroups();
    teamRowStores.set(session, store);
  }
  return store;
}

function useTeamRowGroup(session: RelaySession | undefined, channelId: string) {
  const store = session && teamRowGroups(session);
  const subscribe = useCallback(
    (listener: () => void) =>
      store?.subscribe(channelId, listener) ?? (() => {}),
    [store, channelId],
  );
  const snapshot = () => store?.get(channelId);
  return [useSyncExternalStore(subscribe, snapshot, snapshot), store] as const;
}

/** A Team row's Lead chip parts: `space` follows the name inside the row's
 * button, and `slot`, a sibling of that button, shows the chip over it. */
export const TeamRowLeadContext = createContext<
  Readonly<{ space: ReactNode; slot: ReactNode }> | undefined
>(undefined);

/** Keeps the Lead slot over the space the name reserves for it. */
function placeLead(slot: HTMLElement) {
  const row = slot.parentElement;
  const space = row?.querySelector<HTMLElement>("[data-team-row-lead-space]");
  const name = space?.parentElement;
  if (!row || !space || !name) return () => {};
  const measure = () => {
    const box = row.getBoundingClientRect();
    const rect = space.getBoundingClientRect();
    // Layout pixels: a transformed sidebar scales both boxes alike.
    const scale = row.offsetWidth ? box.width / row.offsetWidth : 1;
    slot.style.left = `${(rect.left - box.left) / scale}px`;
    slot.style.top = `${(rect.top + rect.height / 2 - box.top) / scale}px`;
  };
  measure();
  if (typeof ResizeObserver === "undefined") return () => {};
  // The space moves only as the label, the name, the row or the chip resizes.
  // The label matters alone when revealed actions shrink an already truncated
  // name: the hover reserve is a margin, outside the space's observed box.
  const observer = new ResizeObserver(measure);
  const label = name.firstElementChild;
  for (const target of [row, name, space, ...(label ? [label] : [])])
    observer.observe(target);
  return () => observer.disconnect();
}

/** Frames a Team channel row with the region group that asked for its place. */
export function TeamRowChannelGroup({
  session,
  channelId,
  children,
}: {
  session: RelaySession;
  channelId: string;
  children: ReactNode;
}) {
  const [group, store] = useTeamRowGroup(session, channelId);
  const slot = useCallback(
    (node: HTMLDivElement) => store?.show(channelId, node),
    [store, channelId],
  );
  const leadSlot = useCallback(
    (node: HTMLDivElement) => {
      const hide = store?.showLead(channelId, node);
      const unplace = placeLead(node);
      return () => {
        unplace();
        hide?.();
      };
    },
    [store, channelId],
  );
  const leadText = group?.lead?.text;
  const lead = useMemo(
    () =>
      leadText !== undefined
        ? {
            space: (
              <span
                className={`${styles.leadSpace} text-caption`}
                data-team-row-lead-space=""
                aria-hidden="true"
              >
                <span className={styles.leadIcon} />
                <span className={styles.leadText}>{leadText}</span>
              </span>
            ),
            slot: (
              <div
                ref={leadSlot}
                className={styles.leadSlot}
                data-team-row-lead-slot=""
              />
            ),
          }
        : undefined,
    [leadText, leadSlot],
  );
  if (!group?.owner) return children;
  return (
    <div className={styles.teamRow} data-team-row-channel-group={channelId}>
      <TeamRowLeadContext value={lead}>{children}</TeamRowLeadContext>
      <div ref={slot} className={styles.teamRowSlot} />
    </div>
  );
}

/** The Lead's item in a Team row's Actions menu while its group shows a Lead chip. */
export function TeamRowLeadMenuItem({
  session,
  channelId,
}: {
  session: RelaySession;
  channelId: string;
}) {
  const [group] = useTeamRowGroup(session, channelId);
  const owner = group?.owner;
  if (!group?.lead || !group.leadSlot || !owner?.activate) return null;
  return (
    <MenuItem onClick={() => owner.activate?.()}>
      {group.lead.menuLabel}
    </MenuItem>
  );
}

/** The Lead chip; keyboard focus returns to its row if the chip goes away. */
function TeamRowLeadChip({
  channelId,
  lead,
  onActivate,
}: {
  channelId: string;
  lead: SoloRowLead;
  onActivate(): void;
}) {
  const chip = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = chip.current;
    return () => {
      if (!node || document.activeElement !== node) return;
      queueMicrotask(() => {
        if (document.activeElement !== document.body || node.isConnected)
          return;
        document
          .querySelector<HTMLElement>(
            `button[data-channel-id="${CSS.escape(channelId)}"]`,
          )
          ?.focus();
      });
    };
  }, [channelId]);
  const button = (
    <Button
      ref={chip}
      variant="subtle"
      size="xs"
      data-team-row-lead=""
      aria-label={lead.label}
      aria-current={lead.selected ? "page" : undefined}
      title={lead.wrapControls ? undefined : lead.label}
      // The row's drag and spring-loading start on pointerdown.
      onPointerDown={(event) => event.stopPropagation()}
      onClick={onActivate}
    >
      <span className={styles.leadIcon} aria-hidden="true">
        {lead.icon}
      </span>
      <span className={styles.leadText}>{lead.text}</span>
    </Button>
  );
  // Like SoloHeaderLeading, wrapControls gets a container of the buttons.
  const controls = <span className={styles.leadControls}>{button}</span>;
  return lead.wrapControls?.(controls) ?? controls;
}

export function RegionChannelGroup(props: SoloChannelGroupProps) {
  const context = useContext(RegionDestinationContext);
  const channels = useContext(ChannelGroupsContext);
  const trigger = useRef<HTMLButtonElement>(null);
  const channel = channels.get(props.channelId);
  const eligible = (item: ChannelSummary | undefined) =>
    !!(
      context?.active() &&
      context.session.viewer &&
      item &&
      (item.channelType === "stream" || item.channelType === "forum") &&
      viewerMember(item, context.session.viewer)
    );
  const shown = !!context && eligible(channel);
  const [owner] = useState<TeamRowOwner>(() => ({}));
  const [teamRow, teamRows] = useTeamRowGroup(
    shown && props.placement === "team-row" ? context.session : undefined,
    props.channelId,
  );
  useLayoutEffect(
    () => teamRows?.claim(props.channelId, owner),
    [teamRows, props.channelId, owner],
  );
  const hasLead = !!props.rowLead;
  const leadText = props.rowLead?.text;
  const leadMenuLabel = props.rowLead?.menuLabel;
  useLayoutEffect(
    () =>
      leadText !== undefined && leadMenuLabel !== undefined
        ? teamRows?.lead(props.channelId, owner, {
            text: leadText,
            menuLabel: leadMenuLabel,
          })
        : undefined,
    [teamRows, props.channelId, owner, leadText, leadMenuLabel],
  );
  const activateLead = () => {
    const latest = context?.session.channels
      .list()
      .channels.find((item) => item.id === props.channelId);
    if (eligible(latest)) props.rowLead?.onActivate();
  };
  // The Actions menu opens the Lead through the row's owner.
  useLayoutEffect(() => {
    owner.activate = hasLead ? activateLead : undefined;
  });
  const portalSlot =
    teamRows && (!teamRow?.owner || teamRow.owner === owner)
      ? teamRow?.slot
      : undefined;
  // The disclosure and New task leave with the group: return focus to its row.
  // A move to the region removes them before this cleanup runs, so track focus.
  const slotFocus = useRef<{ destination: boolean }>(undefined);
  useLayoutEffect(() => {
    if (!portalSlot) return;
    const channelId = props.channelId;
    // The row's section, read while the row is still mounted.
    const section =
      portalSlot
        .closest("[data-sidebar-section]")
        ?.getAttribute("data-sidebar-section") ?? "";
    const enter = (event: FocusEvent) => {
      const target = event.target;
      slotFocus.current =
        target instanceof Element
          ? { destination: !!target.closest("[data-solo-destination-root]") }
          : undefined;
    };
    const leave = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && portalSlot.contains(next)) return;
      if (next) slotFocus.current = undefined;
      // Focus moved to the page, not out with a removed control.
      else if (event.target instanceof Node) {
        const target = event.target;
        queueMicrotask(() => {
          if (target.isConnected) slotFocus.current = undefined;
        });
      }
    };
    portalSlot.addEventListener("focusin", enter);
    portalSlot.addEventListener("focusout", leave);
    return () => {
      portalSlot.removeEventListener("focusin", enter);
      portalSlot.removeEventListener("focusout", leave);
      const focus = slotFocus.current;
      slotFocus.current = undefined;
      const focused = document.activeElement;
      const held = focused && portalSlot.contains(focused);
      if (!focus || (!held && focused !== document.body)) return;
      // Destinations restore their own same-row/neighbor focus.
      if (focus.destination) return;
      queueMicrotask(() => {
        const current = document.activeElement;
        if (current !== document.body && !portalSlot.contains(current)) return;
        const candidates = [
          document.querySelector<HTMLElement>(
            `button[data-channel-id="${CSS.escape(channelId)}"]`,
          ),
          // A contribution can hide the row itself: use a surviving heading.
          document.querySelector<HTMLElement>(
            `[data-sidebar-section="${CSS.escape(section)}"] summary`,
          ),
          document.querySelector<HTMLElement>("[data-solo-heading]"),
          ...document.querySelectorAll<HTMLElement>(
            '[data-sidebar-section^="solo-region:"] summary',
          ),
        ];
        for (const candidate of candidates) {
          if (!candidate || candidate.closest("[hidden], [inert]")) continue;
          candidate.focus();
          if (document.activeElement === candidate) break;
        }
      });
    };
  }, [portalSlot, props.channelId]);
  if (!context || !shown || !channel) return null;
  const { session, navigator, scope, active } = context;
  const current = () =>
    session.channels
      .list()
      .channels.find((item) => item.id === props.channelId);
  // New task keeps its channel rules: a live, unarchived channel the viewer
  // can write to. Starting a chat from a message needs only a writer.
  const writable = (item: ChannelSummary) =>
    canStartLinkedChat(session) &&
    !item.cached &&
    !item.archived &&
    !item.readOnly;
  const newTask =
    props.onNewTask && writable(channel)
      ? () => {
          const latest = current();
          if (eligible(latest) && latest && writable(latest))
            props.onNewTask?.();
        }
      : undefined;
  const newTaskButton = newTask && (
    <IconButton
      size="compact"
      data-solo-channel-new-task=""
      aria-label={`New task in ${channel.name}`}
      title="New task"
      icon={<PlusIcon size={15} strokeWidth={2.5} />}
      onClick={newTask}
    />
  );
  const inTeamRow = !!teamRows && (!teamRow?.owner || teamRow.owner === owner);
  // The Team row's own icon is its leading slot: header extras stay in the region.
  const leading = inTeamRow ? undefined : props.headerLeading;
  const activateLeading = () => {
    if (eligible(current())) leading?.onActivate();
  };
  const accessory =
    typeof props.headerAccessory === "boolean"
      ? undefined
      : props.headerAccessory;
  const disclosure = (
    <SoloDisclosure
      leading={leading && { ...leading, onActivate: activateLeading }}
      label={props.disclosureLabel}
      summary=""
      expanded={props.expanded}
      controls={props.controls}
      onToggle={() => {
        if (eligible(current())) props.onToggle();
      }}
    />
  );
  const select = () => {
    if (eligible(current())) props.onSelect();
  };
  const body = (
    <div id={props.controls} hidden={!props.expanded}>
      {props.children}
    </div>
  );
  // A second group asking for the same row renders in place.
  if (inTeamRow) {
    const leadSlot = props.rowLead && teamRow?.lead && teamRow.leadSlot;
    return (
      <>
        {leadSlot &&
          props.rowLead &&
          createPortal(
            <TeamRowLeadChip
              channelId={props.channelId}
              lead={props.rowLead}
              onActivate={activateLead}
            />,
            leadSlot,
          )}
        {portalSlot &&
          createPortal(
            <>
              {disclosure}
              {newTaskButton}
              {/* Rows read the region's sidebar measurements. */}
              <div
                className={`${styles.teamRowBody} ${rowStyles.sidebarContents}`}
              >
                {body}
              </div>
            </>,
            portalSlot,
          )}
      </>
    );
  }
  const Icon = channelIcon(channel);
  const openDetails = async () => {
    if (!eligible(current())) return;
    const opening = navigator.open(conversationTarget(scope, channel.id), {
      sidebar: "preserve",
    });
    const attempt = navigator.snapshot().attempt;
    const result = await opening;
    if (
      result.status !== "opened" ||
      attempt.signal.aborted ||
      !active() ||
      !eligible(current()) ||
      !matchesConversation(navigator.snapshot().entry.target, scope, channel.id)
    )
      return;
    channelTabs(session).openSettings(channel.id, attempt.id);
  };
  return (
    <div className={styles.group} data-solo-channel-group={channel.id}>
      <NavigationCard tone="tonal" body={body}>
        <NavigationSectionHeading
          disclosure
          revealActions="in-flow"
          trailing={{
            metadata: props.headerMetadata,
            accessory: accessory != null && (
              <div
                className={`${styles.headerAccessory} flex shrink-0 items-center`}
              >
                {accessory}
              </div>
            ),
          }}
          actions={
            <>
              {newTaskButton}
              <ChannelHeaderMenu
                key={channel.id}
                channel={channel}
                session={session}
                trigger={trigger}
                size="compact"
                label={`Actions for ${channel.name}`}
                openDetails={() => void openDetails()}
                leadingAction={
                  leading && (
                    <MenuItem onClick={activateLeading}>
                      {leading.label}
                    </MenuItem>
                  )
                }
                startChat={
                  newTask && <MenuItem onClick={newTask}>New task</MenuItem>
                }
                afterDetails={(close) =>
                  props.headerMenuActions?.map((action) => {
                    const item = (
                      <MenuItem
                        key={action.id}
                        label={action.label}
                        onBlur={(event) => {
                          // The menu restores focus to itself as the pointer
                          // leaves the item. Let the hint track that pointer.
                          if (
                            action.hint &&
                            event.relatedTarget ===
                              event.currentTarget.closest('[role="menu"]')
                          )
                            event.preventBaseUIHandler();
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key !== "Escape" ||
                            event.nativeEvent.isComposing ||
                            !event.currentTarget.hasAttribute(
                              "aria-describedby",
                            )
                          )
                            return;
                          // The hint would otherwise consume Escape before the menu.
                          event.preventDefault();
                          event.stopPropagation();
                          close();
                        }}
                        onClick={() => {
                          if (eligible(current()))
                            void context.runAction(() => action.onSelect());
                        }}
                      >
                        {action.icon != null && (
                          <MenuIcon>{action.icon}</MenuIcon>
                        )}
                        {action.label}
                      </MenuItem>
                    );
                    return action.hint ? (
                      <Tooltip
                        key={action.id}
                        content={action.hint}
                        side="right"
                      >
                        {item}
                      </Tooltip>
                    ) : (
                      item
                    );
                  })
                }
              />
            </>
          }
        >
          <div className={styles.heading}>
            {leading && disclosure}
            <SpringLoadedNavigationItem
              label={channel.name}
              title={channel.name}
              icon={<Icon size={14} />}
              selected={!!props.selected}
              onClick={select}
              onSpring={select}
            />
            {!leading && disclosure}
          </div>
        </NavigationSectionHeading>
      </NavigationCard>
    </div>
  );
}
