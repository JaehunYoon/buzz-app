import { correctScrollTop } from "../scroll-correction";
import {
  watchBrowserExceptions,
  watchScrollMotion,
  type ActiveMediaSource,
  type BrowserExceptionsReader,
} from "./browser-exceptions";
import {
  computeMountedIndices,
  type LayoutItem,
  type VirtualListLayout,
} from "./geometry";
import {
  captureLandmark,
  findLandmark,
  intersectsViewport,
  landmarkOffset,
  messageElement,
  ownerElement,
  scrollCover,
  type Landmark,
  type ReadingPlace,
} from "./landmark";
import {
  watchThreadMeasurements,
  type ThreadMeasurementsWatcher,
} from "./measurements";
import {
  nearShiftEdge,
  solveScrollTransition,
  type ThreadScrollMode,
} from "./solve-scroll-transition";

export type ScrollAlign = "start" | "center" | "end" | "nearest";

export type ThreadLayoutModel = Readonly<{
  atWidth(width: number): readonly LayoutItem[];
  ownerOf: ReadonlyMap<string, string>;
  envKey?: string | undefined;
  deferScrollCorrection?: boolean | undefined;
  preserveMissing?: boolean | undefined;
}>;

export type ThreadCommitOptions = Readonly<{
  /** Whether this thread view is currently active/visible. */
  active: boolean;
  /**
   * Temporary landing targets during initial positioning, reveal, or
   * Back/Forward restore. Never used as permanent offscreen pins.
   */
  positioningTargets?: readonly string[] | undefined;
  /** Optional explicit positioning flag (also reads `data-positioning` on pane). */
  positioning?: boolean | undefined;
  /** Single active inline media playback message ID (Exception 2). */
  activeMediaMessageId?: string | undefined;
}>;

export type MountedVirtualItem = Readonly<{
  id: string;
  index: number;
  top: number;
}>;

export type ThreadVirtualSnapshot = Readonly<{
  mountedItems: readonly MountedVirtualItem[];
  totalHeight: number;
  mode: ThreadScrollMode;
  isPositioning: boolean;
  isFollowing: boolean;
  isAtBottom: boolean;
  scrollShift: number;
  showJumpToLatest: boolean;
}>;

export type ThreadScrollControllerOptions = Readonly<{
  /** Synchronous flush hook (e.g. React `flushSync`) for before-paint mounts. */
  beforePaint?: ((commit: () => void) => void) | undefined;
  /** Pixel overscan budget per side (~800–1,200 px). Defaults to 1000 px. */
  overscanPx?: number | undefined;
  /** Runway height multiplier for distant `Jump to latest`. Defaults to 1.5 viewports. */
  runwayViewports?: number | undefined;
  /** Optional active media playback source subscription (Exception 2). */
  activeMedia?: ActiveMediaSource | undefined;
  /** Quiet window (ms) before flushing deferred `scrollShift`. Defaults to 150 ms. */
  quietMs?: number | undefined;
  /** Optional callback invoked when the shared ResizeObserver delivers entries. */
  onResize?: (() => void) | undefined;
}>;

const DEFAULT_OVERSCAN_PX = 1000;
const DEFAULT_RUNWAY_VIEWPORTS = 1.5;
const DEFAULT_QUIET_MS = 150;
const RUNWAY_PADDING_PX = 160;
const JUMP_VISIBLE_THRESHOLD_PX = 80;
const BOTTOM_TOLERANCE_PX = 2;
const UPWARD_CANCEL_THRESHOLD_PX = 2;

const EMPTY_SNAPSHOT: ThreadVirtualSnapshot = {
  mountedItems: [],
  totalHeight: 0,
  mode: "positioning",
  isPositioning: true,
  isFollowing: false,
  isAtBottom: false,
  scrollShift: 0,
  showJumpToLatest: false,
};

const identity = (commit: () => void) => commit();

type PendingMountWaiter = {
  messageId: string;
  ownerId: string;
  resolve: (element: HTMLElement | null) => void;
};

type PendingScrollTo = {
  messageId: string;
  ownerId: string;
  align: ScrollAlign;
};

/**
 * Layer 2 single-owner scroll controller & state machine.
 *
 * Owns all 4 scroll modes (`positioning`, `following`, `reading`, `jumping`),
 * measured-only reading landmarks, all programmatic scroll writes (echo-free),
 * macOS WebKit `scrollShift` deferral/flushing, pixel-budget overscan, staging
 * rules, and the 3 narrow browser-held DOM exceptions.
 */
export class ThreadScrollController {
  mode: ThreadScrollMode = "positioning";
  activeInput = false;
  intentGen = 0;
  scrollShift = 0;
  visible = false;

  private readonly beforePaint: (commit: () => void) => void;
  private readonly overscanPx: number;
  private readonly runwayViewports: number;
  private readonly quietMs: number;
  private readonly onResize: (() => void) | undefined;
  private activeMedia: ActiveMediaSource | undefined;
  private activeMediaUnsub: (() => void) | undefined;
  private attachedSignal: AbortSignal | undefined;

  private snapshot: ThreadVirtualSnapshot = EMPTY_SNAPSHOT;
  private readonly listeners = new Set<() => void>();

  private pane: HTMLElement | undefined;
  private list: HTMLElement | undefined;
  private tail: HTMLElement | undefined;
  private measurements: ThreadMeasurementsWatcher | undefined;
  private browserExceptions: BrowserExceptionsReader | undefined;
  private motion: ((intent: number) => void) | undefined;

  private readonly nodes = new Map<string, HTMLElement>();
  private model: ThreadLayoutModel | undefined;
  private applied: ThreadLayoutModel | undefined;
  private positioningTargets: readonly string[] = [];
  private positioningFlag = false;
  private activeMediaMessageId: string | undefined;

  private ledger = { physical: 0, maxScroll: 0 };
  private anchor: Landmark | undefined;
  private origin = 0;
  private tailHeight = 0;
  private upward = 0;
  private widthSince = 0;
  private widthTimer = 0;

  private transitionOwner: string | undefined;
  private holdingTransition = false;
  private sentMessageId: string | undefined;
  private runwayLength: number | undefined;
  private wasActive = false;
  private hadLayout = false;

  private pendingMountWaiter: PendingMountWaiter | undefined;
  private pendingScrollTo: PendingScrollTo | undefined;
  private publishFrame = 0;
  private pendingPublish = false;

  constructor(
    readonly layout: VirtualListLayout,
    options: ThreadScrollControllerOptions = {},
  ) {
    this.beforePaint = options.beforePaint ?? identity;
    this.overscanPx = options.overscanPx ?? DEFAULT_OVERSCAN_PX;
    this.runwayViewports = options.runwayViewports ?? DEFAULT_RUNWAY_VIEWPORTS;
    this.quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
    this.activeMedia = options.activeMedia;
    this.onResize = options.onResize;
  }

  getSnapshot = (): ThreadVirtualSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get following(): boolean {
    return this.mode === "following";
  }

  get isPositioning(): boolean {
    return this.mode === "positioning";
  }

  get naturalScrollTop(): number {
    return this.legal() + this.scrollShift;
  }

  get naturalMaxScroll(): number {
    return this.max() + this.scrollShift;
  }

  /** Current measured-only reading landmark for Back/Forward persistence. */
  get place(): ReadingPlace | undefined {
    const place = this.anchor?.messagePlace ?? this.anchor;
    const pane = this.pane;
    if (!pane || !this.wasActive || !this.shown()) return place;
    const row =
      place &&
      (place.owner ? this.ownerNode(place.id) : messageElement(pane, place.id));
    if (
      this.ledger.physical !== pane.scrollTop ||
      !row ||
      !intersectsViewport(pane, row)
    ) {
      return this.readingLandmark(pane);
    }
    return place;
  }

  setActiveMediaSource(source: ActiveMediaSource | undefined) {
    if (this.activeMedia === source) return;
    this.activeMedia = source;
    this.syncActiveMediaSubscription();
    this.publish();
  }

  private syncActiveMediaSubscription() {
    this.activeMediaUnsub?.();
    this.activeMediaUnsub = undefined;
    if (!this.attachedSignal || this.attachedSignal.aborted) return;
    this.activeMediaUnsub = this.activeMedia?.subscribe?.(() => {
      if (!this.attachedSignal?.aborted) this.publish();
    });
  }

  attach(
    pane: HTMLElement,
    list: HTMLElement,
    header: HTMLElement,
    tail: HTMLElement,
  ): () => void {
    this.pane = pane;
    this.list = list;
    this.tail = tail;

    const events = new AbortController();
    const { signal } = events;
    this.attachedSignal = signal;

    pane.addEventListener("scroll", this.onScroll, { signal, passive: true });
    this.browserExceptions = watchBrowserExceptions(
      pane,
      list,
      () => this.publish(),
      signal,
    );
    this.syncActiveMediaSubscription();
    this.motion = watchScrollMotion(
      pane,
      this.input,
      (generation) => {
        if (generation !== this.intentGen) return;
        this.activeInput = false;
        this.upward = 0;
        this.flushShift();
        if (this.mode === "jumping") this.followLatest();
        else this.reconcile();
      },
      signal,
      { quietMs: this.quietMs },
    );
    this.measurements = watchThreadMeasurements(
      pane,
      list,
      header,
      tail,
      this.nodes,
      (entries) => {
        this.reconcile(entries);
        this.onResize?.();
      },
      signal,
    );

    if (this.model) {
      this.commit(this.model, {
        active: this.wasActive,
        positioningTargets: this.positioningTargets,
        positioning: this.positioningFlag,
        activeMediaMessageId: this.activeMediaMessageId,
      });
    }

    return () => {
      if (this.layout.width > 0) this.layout.saveSettledWidth();
      this.intentGen++;
      this.resolvePendingMount(null);
      this.pendingScrollTo = undefined;
      cancelAnimationFrame(this.publishFrame);
      this.publishFrame = 0;
      this.pendingPublish = false;
      this.activeMediaUnsub?.();
      this.activeMediaUnsub = undefined;
      this.attachedSignal = undefined;
      events.abort();
      window.clearTimeout(this.widthTimer);
      this.activeInput = false;
      this.pane = undefined;
      this.list = undefined;
      this.tail = undefined;
    };
  }

  /**
   * Called after React commits the virtualized list tree. Syncs observed DOM
   * rows, resolves pending async mount/scroll requests, and reconciles layout.
   */
  commit(model: ThreadLayoutModel, options: ThreadCommitOptions) {
    const prevTargets = this.positioningTargets;
    const prevPositioning = this.positioningFlag;
    const prevMediaId = this.activeMediaMessageId;
    this.model = model;
    this.positioningTargets = options.positioningTargets ?? [];
    this.positioningFlag = options.positioning ?? false;
    this.activeMediaMessageId = options.activeMediaMessageId;
    const reshown = options.active && !this.wasActive;
    this.wasActive = options.active;

    const targetsChanged =
      prevTargets.length !== this.positioningTargets.length ||
      this.positioningTargets.some((id, i) => id !== prevTargets[i]);
    const optionsChanged =
      targetsChanged ||
      prevPositioning !== this.positioningFlag ||
      prevMediaId !== this.activeMediaMessageId;

    const added = this.measurements?.sync();
    if (
      !this.visible ||
      model !== this.applied ||
      reshown ||
      optionsChanged ||
      added?.size
    ) {
      this.reconcile(undefined, reshown, added);
    }

    this.checkPendingMount();
    this.checkPendingScrollTo();
  }

  private max(): number {
    return this.pane
      ? Math.max(0, this.pane.scrollHeight - this.pane.clientHeight)
      : 0;
  }

  private legal(): number {
    return Math.max(0, Math.min(this.max(), this.pane?.scrollTop ?? 0));
  }

  private shown(): boolean {
    const el = this.pane;
    if (!el) return false;
    if (el.clientWidth && el.clientHeight) {
      this.hadLayout = true;
      return true;
    }
    return (
      !this.hadLayout &&
      !document.documentElement.clientWidth &&
      !el.closest("[hidden]")
    );
  }

  /**
   * Single gateway for every programmatic scroll write. Records what the
   * platform actually accepted in `ledger` so scroll echoes are ignored.
   */
  private writeScroll(
    kind: "correct" | "instant" | "smooth" | "cancel",
    target: number,
  ) {
    const el = this.pane;
    if (!el || !this.shown()) return;
    const maxScroll = this.max();
    const next = Math.min(maxScroll, Math.max(0, Math.round(target)));
    if (kind === "cancel" || next !== Math.round(this.legal())) {
      if (kind === "correct") {
        correctScrollTop(el, next - el.scrollTop);
      } else if (typeof el.scrollTo === "function") {
        el.scrollTo({
          top: next,
          behavior: kind === "smooth" ? "smooth" : "instant",
        });
      } else {
        el.scrollTop = next;
      }
    }
    this.ledger = { physical: el.scrollTop, maxScroll };
  }

  /**
   * Classifies physical `scrollTop` delta against our last recorded write.
   * Ignores programmatic echoes and browser shrink-clamps near the bottom.
   */
  private classify(reshown = false): number {
    const maxScroll = this.max();
    const physical = this.pane?.scrollTop ?? 0;
    const top = this.legal();
    const expected = Math.max(0, Math.min(maxScroll, this.ledger.physical));
    const clamped =
      maxScroll < this.ledger.maxScroll &&
      this.ledger.physical >= maxScroll &&
      Math.abs(physical - maxScroll) <= 0.5;
    const delta = clamped ? 0 : top - expected;
    this.ledger = { physical, maxScroll };

    if (!delta || reshown || this.mode === "positioning") return 0;
    this.motion?.(this.intentGen);
    // Allow our own smooth jump-to-latest animation to progress downward.
    if (this.mode === "jumping" && delta > 0) return 0;
    this.readerMovement(delta, maxScroll - top);
    return delta;
  }

  private readerMovement(delta: number, remaining: number) {
    this.beginInput();
    if (delta < 0) {
      this.upward -= delta;
      if (this.upward > UPWARD_CANCEL_THRESHOLD_PX) {
        this.mode = "reading";
      }
    } else if (remaining <= BOTTOM_TOLERANCE_PX) {
      this.mode = "following";
      this.upward = 0;
    }
  }

  private capture(preferred?: HTMLElement, line = false, preferReply = false) {
    if (
      !this.pane ||
      !this.visible ||
      this.mode === "positioning" ||
      this.mode === "jumping"
    ) {
      return;
    }
    this.anchor = preferred
      ? captureLandmark(this.pane, preferred, line)
      : this.readingLandmark(this.pane, preferReply);
  }

  private landmarkElement(pane: HTMLElement, anchor: Landmark) {
    return anchor.owner
      ? this.nodes.get(anchor.id)
      : findLandmark(pane, anchor);
  }

  private readingLandmark(
    pane: HTMLElement,
    preferReply = false,
  ): Landmark | undefined {
    const visible = captureLandmark(pane, undefined, false, preferReply);
    if (visible) return visible;
    // A fast scrollbar thumb drag can outrun React; anchor the destination owner
    // until its subtree commits and supplies the intersecting message.
    const offset = this.naturalScrollTop - this.origin;
    const index = this.layout.getRangeForOffsets(
      offset,
      offset + pane.clientHeight,
    ).start;
    const id = this.layout.key(index);
    if (id && offset + pane.clientHeight > 0) {
      return {
        id,
        top: this.layout.start(index) - offset,
        owner: true,
        reply: true,
        line: false,
      };
    }
    return undefined;
  }

  private reconcile(
    entries?: readonly ResizeObserverEntry[],
    reshown = false,
    added?: ReadonlyMap<string, HTMLElement>,
  ) {
    const el = this.pane;
    const list = this.list;
    const model = this.model;
    if (!el || !list || !model) return;

    const wasVisible = this.visible;
    this.visible = this.shown();
    if (!this.visible) {
      if (wasVisible && this.layout.width > 0) this.layout.saveSettledWidth();
      return;
    }

    if (reshown && wasVisible && el.scrollTop !== this.ledger.physical) {
      this.activeInput = false;
      this.writeScroll(
        this.mode === "reading" ? "correct" : "instant",
        this.ledger.physical,
      );
    }

    const wasFollowing = this.following;
    const movement = this.classify(reshown || !wasVisible);
    if (movement && this.anchor) {
      if (wasFollowing) {
        this.capture();
      } else {
        this.anchor.top -= movement;
        const row = this.landmarkElement(el, this.anchor);
        if (!row || !intersectsViewport(el, row)) this.capture();
      }
    }

    const geometry = this.ingestMeasurements(
      el,
      list,
      model,
      !wasVisible,
      entries,
      added,
    );
    const solution = solveScrollTransition(geometry);
    this.applyScrollAndPublish(solution, geometry.row, movement, !wasVisible);
  }

  private hasListRect(rect: DOMRect | undefined): rect is DOMRect {
    return Boolean(rect && (rect.width || rect.height || rect.top));
  }

  private ingestMeasurements(
    el: HTMLElement,
    list: HTMLElement,
    model: ThreadLayoutModel,
    revealed: boolean,
    entries?: readonly ResizeObserverEntry[],
    added?: ReadonlyMap<string, HTMLElement>,
  ) {
    const top = this.legal();
    const paneRect = el.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    const hasListRect = this.hasListRect(listRect);
    const width = listRect.width || list.clientWidth;
    const changed = model !== this.applied || width !== this.layout.width;
    const oldOrigin = this.origin;
    const first = this.layout.getRangeForOffsets(
      top - oldOrigin + this.scrollShift,
      Number.POSITIVE_INFINITY,
    ).start;
    const firstId = this.layout.key(first);
    const oldStart = this.layout.start(first);

    this.origin = hasListRect ? listRect.top - paneRect.top + el.scrollTop : 0;

    if (changed) {
      if (width !== this.layout.width) {
        if (
          this.layout.width > 0 &&
          performance.now() - this.widthSince >= this.quietMs
        ) {
          this.layout.saveSettledWidth();
        }
        this.widthSince = performance.now();
        window.clearTimeout(this.widthTimer);
        this.widthTimer = window.setTimeout(() => {
          if (this.shown()) this.layout.saveSettledWidth();
        }, this.quietMs);
      }
      this.layout.update(width, model.atWidth(width), {
        preserveMissing: model.preserveMissing,
        envKey: model.envKey,
        mountedIds: new Set(this.nodes.keys()),
      });
      this.applied = model;
      if (this.anchor && !this.holdingTransition) {
        this.transitionOwner = model.ownerOf.get(this.anchor.id);
      }
    }

    this.measurements?.ingest(this.layout, changed || revealed, entries, added);

    const tailHeight = this.tail?.getBoundingClientRect().height ?? 0;
    const tailGrew = tailHeight > this.tailHeight;
    this.tailHeight = tailHeight;

    const anchor = this.anchor;
    const row = anchor ? this.landmarkElement(el, anchor) : undefined;
    const deferCorrection =
      !anchor?.line &&
      model.deferScrollCorrection !== false &&
      !!(ownerElement(row ?? null) || (!row && firstId));

    // Keep the previous extent while deferring a reading correction during input
    // so an intermediate shrink cannot clamp `scrollTop` before the solve shifts.
    this.positionRows();
    if (!deferCorrection || !this.activeInput || this.mode !== "reading") {
      this.applyHeight();
    }

    const physicalReadback = el.scrollTop;
    let desiredLandmark = top;
    let unread: Parameters<typeof solveScrollTransition>[0]["unread"];

    if (anchor && row) {
      const at = landmarkOffset(el, row, anchor.line || !!anchor.owner);
      const height = row.getBoundingClientRect().height;
      const desiredTop =
        height > 0 && anchor.top + height <= 0 && !anchor.owner
          ? 0
          : anchor.top;
      desiredLandmark = physicalReadback + at - desiredTop;

      if (anchor.line) {
        const cover = scrollCover(el, row);
        let measuredToEnd = physicalReadback + at - cover >= this.max() - 0.5;
        for (
          let i = this.layout.indexOf(anchor.id) ?? this.layout.count;
          measuredToEnd && i < this.layout.count;
          i++
        ) {
          const ownerId = this.layout.key(i);
          measuredToEnd = !!ownerId && this.nodes.has(ownerId);
        }
        unread = {
          top: at,
          cover,
          measuredToEnd,
          tailGrew,
          viewport: el.clientHeight,
        };
      }
    } else if (firstId && top + el.clientHeight >= oldOrigin) {
      const index = this.layout.indexOf(model.ownerOf.get(firstId) ?? firstId);
      if (index !== undefined) {
        desiredLandmark +=
          this.layout.start(index) - oldStart + this.origin - oldOrigin;
      }
    }

    return {
      row,
      mode: this.mode,
      physicalReadback,
      legalMax: this.max(),
      extentChange:
        this.layout.total -
        this.scrollShift -
        (Number.parseFloat(list.style.height) || 0),
      scrollShift: this.scrollShift,
      origin: this.origin,
      total: this.layout.total,
      activeInput: this.activeInput,
      deferCorrection,
      upward: this.upward,
      desiredLandmark,
      unread,
    };
  }

  private applyScrollAndPublish(
    solution: ReturnType<typeof solveScrollTransition>,
    row: HTMLElement | null | undefined,
    movement: number,
    revealed: boolean,
  ) {
    this.mode = solution.mode;
    if (this.scrollShift !== solution.shift) {
      this.scrollShift = solution.shift;
      this.positionRows();
    }
    this.applyHeight();

    const { target } = solution;
    if (this.mode === "following" || this.mode === "reading") {
      this.writeScroll(this.following ? "instant" : "correct", target);
    } else {
      this.ledger.maxScroll = this.max();
    }

    const anchor = this.anchor;
    const owner = anchor ? this.model?.ownerOf.get(anchor.id) : undefined;
    if (movement || !anchor || (anchor.owner && row)) {
      this.capture(undefined, false, !movement && Boolean(anchor?.reply));
    } else if (anchor.line && this.following && row && this.pane) {
      if (
        landmarkOffset(this.pane, row, true) <
        scrollCover(this.pane, row) - 0.5
      ) {
        this.capture();
      } else {
        this.capture(row, true);
      }
    } else if (row && !anchor.line && (target < 0 || target > this.max())) {
      this.capture(row, anchor.line);
    } else if (!row && (this.following || !owner || this.nodes.has(owner))) {
      this.capture(undefined, false, !this.following && Boolean(anchor.reply));
    }

    if (this.sentMessageId && this.pane) {
      const sent = this.sentMessageId;
      const reply = messageElement(this.pane, sent);
      if (reply) {
        const port = this.pane.getBoundingClientRect();
        const box = reply.getBoundingClientRect();
        const coverTop = port.top + scrollCover(this.pane, reply);
        const clipped =
          (box.top < coverTop && box.bottom < port.bottom) ||
          (box.top > coverTop && box.bottom > port.bottom);
        if (clipped) this.alignNearest(reply);
        const after = reply.getBoundingClientRect();
        this.sentMessageId =
          after.bottom > coverTop && after.top < port.bottom ? undefined : sent;
      }
    }

    this.publish(revealed);
    if (
      !this.holdingTransition &&
      !this.pendingMountWaiter &&
      !this.pendingScrollTo
    ) {
      this.transitionOwner = undefined;
    }
  }

  private positionRows() {
    for (const [id, node] of this.nodes) {
      const index = this.layout.indexOf(id);
      if (index === undefined) continue;
      const top = `${this.layout.start(index) - this.scrollShift}px`;
      if (node.style.top !== top) node.style.top = top;
    }
  }

  private applyHeight() {
    const height = `${Math.max(0, this.layout.total - this.scrollShift)}px`;
    if (this.list && this.list.style.height !== height) {
      this.list.style.height = height;
    }
  }

  private nearShiftEdge(): boolean {
    return nearShiftEdge(
      this.scrollShift,
      this.legal(),
      this.origin,
      this.layout.total,
    );
  }

  private flushShift() {
    if (!this.scrollShift || !this.visible) return;
    const absolute = this.legal() + this.scrollShift;
    this.scrollShift = 0;
    this.positionRows();
    this.applyHeight();
    this.writeScroll("correct", absolute);
    if (absolute < 0 || absolute > this.max()) this.capture();
  }

  private onScroll = () => {
    if (!this.shown()) return;
    const movement = this.classify();
    if (!this.activeInput || this.mode !== "reading" || this.nearShiftEdge()) {
      this.flushShift();
    }
    if (movement) this.capture();
    this.publish();
  };

  private beginInput() {
    if (this.mode === "jumping") {
      this.writeScroll("cancel", this.legal());
      this.mode = "reading";
      this.runwayLength = undefined;
      this.capture();
    }
    if (this.mode === "positioning") this.mode = "reading";
    if (!this.activeInput) {
      this.intentGen++;
      this.motion?.(this.intentGen);
      this.upward = 0;
    }
    this.activeInput = true;
  }

  input = () => {
    if (!this.visible) return;
    this.beginInput();
    this.publish();
  };

  /**
   * Anchors the first visible reply before requesting an older history page
   * when the thread root is currently in view.
   */
  holdFirstReply = () => {
    if (
      (this.mode !== "reading" && this.max() > BOTTOM_TOLERANCE_PX) ||
      this.anchor?.line ||
      !this.pane ||
      !this.list
    ) {
      return;
    }
    if (
      this.mode === "reading" &&
      this.anchor &&
      this.model?.ownerOf.has(this.anchor.id)
    ) {
      return;
    }
    const pane = this.pane;
    const portTop = pane.getBoundingClientRect().top;
    for (const node of this.list.querySelectorAll<HTMLElement>(
      "[data-message-id]",
    )) {
      if (
        !node.closest("[hidden]") &&
        node.getBoundingClientRect().bottom > portTop
      ) {
        this.mode = "reading";
        this.capture(node);
        return;
      }
    }
  };

  private navigate(mode: ThreadScrollMode) {
    this.intentGen++;
    if (this.mode === "jumping") this.writeScroll("cancel", this.legal());
    this.flushShift();
    this.mode = mode;
    this.activeInput = false;
    this.upward = 0;
    this.runwayLength = undefined;
    this.sentMessageId = undefined;
    this.pendingScrollTo = undefined;
    this.anchor = undefined;
    this.ledger = {
      physical: this.pane?.scrollTop ?? 0,
      maxScroll: this.max(),
    };
  }

  read = () => {
    this.navigate("reading");
    this.capture();
    this.publish();
  };

  followLatest = () => {
    this.navigate("following");
    this.writeScroll("instant", this.max());
    this.capture();
    this.publish();
  };

  placeRow = (row: HTMLElement, savedTop: number, line = false) => {
    if (!this.pane) return;
    this.navigate("reading");
    const height = row.getBoundingClientRect().height;
    const shownTop = height > 0 && savedTop + height <= 0 ? 0 : savedTop;
    const target =
      this.pane.scrollTop +
      landmarkOffset(this.pane, row, line || row.dataset.owner !== undefined) -
      shownTop;
    this.writeScroll("instant", target);
    this.capture(row, line);
    if (this.anchor) {
      if (line) this.anchor.top = shownTop;
      else if (target >= 0 && target <= this.max()) {
        this.anchor.top += this.legal() - target;
      }
    }
    this.publish();
    if (line) {
      const intent = this.intentGen;
      requestAnimationFrame(() => {
        if (intent === this.intentGen) this.reconcile();
      });
    }
  };

  reveal = (row: HTMLElement) => {
    if (!this.pane) return;
    const inset = landmarkOffset(row, row, false);
    this.placeRow(row, scrollCover(this.pane, row) + inset);
  };

  placeUnread = (row: HTMLElement) => {
    if (this.pane) this.placeRow(row, scrollCover(this.pane, row), true);
  };

  revealSent = (id: string) => {
    this.sentMessageId = id;
    this.reconcile();
  };

  scrollNearest = (row: HTMLElement) => {
    this.alignNearest(row);
    this.publish();
  };

  private alignNearest(row: HTMLElement) {
    const pane = this.pane;
    if (!pane) return;
    this.navigate(this.following ? "following" : "reading");
    const rect = row.getBoundingClientRect();
    const port = pane.getBoundingClientRect();
    const above = rect.top - port.top - scrollCover(pane, row);
    const below = rect.bottom - port.bottom;
    const drift =
      above < 0 && below < 0
        ? Math.max(above, below)
        : above > 0 && below > 0
          ? Math.min(above, below)
          : 0;

    const before = this.legal();
    this.writeScroll("instant", before + drift);
    const delta = this.legal() - before;
    if (delta && row.contains(document.activeElement)) {
      this.readerMovement(delta, this.max() - this.legal());
    }
    if (delta && this.max() - this.legal() > BOTTOM_TOLERANCE_PX) {
      this.mode = "reading";
    }
    this.capture();
  }

  /**
   * Distant `Jump to latest`: pre-mounts and measures the bottom ~1.5-viewport
   * runway first, then teleports onto that runway and smooth-scrolls the final
   * stretch (instant when `prefers-reduced-motion: reduce`).
   */
  jumpToLatest = () => {
    const el = this.pane;
    if (!el || !this.shown()) return;
    el.focus({ preventScroll: true });
    this.navigate("jumping");
    const intent = this.intentGen;
    const reduced =
      typeof window !== "undefined" &&
      !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    this.runwayLength = reduced ? 0 : this.runwayViewports * el.clientHeight;
    this.beforePaint(() => this.publish());
    if (reduced) {
      this.followLatest();
      return;
    }
    const run = () => {
      if (this.intentGen !== intent || this.mode !== "jumping") return;
      const landing = this.max() - (this.runwayLength ?? 0);
      if (landing > this.legal()) this.writeScroll("instant", landing);
      this.writeScroll("smooth", this.max());
      this.motion?.(intent);
    };
    if (this.max() - this.runwayLength > this.legal()) {
      requestAnimationFrame(run);
    } else {
      run();
    }
  };

  ownerNode(id: string): HTMLElement | undefined {
    return this.nodes.get(this.model?.ownerOf.get(id) ?? id);
  }

  /**
   * Synchronously ensures the owner of `messageId` is mounted via `beforePaint`
   * (e.g. React `flushSync`) and returns the message element if present.
   */
  mountMessage = (messageId: string): HTMLElement | null => {
    if (!this.pane) return null;
    const existing = messageElement(this.pane, messageId);
    if (existing) return existing;

    const owner = this.model?.ownerOf.get(messageId) ?? messageId;
    if (this.layout.indexOf(owner) !== undefined && !this.nodes.has(owner)) {
      this.transitionOwner = owner;
      this.holdingTransition = true;
      try {
        this.beforePaint(() => this.publish());
      } finally {
        this.holdingTransition = false;
      }
    }
    return messageElement(this.pane, messageId) ?? null;
  };

  /**
   * Ensures the owner of `messageId` is mounted and resolves with its DOM
   * element once committed. Immediately resolves when mounted synchronously.
   */
  ensureMounted = (messageId: string): Promise<HTMLElement | null> => {
    if (!this.pane) return Promise.resolve(null);
    const immediate = this.mountMessage(messageId);
    if (immediate) return Promise.resolve(immediate);

    const ownerId = this.model?.ownerOf.get(messageId) ?? messageId;
    if (this.layout.indexOf(ownerId) === undefined) {
      return Promise.resolve(null);
    }

    this.resolvePendingMount(null);
    return new Promise<HTMLElement | null>((resolve) => {
      this.pendingMountWaiter = { messageId, ownerId, resolve };
      this.transitionOwner = ownerId;
      this.publish();
    });
  };

  /**
   * Ensures `messageId` is mounted and aligns it in the scrollport via this
   * single-owner scroll controller.
   */
  mountAndScrollTo = (
    messageId: string,
    align: ScrollAlign = "start",
  ): HTMLElement | null => {
    if (!this.pane) return null;
    const row = this.mountMessage(messageId);
    if (row) {
      this.applyAlign(row, align);
      return row;
    }

    const ownerId = this.model?.ownerOf.get(messageId) ?? messageId;
    if (this.layout.indexOf(ownerId) === undefined) return null;

    this.pendingScrollTo = { messageId, ownerId, align };
    this.transitionOwner = ownerId;
    this.publish();
    return null;
  };

  /**
   * Invalidates ONLY the named top-level item's cached height (never the whole
   * thread) when a user toggles a branch or row disclosure, then reconciles.
   */
  notifyUserDisclosureOrBranchResize = (topLevelId: string) => {
    const owner = this.model?.ownerOf.get(topLevelId) ?? topLevelId;
    const mounted = this.nodes.has(owner);
    const invalidated = this.layout.invalidate(owner, {
      preserveHeight: mounted,
    });
    if (!invalidated) return;
    if (mounted) {
      this.reconcile();
    } else {
      this.positionRows();
      this.applyHeight();
      this.publish();
    }
  };

  private applyAlign(row: HTMLElement, align: ScrollAlign) {
    const pane = this.pane;
    if (!pane) return;
    if (align === "start") {
      this.reveal(row);
      return;
    }
    if (align === "nearest") {
      this.scrollNearest(row);
      return;
    }
    const rect = row.getBoundingClientRect();
    const port = pane.getBoundingClientRect();
    const cover = scrollCover(pane, row);
    const desiredRowTop =
      align === "center"
        ? Math.max(cover, (pane.clientHeight - rect.height) / 2)
        : Math.max(cover, pane.clientHeight - rect.height);
    const target = pane.scrollTop + (rect.top - port.top) - desiredRowTop;
    this.navigate("reading");
    this.writeScroll("instant", target);
    this.capture(row);
    this.publish();
  }

  private resolvePendingMount(element: HTMLElement | null) {
    const waiter = this.pendingMountWaiter;
    if (!waiter) return;
    this.pendingMountWaiter = undefined;
    waiter.resolve(element);
  }

  private checkPendingMount() {
    const waiter = this.pendingMountWaiter;
    if (!waiter || !this.pane) return;
    const found = messageElement(this.pane, waiter.messageId);
    if (found) {
      this.resolvePendingMount(found);
      if (!this.pendingScrollTo && !this.holdingTransition) {
        this.transitionOwner = undefined;
      }
      return;
    }
    if (this.layout.indexOf(waiter.ownerId) === undefined) {
      this.resolvePendingMount(null);
    }
  }

  private checkPendingScrollTo() {
    const pending = this.pendingScrollTo;
    if (!pending || !this.pane) return;
    const found = messageElement(this.pane, pending.messageId);
    if (found) {
      this.pendingScrollTo = undefined;
      this.applyAlign(found, pending.align);
      if (!this.pendingMountWaiter && !this.holdingTransition) {
        this.transitionOwner = undefined;
      }
      return;
    }
    if (this.layout.indexOf(pending.ownerId) === undefined) {
      this.pendingScrollTo = undefined;
    }
  }

  private publish(force = false) {
    if (!this.pane || !this.visible) return;
    const vh = this.pane.clientHeight;
    const paneRect = this.pane.getBoundingClientRect();
    const listRect = this.list?.getBoundingClientRect();
    const start =
      (this.hasListRect(listRect)
        ? paneRect.top - listRect.top
        : Math.min(
            this.legal() - this.origin,
            Math.max(0, this.layout.total - vh),
          )) + this.scrollShift;

    const landingFloor =
      this.mode === "jumping" &&
      this.runwayLength !== undefined &&
      this.legal() >= this.max() - this.runwayLength - 1
        ? this.max() - this.runwayLength - this.origin - RUNWAY_PADDING_PX
        : Number.NEGATIVE_INFINITY;

    const hidingInitialPositioning =
      this.mode === "positioning" &&
      (this.positioningFlag || this.pane.hasAttribute("data-positioning"));

    const range = hidingInitialPositioning
      ? { start: 0, end: 0 }
      : this.layout.getRangeForOffsets(
          Math.max(start - this.overscanPx, landingFloor),
          start + vh + this.overscanPx,
        );

    const effectiveMediaId =
      this.activeMediaMessageId ?? this.activeMedia?.getActiveMessageId();
    const exceptions = this.browserExceptions?.(
      this.layout,
      this.model?.ownerOf,
      effectiveMediaId,
    );
    const retained = new Set<number>(exceptions?.indices ?? []);

    // Temporary staging targets only (landing targets, sent reveal, logical mount).
    for (const id of [
      ...this.positioningTargets,
      this.sentMessageId,
      this.transitionOwner,
      this.pendingMountWaiter?.ownerId,
      this.pendingScrollTo?.ownerId,
    ]) {
      if (id === undefined) continue;
      const ownerId = this.model?.ownerOf.get(id) ?? id;
      const index = this.layout.indexOf(ownerId);
      if (index !== undefined) retained.add(index);
    }

    // Staging rule (b): distant Jump to latest runway.
    if (this.runwayLength !== undefined) {
      const landing = this.layout.getRangeForOffsets(
        this.max() - this.runwayLength - this.origin - RUNWAY_PADDING_PX,
        Number.POSITIVE_INFINITY,
      );
      for (let i = landing.start; i < landing.end; i++) retained.add(i);
    }

    const mountedItems: MountedVirtualItem[] = computeMountedIndices(
      range,
      retained,
      this.layout.count,
    ).flatMap((index) => {
      const id = this.layout.key(index);
      return id === undefined
        ? []
        : [{ id, index, top: this.layout.start(index) - this.scrollShift }];
    });

    const totalHeight = Math.max(0, this.layout.total - this.scrollShift);
    const isPositioning = this.mode === "positioning";
    const isFollowing = this.mode === "following";
    const isAtBottom =
      !isPositioning &&
      (isFollowing || this.max() - this.legal() <= BOTTOM_TOLERANCE_PX);
    const showJumpToLatest =
      this.mode !== "jumping" &&
      !isPositioning &&
      this.max() - this.legal() >= JUMP_VISIBLE_THRESHOLD_PX;

    const prev = this.snapshot;
    if (
      !force &&
      prev.mode === this.mode &&
      prev.scrollShift === this.scrollShift &&
      prev.showJumpToLatest === showJumpToLatest &&
      prev.isAtBottom === isAtBottom &&
      prev.totalHeight === totalHeight &&
      prev.mountedItems.length === mountedItems.length &&
      mountedItems.every(
        (item, i) =>
          item.id === prev.mountedItems[i]?.id &&
          item.index === prev.mountedItems[i]?.index &&
          item.top === prev.mountedItems[i]?.top,
      )
    ) {
      if (this.pendingPublish && !this.measurements?.delivering) {
        this.notifyListeners();
      }
      return;
    }

    this.snapshot = {
      mountedItems,
      totalHeight,
      mode: this.mode,
      isPositioning,
      isFollowing,
      isAtBottom,
      scrollShift: this.scrollShift,
      showJumpToLatest,
    };

    this.pane.dataset.scrollMode = this.mode;
    this.pane.dataset.scrollShift = String(this.scrollShift);
    this.pane.dataset.mountedTopLevel = String(mountedItems.length);

    this.notifyListeners();
  }

  /**
   * Notifies React store subscribers. Inside a ResizeObserver delivery, defers
   * listener delivery to the next animation frame so React commits (and their
   * SyncLane microtasks) never mutate observed boxes during the RO loop.
   */
  private notifyListeners() {
    if (this.measurements?.delivering) {
      this.pendingPublish = true;
      if (!this.publishFrame) {
        this.publishFrame = requestAnimationFrame(() => {
          this.publishFrame = 0;
          if (
            !this.pendingPublish ||
            !this.attachedSignal ||
            this.attachedSignal.aborted
          ) {
            return;
          }
          this.pendingPublish = false;
          for (const listener of [...this.listeners]) listener();
        });
      }
      return;
    }
    if (this.publishFrame) {
      cancelAnimationFrame(this.publishFrame);
      this.publishFrame = 0;
    }
    this.pendingPublish = false;
    for (const listener of [...this.listeners]) listener();
  }
}
