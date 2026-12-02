import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import type { ChannelMessage } from "../../relay/contracts";
import type { RelaySession } from "../../relay/session";
import type { ActiveMediaSource } from "./browser-exceptions";
import { VirtualListLayout, type LayoutItem } from "./geometry";
import { ThreadHeightCache } from "./height-cache";
import { estimateThreadItemHeight } from "./height-estimator";
import type { ReadingPlace } from "./landmark";
import type { ThreadReplyItem } from "./reply-items";
import {
  ThreadScrollController,
  type MountedVirtualItem,
  type ScrollAlign,
  type ThreadCommitOptions,
  type ThreadLayoutModel,
  type ThreadVirtualSnapshot,
} from "./scroll-controller";
import type { ThreadScrollMode } from "./solve-scroll-transition";

const sharedHeightCache = new ThreadHeightCache();

/**
 * Truthful ARIA semantics for virtualized thread items: unknown/paginated set
 * size (`-1`) and no `aria-posinset` (prevents bogus mounted-slice counts and
 * prepend renumbering).
 */
export const VIRTUAL_ITEM_ARIA_PROPS = {
  "aria-setsize": -1,
} as const;

export type VirtualItemDomProps = Readonly<{
  "data-owner": string;
  "data-first-owner": true | undefined;
  "aria-setsize": -1;
  style: Readonly<{ top: number }>;
}>;

/** Returns positioning, identity, and truthful ARIA attributes for a mounted top-level `<li>`. */
export function getVirtualItemProps(
  item: MountedVirtualItem,
): VirtualItemDomProps {
  return {
    "data-owner": item.id,
    "data-first-owner": item.index === 0 ? true : undefined,
    "aria-setsize": -1,
    style: { top: item.top },
  };
}

function safeFlushSync(commit: () => void) {
  let ran = false;
  try {
    flushSync(() => {
      ran = true;
      commit();
    });
  } catch {
    if (!ran) commit();
  }
}

function readAppliedTypography(): string {
  if (typeof document === "undefined") return "";
  const root = document.documentElement;
  return `${root.style.getPropertyValue("--buzz-text-scale")}/${root.dataset.messageDensity ?? "default"}`;
}

function subscribeTypography(notify: () => void): () => void {
  if (
    typeof document === "undefined" ||
    typeof MutationObserver === "undefined"
  ) {
    return () => {};
  }
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style", "data-message-density"],
  });
  return () => observer.disconnect();
}

/** Tracks root text-scale and message-density changes for width-scoped height caching. */
export function useTypographyEnvKey(): string {
  return useSyncExternalStore(
    subscribeTypography,
    readAppliedTypography,
    () => "",
  );
}

/**
 * Subscribes to verified agent owner labels independently of a row's direct
 * profile selection so height signatures invalidate when an owner label changes.
 */
export function useThreadOwnerLabels(
  session: RelaySession,
  rows: readonly ChannelMessage[],
  agents: ReadonlySet<string>,
  resolveName: (id: string, fallback: string) => string,
): ReadonlyMap<string, string> {
  const read = useMemo(() => {
    const authors = new Set(
      rows
        .filter(
          (row) =>
            !row.workflowOwnerId &&
            (row.agentEnvelope || agents.has(row.authorId)),
        )
        .map((row) => row.authorId),
    );
    let labels = new Map<string, string>();
    return () => {
      const next = new Map<string, string>();
      const profiles = session.profiles.snapshot();
      for (const author of authors) {
        const owner = session.profiles.owner?.(author);
        if (!owner || owner === session.viewer) continue;
        const profile = profiles.get(owner);
        if (profile && !profile.nameIsFallback) {
          next.set(author, resolveName(owner, profile.name));
        }
      }
      if (
        next.size !== labels.size ||
        [...next].some(([id, name]) => name !== labels.get(id))
      ) {
        labels = next;
      }
      return labels;
    };
  }, [session, rows, agents, resolveName]);

  return useSyncExternalStore(session.profiles.subscribe, read, read);
}

/** Standard Layer 1 layout-item mapper for projected `ThreadReplyItem`s. */
export function threadReplyLayoutItem(
  item: ThreadReplyItem,
  width: number,
  mediaReview = false,
): LayoutItem {
  return {
    id: item.id,
    sig: item.sig,
    volatile: item.volatile,
    estimate: estimateThreadItemHeight(item, width, mediaReview),
  };
}

export type ThreadVirtualizerCacheScope = Readonly<{
  session: object;
  threadId: string | undefined;
}>;

export type UseThreadVirtualizerOptions<
  T extends Readonly<{ id: string }> = ThreadReplyItem,
> = Readonly<{
  scroller: RefObject<HTMLElement | null>;
  items: readonly T[];
  /** Maps any reply ID (top-level, nested, or folded) to its owning top-level item ID. */
  ownerOf?: ReadonlyMap<string, string> | undefined;
  /** Produces the Layer 1 `LayoutItem` (signature, volatility, height estimate) at `width`. */
  toLayoutItem: (item: T, width: number) => LayoutItem;
  /** Optional width-scoped reopen cache partition. */
  cacheScope?: ThreadVirtualizerCacheScope | undefined;
  /** Optional custom `ThreadHeightCache` instance (defaults to shared session WeakMap cache). */
  heightCache?: ThreadHeightCache | undefined;
  /** Extra environment key segment (e.g. timestamp/mediaReview flags). */
  envKey?: string | undefined;
  /** Defer scroll corrections via `scrollShift` during active input (default `true`). */
  deferScrollCorrection?: boolean | undefined;
  /** Treat omitted items as unloaded rather than deleted. */
  preserveMissing?: boolean | undefined;
  /** Pixel overscan budget per side (default `1000`). */
  overscanPx?: number | undefined;
  /** Runway height multiplier for distant `Jump to latest` (default `1.5`). */
  runwayViewports?: number | undefined;
  /** Optional external active media playback source (Exception 2). */
  activeMedia?: ActiveMediaSource | undefined;
  /** Optional synchronous flush hook (defaults to safe React `flushSync`). */
  beforePaint?: ((commit: () => void) => void) | undefined;
  /** Optional callback invoked when the controller's shared ResizeObserver fires. */
  onResize?: (() => void) | undefined;
}>;

export type ThreadVirtualizerHandle<
  T extends Readonly<{ id: string }> = ThreadReplyItem,
> = Readonly<{
  headerRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLOListElement | null>;
  tailRef: RefObject<HTMLDivElement | null>;
  controller: ThreadScrollController;
  model: ThreadLayoutModel;
  byId: ReadonlyMap<string, T>;
  // Imperative single-owner scroll & virtualization methods
  mountMessage: (messageId: string) => HTMLElement | null;
  ensureMounted: (messageId: string) => Promise<HTMLElement | null>;
  mountAndScrollTo: (
    messageId: string,
    align?: ScrollAlign,
  ) => HTMLElement | null;
  jumpToLatest: () => void;
  scrollNearest: (rowElement: HTMLElement) => void;
  notifyUserDisclosureOrBranchResize: (topLevelId: string) => void;
  followLatest: () => void;
  read: () => void;
  placeRow: (row: HTMLElement, savedTop: number, line?: boolean) => void;
  placeUnread: (row: HTMLElement) => void;
  reveal: (row: HTMLElement) => void;
  revealSent: (messageId: string) => void;
  holdFirstReply: () => void;
  input: () => void;
  ownerNode: (id: string) => HTMLElement | undefined;
  getPlace: () => ReadingPlace | undefined;
  getNaturalScrollTop: () => number;
  getNaturalMaxScroll: () => number;
}>;

/**
 * Layer 3 thin React adapter for the outer thread shell.
 *
 * Intentionally does NOT subscribe the caller to row-window changes; mount
 * `ThreadVirtualList` (or call `useThreadVirtualWindow`) in the inner list so
 * scrolling re-renders ONLY the virtualized reply list, never the thread shell.
 */
export function useThreadVirtualizer<
  T extends Readonly<{ id: string }> = ThreadReplyItem,
>(options: UseThreadVirtualizerOptions<T>): ThreadVirtualizerHandle<T> {
  const {
    scroller,
    items,
    ownerOf,
    toLayoutItem,
    cacheScope,
    heightCache = sharedHeightCache,
    envKey: extraEnvKey = "",
    deferScrollCorrection = true,
    preserveMissing = false,
    overscanPx,
    runwayViewports,
    activeMedia,
    beforePaint = safeFlushSync,
    onResize,
  } = options;

  const headerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);

  const cacheContext = useRef({ cacheScope, heightCache });
  cacheContext.current = { cacheScope, heightCache };
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  const [controller] = useState(() => {
    const layout = new VirtualListLayout((resolvedEnvKey) => {
      const { cacheScope: scope, heightCache: store } = cacheContext.current;
      return scope?.threadId
        ? store.forThread(scope.session, scope.threadId, resolvedEnvKey)
        : undefined;
    });
    return new ThreadScrollController(layout, {
      beforePaint,
      overscanPx,
      runwayViewports,
      activeMedia,
      onResize: () => onResizeRef.current?.(),
    });
  });

  useLayoutEffect(() => {
    controller.setActiveMediaSource(activeMedia);
  }, [controller, activeMedia]);

  const typography = useTypographyEnvKey();
  const fullEnvKey = extraEnvKey ? `${typography}/${extraEnvKey}` : typography;

  const resolvedOwnerOf = useMemo(
    () => ownerOf ?? new Map(items.map((item) => [item.id, item.id])),
    [ownerOf, items],
  );

  const toLayoutItemRef = useRef(toLayoutItem);
  toLayoutItemRef.current = toLayoutItem;

  const model = useMemo<ThreadLayoutModel>(
    () => ({
      ownerOf: resolvedOwnerOf,
      envKey: fullEnvKey,
      preserveMissing,
      deferScrollCorrection,
      atWidth: (width: number) =>
        items.map((item) => toLayoutItemRef.current(item, width)),
    }),
    [
      items,
      resolvedOwnerOf,
      fullEnvKey,
      preserveMissing,
      deferScrollCorrection,
    ],
  );

  const byId = useMemo(
    () => new Map<string, T>(items.map((item) => [item.id, item])),
    [items],
  );

  useLayoutEffect(() => {
    const pane = scroller.current;
    const list = listRef.current;
    const header = headerRef.current;
    const tail = tailRef.current;
    if (pane && list && header && tail) {
      return controller.attach(pane, list, header, tail);
    }
    return undefined;
  }, [scroller, controller]);

  return useMemo<ThreadVirtualizerHandle<T>>(
    () => ({
      headerRef,
      listRef,
      tailRef,
      controller,
      model,
      byId,
      mountMessage: controller.mountMessage,
      ensureMounted: controller.ensureMounted,
      mountAndScrollTo: controller.mountAndScrollTo,
      jumpToLatest: controller.jumpToLatest,
      scrollNearest: controller.scrollNearest,
      notifyUserDisclosureOrBranchResize:
        controller.notifyUserDisclosureOrBranchResize,
      followLatest: controller.followLatest,
      read: controller.read,
      placeRow: controller.placeRow,
      placeUnread: controller.placeUnread,
      reveal: controller.reveal,
      revealSent: controller.revealSent,
      holdFirstReply: controller.holdFirstReply,
      input: controller.input,
      ownerNode: (id: string) => controller.ownerNode(id),
      getPlace: () => controller.place,
      getNaturalScrollTop: () => controller.naturalScrollTop,
      getNaturalMaxScroll: () => controller.naturalMaxScroll,
    }),
    [controller, model, byId],
  );
}

export type ThreadVirtualShellState = Readonly<{
  visible: boolean;
  mode: ThreadScrollMode;
  isPositioning: boolean;
  isFollowing: boolean;
  isAtBottom: boolean;
  showJumpToLatest: boolean;
  targetsReady: boolean;
}>;

/**
 * Coarse shell-level subscription driven by `useSyncExternalStore`.
 * Ignores routine scroll-window / offset updates so the outer thread shell
 * only re-renders when mode, jump-button visibility, or landing targets change.
 */
export function useThreadVirtualShellState(
  controller: ThreadScrollController,
  options: {
    positioningTargets?: readonly string[] | undefined;
    ownerOf?: ReadonlyMap<string, string> | undefined;
  } = {},
): ThreadVirtualShellState {
  const { positioningTargets, ownerOf } = options;
  const targetsRef = useRef({ positioningTargets, ownerOf });
  targetsRef.current = { positioningTargets, ownerOf };

  const cachedRef = useRef<ThreadVirtualShellState | undefined>(undefined);

  const read = () => {
    const snap = controller.getSnapshot();
    const { positioningTargets: targets, ownerOf: map } = targetsRef.current;
    const targetsReady =
      !targets?.length ||
      targets.every((id) => {
        if (map) {
          const owner = map.get(id);
          return !owner || snap.mountedItems.some((item) => item.id === owner);
        }
        return (
          controller.layout.indexOf(id) === undefined ||
          snap.mountedItems.some((item) => item.id === id)
        );
      });

    const prev = cachedRef.current;
    if (
      prev &&
      prev.visible === controller.visible &&
      prev.mode === snap.mode &&
      prev.isPositioning === snap.isPositioning &&
      prev.isFollowing === snap.isFollowing &&
      prev.isAtBottom === snap.isAtBottom &&
      prev.showJumpToLatest === snap.showJumpToLatest &&
      prev.targetsReady === targetsReady
    ) {
      return prev;
    }

    const next: ThreadVirtualShellState = {
      visible: controller.visible,
      mode: snap.mode,
      isPositioning: snap.isPositioning,
      isFollowing: snap.isFollowing,
      isAtBottom: snap.isAtBottom,
      showJumpToLatest: snap.showJumpToLatest,
      targetsReady,
    };
    cachedRef.current = next;
    return next;
  };

  return useSyncExternalStore(controller.subscribe, read, read);
}

/**
 * Inner-list subscription hook driven by `useSyncExternalStore`.
 * Commits layout changes to Layer 2 and re-renders ONLY the reply list when
 * mounted items or offsets change.
 */
export function useThreadVirtualWindow<
  T extends Readonly<{ id: string }> = ThreadReplyItem,
>(
  virtualizer: Pick<ThreadVirtualizerHandle<T>, "controller" | "model">,
  commitOptions: ThreadCommitOptions,
  onBeforeCommit?: (() => void) | undefined,
  onAfterCommit?: (() => void) | undefined,
): ThreadVirtualSnapshot {
  const { controller, model } = virtualizer;
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useLayoutEffect(() => {
    onBeforeCommit?.();
    controller.commit(model, commitOptions);
    onAfterCommit?.();
  });
  return snapshot;
}

export type ThreadVirtualListProps<
  T extends Readonly<{ id: string }> = ThreadReplyItem,
> = Readonly<{
  virtualizer: ThreadVirtualizerHandle<T>;
  active: boolean;
  positioningTargets?: readonly string[] | undefined;
  positioning?: boolean | undefined;
  activeMediaMessageId?: string | undefined;
  onBeforeCommit?: (() => void) | undefined;
  onAfterCommit?: (() => void) | undefined;
  className?: string | undefined;
  renderItem: (
    item: T,
    position: MountedVirtualItem,
    domProps: VirtualItemDomProps,
  ) => ReactNode;
}>;

/**
 * Isolated virtualized `<ol>` surface. Scroll/window/offset updates re-render
 * only this component, leaving the outer thread shell untouched.
 */
export function ThreadVirtualList<
  T extends Readonly<{ id: string }> = ThreadReplyItem,
>({
  virtualizer,
  active,
  positioningTargets,
  positioning,
  activeMediaMessageId,
  onBeforeCommit,
  onAfterCommit,
  className,
  renderItem,
}: ThreadVirtualListProps<T>) {
  const snapshot = useThreadVirtualWindow(
    virtualizer,
    {
      active,
      positioningTargets,
      positioning,
      activeMediaMessageId,
    },
    onBeforeCommit,
    onAfterCommit,
  );

  return (
    <ol
      ref={virtualizer.listRef}
      className={className}
      data-total-top-level={virtualizer.byId.size}
      style={{ height: snapshot.totalHeight }}
    >
      {snapshot.mountedItems.map((mountedItem) => {
        const item = virtualizer.byId.get(mountedItem.id);
        return item
          ? renderItem(item, mountedItem, getVirtualItemProps(mountedItem))
          : null;
      })}
    </ol>
  );
}
