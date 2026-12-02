import type { KeyboardEvent } from "react";
import { focusWithKeyboard } from "../../shared/design-system/useKeyboardFocusVisibility";
import type { ChannelMessage } from "../relay/contracts";

export type MessageListNavigation = Readonly<{
  displayed: readonly string[];
  newest?: string | undefined;
  mount(
    id: string,
  ): HTMLElement | null | undefined | Promise<HTMLElement | null | undefined>;
}>;

export type MessageSelectionOptions = Readonly<{
  navigation?: MessageListNavigation | undefined;
  scrollNearest?: ((row: HTMLElement) => void) | undefined;
}>;

/**
 * Keyboard message selection. A selected message is a focused row, so focus,
 * virtualized focus retention and screen readers all follow the same fact.
 * Lists publish row lookup and editing; shortcuts act on the focused row.
 */
export type MessageList = Readonly<{
  /** The session partition used by the message's existing Copy link action. */
  scope?: string | undefined;
  row(id: string): ChannelMessage | undefined;
  /** The conversation's newest message, rendered or not. */
  newest(): string | undefined;
  canEdit(row: ChannelMessage): boolean;
  edit(row: ChannelMessage): void;
  /** Your own messages, through the menu's delete confirmation. */
  canDelete(row: ChannelMessage): boolean;
  remove(row: ChannelMessage): void;
  canMarkUnread(row: ChannelMessage): boolean;
  markUnread(row: ChannelMessage): void;
  /** Where Escape and Down past the newest message return focus. */
  composer(): HTMLElement | null;
  /** Append copied message HTML and its source links to this list's own composer. */
  quote(html: string, sourceLinks?: readonly string[]): boolean;
  canQuote(): boolean;
  /** Optional logical display-order navigation for virtualized lists. */
  navigation?: MessageListNavigation | undefined;
  /** Optional scroll handler so virtualized lists keep single-owner scroll control. */
  scrollNearest?: ((row: HTMLElement) => void) | undefined;
}>;

type PendingNavigation = Readonly<{
  token: number;
  list: HTMLElement;
  owner: MessageList;
  id: string;
  origin: Element | null;
}>;

const ROW = "[data-message-id]";
const lists = new Map<HTMLElement, MessageList>();
let navigationEpoch = 0;
let pending: PendingNavigation | undefined;

function cancelPendingNavigation() {
  navigationEpoch++;
  pending = undefined;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

export function registerMessageList(element: HTMLElement, list: MessageList) {
  lists.set(element, list);
  return () => {
    if (lists.get(element) === list) {
      lists.delete(element);
      if (pending?.list === element) cancelPendingNavigation();
    }
  };
}

/** The row's message box, not its day divider, takes focus. */
function focusTarget(row: HTMLElement) {
  return row.querySelector<HTMLElement>(":scope > [data-layout]") ?? row;
}

/** Rows that can act as messages: not membership notices, folded or collapsed. */
function rowsIn(list: HTMLElement) {
  const owner = lists.get(list);
  return Array.from(list.querySelectorAll<HTMLElement>(ROW)).filter(
    (row) =>
      !!row.dataset.messageId &&
      !!owner?.row(row.dataset.messageId) &&
      !row.closest("[inert], [hidden]"),
  );
}

function isMountedRow(
  list: HTMLElement,
  owner: MessageList,
  id: string,
  row: HTMLElement | null | undefined,
): row is HTMLElement {
  return (
    row instanceof HTMLElement &&
    row.isConnected &&
    list.contains(row) &&
    !row.closest("[inert], [hidden]") &&
    (!row.dataset.messageId || row.dataset.messageId === id) &&
    !!owner.row(id)
  );
}

/** The innermost registered list containing this node. */
function listFor(element: Node) {
  let found: HTMLElement | undefined;
  for (const list of lists.keys())
    if (list.contains(element) && (!found || found.contains(list)))
      found = list;
  return found;
}

/** The innermost registered list containing this node, with its controller. */
export function messageListOf(node: Node) {
  const element = listFor(node);
  const list = element && lists.get(element);
  return element && list ? { element, list } : undefined;
}

function applySelection(
  row: HTMLElement,
  scrollNearest?: (row: HTMLElement) => void,
) {
  const target = focusTarget(row);
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  focusWithKeyboard(target);
  const scroll = scrollNearest ?? messageListOf(row)?.list.scrollNearest;
  if (scroll) scroll(row);
  else target.scrollIntoView?.({ block: "nearest" });
}

export function selectMessage(
  row: HTMLElement,
  scrollNearest?: (row: HTMLElement) => void,
) {
  cancelPendingNavigation();
  applySelection(row, scrollNearest);
}

function logicalNewestTarget(
  owner: MessageList,
  navigation: MessageListNavigation,
) {
  const candidate = navigation.newest;
  if (candidate && owner.row(candidate)) return candidate;
  for (let index = navigation.displayed.length - 1; index >= 0; index--) {
    const id = navigation.displayed[index];
    if (id && owner.row(id)) return id;
  }
  return undefined;
}

function mountAndSelect(
  list: HTMLElement,
  owner: MessageList,
  navigation: MessageListNavigation,
  id: string,
): boolean {
  const token = ++navigationEpoch;
  const origin = document.activeElement;
  pending = undefined;
  let result:
    | HTMLElement
    | null
    | undefined
    | Promise<HTMLElement | null | undefined>;
  try {
    result = navigation.mount(id);
  } catch {
    return false;
  }
  if (!isPromiseLike(result)) {
    if (token !== navigationEpoch) return false;
    if (!isMountedRow(list, owner, id, result)) return false;
    applySelection(result, owner.scrollNearest);
    return true;
  }
  const request: PendingNavigation = { token, list, owner, id, origin };
  pending = request;
  void Promise.resolve(result).then(
    (mounted) => {
      if (pending === request) pending = undefined;
      if (token !== navigationEpoch) return;
      if (!list.isConnected || lists.get(list) !== owner) return;
      if (list.closest('[inert], [hidden], [aria-hidden="true"]')) return;
      if (!isMountedRow(list, owner, id, mounted)) return;
      const target = focusTarget(mounted);
      const focusStillHeld =
        document.activeElement === origin ||
        document.activeElement === target ||
        (!!origin &&
          !origin.isConnected &&
          (document.activeElement === document.body ||
            document.activeElement === null ||
            document.activeElement === list));
      if (!focusStillHeld) return;
      applySelection(mounted, owner.scrollNearest);
    },
    () => {
      if (pending === request) pending = undefined;
    },
  );
  return true;
}

/**
 * A virtualized list scrolled away from its end has unmounted the newest
 * message; its last rendered row is then not "the newest".
 */
function showsNewest(list: HTMLElement) {
  const id = lists.get(list)?.newest();
  return (
    !id ||
    Array.from(list.querySelectorAll<HTMLElement>(ROW)).some(
      (row) => row.dataset.messageId === id,
    )
  );
}

/**
 * Selects the newest message by identity, since a nested thread's tree order
 * can put an older sibling last. When `navigation` is supplied, mounts the
 * logical target on demand and returns `true` synchronously so empty-composer
 * `ArrowUp` never falls through to editing an earlier message.
 */
export function selectNewestMessage(list: HTMLElement | null | undefined) {
  if (!list?.isConnected || list.closest("[inert], [hidden]")) return false;
  const owner = lists.get(list);
  if (!owner) return false;
  const navigation = owner.navigation;
  if (navigation) {
    const id = logicalNewestTarget(owner, navigation);
    if (!id) return false;
    return mountAndSelect(list, owner, navigation, id);
  }
  if (!showsNewest(list)) return false;
  const rows = rowsIn(list);
  const newest = owner.newest();
  const row =
    rows.find((row) => row.dataset.messageId === newest) ?? rows.at(-1);
  if (!row) return false;
  selectMessage(row, owner.scrollNearest);
  return true;
}

export type SelectedMessage = Readonly<{
  element: HTMLElement;
  row: ChannelMessage;
  list: MessageList;
}>;

export function selectedMessage(): SelectedMessage | undefined {
  const active = document.activeElement;
  const element = active?.closest<HTMLElement>(ROW);
  if (!element || focusTarget(element) !== active) return;
  const owner = listFor(element);
  const list = owner && lists.get(owner);
  const id = element.dataset.messageId;
  const row = id ? list?.row(id) : undefined;
  return list && row ? { element, row, list } : undefined;
}

/** The focused pane's list, else the first visible one, as composer shortcuts do. */
export function activeMessageList() {
  const visible = [...lists.keys()].filter(
    (element) =>
      element.isConnected &&
      !element.closest('[inert], [hidden], [aria-hidden="true"]') &&
      (element.checkVisibility?.({ visibilityProperty: true }) ?? true),
  );
  for (
    let element = document.activeElement;
    element;
    element = element.parentElement
  ) {
    const contained = visible.filter((list) => element.contains(list));
    if (contained.length === 1) return contained[0];
  }
  return visible[0];
}

/** The selected row's own reaction picker trigger, preferring its action bar. */
export function reactionTrigger(element: HTMLElement) {
  const triggers = Array.from(
    element.querySelectorAll<HTMLButtonElement>(
      "[data-reaction-tool] button[aria-haspopup]:not(:disabled)",
    ),
  ).filter((trigger) => trigger.closest(ROW) === element);
  return (
    triggers.find((trigger) => trigger.closest('[role="group"]')) ?? triggers[0]
  );
}

/** The selected row's own Reply control, which opens or answers its thread. */
export function replyTrigger(element: HTMLElement) {
  return Array.from(
    element.querySelectorAll<HTMLButtonElement>(
      '[role="group"] button[aria-label="Reply"]:not(:disabled)',
    ),
  ).find((trigger) => trigger.closest(ROW) === element);
}

/**
 * Up/Down move between messages and Escape returns to the composer, but only
 * while a message itself is selected; controls inside it keep their keys.
 * When `navigation` is supplied, Up/Down step over logical display order and
 * mount offscreen targets on demand; Up at the oldest item stays native so
 * history can load, and Down past the last item returns focus to the composer.
 */
export function moveMessageSelection(event: KeyboardEvent<HTMLElement>) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !["ArrowUp", "ArrowDown", "Escape"].includes(event.key)
  )
    return;
  const selected = selectedMessage();
  if (!selected || !event.currentTarget.contains(selected.element)) return;
  const owner = listFor(selected.element);
  if (!owner) return;
  if (event.key === "Escape") {
    const composer = selected.list.composer();
    if (!composer) return;
    cancelPendingNavigation();
    event.preventDefault();
    focusWithKeyboard(composer);
    return;
  }
  const navigation = selected.list.navigation;
  if (navigation) {
    const ids = navigation.displayed.filter((id) => !!selected.list.row(id));
    const currentId =
      pending?.list === owner &&
      pending.owner === selected.list &&
      pending.origin === document.activeElement &&
      ids.includes(pending.id)
        ? pending.id
        : selected.row.id;
    const index = ids.indexOf(currentId);
    if (index >= 0) {
      const nextIndex = index + (event.key === "ArrowUp" ? -1 : 1);
      const nextId = ids[nextIndex];
      if (nextId) {
        event.preventDefault();
        mountAndSelect(owner, selected.list, navigation, nextId);
        return;
      }
      if (event.key === "ArrowDown") {
        const composer = selected.list.composer();
        if (!composer) return;
        cancelPendingNavigation();
        event.preventDefault();
        focusWithKeyboard(composer);
      }
      return;
    }
  }
  const rows = rowsIn(owner);
  const index = rows.indexOf(selected.element);
  const next = rows[index + (event.key === "ArrowUp" ? -1 : 1)];
  if (next) {
    event.preventDefault();
    selectMessage(next, selected.list.scrollNearest);
    return;
  }
  // Past the last rendered row, native scrolling brings newer rows in.
  if (event.key === "ArrowDown" && showsNewest(owner)) {
    const composer = selected.list.composer();
    if (!composer) return;
    cancelPendingNavigation();
    event.preventDefault();
    focusWithKeyboard(composer);
  }
}
