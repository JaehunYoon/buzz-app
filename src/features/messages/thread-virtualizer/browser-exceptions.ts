import type { IndexRange, VirtualListLayout } from "./geometry";
import { ownerElement } from "./landmark";

/**
 * Optional external source for the single active inline media playback slot
 * (e.g. a shared audio/voice/video playback arbiter).
 */
export type ActiveMediaSource = Readonly<{
  getActiveMessageId(): string | undefined;
  subscribe?(listener: () => void): () => void;
}>;

export type BrowserExceptionsSnapshot = Readonly<{
  /** Union of indices held by the 3 narrow browser exceptions. */
  indices: ReadonlySet<number>;
  /** Exception 1: at most 1 top-level row containing native DOM focus. */
  focusIndex: number | undefined;
  /** Exception 2: at most 1 top-level row owning active inline media playback. */
  mediaIndex: number | undefined;
  /** Exception 3: contiguous top-level index interval `[start, end)` for live text selection. */
  selectionRange: IndexRange | undefined;
}>;

export type BrowserExceptionsReader = (
  layout: VirtualListLayout,
  ownerOf: ReadonlyMap<string, string> | undefined,
  activeMediaMessageId?: string | undefined,
) => BrowserExceptionsSnapshot;

const MEDIA_RELEASE_EVENTS = ["pause", "ended", "error", "emptied"] as const;

/**
 * Watches the 3 strictly bounded browser-held DOM exceptions (zero generic `keepMounted`):
 * 1. 1-row native focus exception (`document.activeElement`).
 * 2. Single active inline media playback slot (injected arbiter or single DOM media element).
 * 3. Contiguous live text selection interval until selection collapses.
 */
export function watchBrowserExceptions(
  pane: HTMLElement,
  list: HTMLElement,
  refresh: () => void,
  signal: AbortSignal,
  activeMedia?: ActiveMediaSource,
): BrowserExceptionsReader {
  // Single active DOM media slot (fallback for inline <audio>/<video> / plugin players).
  let activeDomMedia: HTMLMediaElement | undefined = [
    ...pane.querySelectorAll<HTMLMediaElement>("audio, video"),
  ].find((media) => !media.paused && !media.ended);

  const onPlay = (event: Event) => {
    if (!(event.target instanceof HTMLMediaElement)) return;
    if (!pane.contains(event.target)) return;
    activeDomMedia = event.target;
    refresh();
  };

  const onRelease = (event: Event) => {
    if (!(event.target instanceof HTMLMediaElement)) return;
    if (activeDomMedia === event.target) {
      activeDomMedia = undefined;
      refresh();
    }
  };

  pane.addEventListener("play", onPlay, { signal, capture: true });
  for (const eventName of MEDIA_RELEASE_EVENTS) {
    pane.addEventListener(eventName, onRelease, { signal, capture: true });
  }

  document.addEventListener("selectionchange", refresh, { signal });
  pane.addEventListener("focusin", refresh, { signal });
  pane.addEventListener(
    "focusout",
    () => {
      queueMicrotask(() => {
        if (!signal.aborted) refresh();
      });
    },
    { signal },
  );

  const unsubscribeMedia = activeMedia?.subscribe?.(() => {
    if (!signal.aborted) refresh();
  });
  if (unsubscribeMedia) {
    signal.addEventListener("abort", unsubscribeMedia, { once: true });
  }

  return (layout, ownerOf, activeMediaMessageId) => {
    const indices = new Set<number>();
    const ownerIndexOfNode = (node: Node | null): number | undefined => {
      const owner = ownerElement(node);
      const id = owner?.dataset.owner;
      return id && list.contains(owner) ? layout.indexOf(id) : undefined;
    };

    // 1. 1-row native focus exception.
    const focusIndex = ownerIndexOfNode(document.activeElement);
    if (focusIndex !== undefined) indices.add(focusIndex);

    // 2. Single active inline media playback slot (at most one row).
    let mediaIndex: number | undefined;
    const externalMediaId =
      activeMediaMessageId ?? activeMedia?.getActiveMessageId();
    if (externalMediaId !== undefined) {
      const ownerId = ownerOf?.get(externalMediaId) ?? externalMediaId;
      mediaIndex = layout.indexOf(ownerId);
    } else if (activeDomMedia) {
      if (
        !pane.contains(activeDomMedia) ||
        activeDomMedia.paused ||
        activeDomMedia.ended
      ) {
        activeDomMedia = undefined;
      } else {
        mediaIndex = ownerIndexOfNode(activeDomMedia);
      }
    }
    if (mediaIndex !== undefined) indices.add(mediaIndex);

    // 3. Contiguous live text selection interval across the reply list.
    let selectionRange: IndexRange | undefined;
    const selection = document.getSelection();
    if (
      layout.count > 0 &&
      selection &&
      selection.rangeCount > 0 &&
      !selection.isCollapsed
    ) {
      const resolveEndpoint = (
        node: Node,
        offset: number,
        isStart: boolean,
      ): number => {
        let target: Node | null = node;
        if (target === list) {
          target = list.childNodes.item(isStart ? offset : offset - 1);
        }
        if (!target) return isStart ? layout.count : -1;
        const owned = ownerIndexOfNode(target);
        if (owned !== undefined) return owned;

        const position = list.compareDocumentPosition(target);
        if (position & Node.DOCUMENT_POSITION_CONTAINS) {
          const child = target.childNodes.item(isStart ? offset : offset - 1);
          if (!child) return isStart ? layout.count : -1;
          if (child === list || child.contains(list)) {
            return isStart ? 0 : layout.count - 1;
          }
          const childPos = list.compareDocumentPosition(child);
          if (childPos & Node.DOCUMENT_POSITION_PRECEDING) {
            return isStart ? 0 : -1;
          }
          if (childPos & Node.DOCUMENT_POSITION_FOLLOWING) {
            return isStart ? layout.count : layout.count - 1;
          }
          return isStart ? 0 : layout.count - 1;
        }
        if (position & Node.DOCUMENT_POSITION_PRECEDING) {
          return isStart ? 0 : -1;
        }
        if (position & Node.DOCUMENT_POSITION_FOLLOWING) {
          return isStart ? layout.count : layout.count - 1;
        }
        return isStart ? layout.count : -1;
      };

      let minSelected = layout.count;
      let maxSelected = -1;
      for (let r = 0; r < selection.rangeCount; r++) {
        const range = selection.getRangeAt(r);
        if (
          !range.intersectsNode(list) ||
          (range.endContainer === list && range.endOffset === 0) ||
          (range.startContainer === list &&
            range.startOffset >= list.childNodes.length)
        ) {
          continue;
        }
        const first = resolveEndpoint(
          range.startContainer,
          range.startOffset,
          true,
        );
        const last = resolveEndpoint(
          range.endContainer,
          range.endOffset,
          false,
        );
        if (first <= last) {
          minSelected = Math.min(minSelected, Math.max(0, first));
          maxSelected = Math.max(maxSelected, Math.min(layout.count - 1, last));
        }
      }

      if (minSelected <= maxSelected) {
        selectionRange = { start: minSelected, end: maxSelected + 1 };
        for (let i = minSelected; i <= maxSelected; i++) indices.add(i);
      }
    }

    return { indices, focusIndex, mediaIndex, selectionRange };
  };
}

/**
 * Tracks active scroll/momentum gestures and calls `settle(generation)` once
 * input goes quiet (no held pointer/touch, quiet window elapsed, and physical
 * `scrollTop` stationary across two consecutive animation frames).
 * Continuous wheel noise against a stationary edge settles after `edgeWatchdogMs`.
 */
export function watchScrollMotion(
  pane: HTMLElement,
  onInput: () => void,
  settle: (generation: number) => void,
  signal: AbortSignal,
  options: { quietMs?: number; edgeWatchdogMs?: number } = {},
) {
  const quietMs = options.quietMs ?? 150;
  const edgeWatchdogMs = options.edgeWatchdogMs ?? 500;
  let lastWheel = 0;
  let lastOffset = 0;
  let timer = 0;
  let raf = 0;
  let touches = 0;
  let pending = false;
  let generation = 0;
  const pointers = new Set<number>();

  const remainingDelay = () => {
    const atEdge =
      pane.scrollTop <= 0 ||
      pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
    const deadline = Math.max(lastWheel, lastOffset) + quietMs;
    const bounded = atEdge
      ? Math.min(deadline, lastOffset + edgeWatchdogMs)
      : deadline;
    return bounded - performance.now();
  };

  const scheduleCheck = () => {
    if (
      timer ||
      raf ||
      !pending ||
      pointers.size ||
      touches ||
      signal.aborted
    ) {
      return;
    }
    timer = window.setTimeout(
      () => {
        timer = 0;
        if (remainingDelay() > 0 || pointers.size || touches) {
          scheduleCheck();
          return;
        }
        raf = requestAnimationFrame(() => {
          const before = pane.scrollTop;
          const started = generation;
          raf = requestAnimationFrame(() => {
            raf = 0;
            if (pane.scrollTop !== before) lastOffset = performance.now();
            if (
              started !== generation ||
              remainingDelay() > 0 ||
              pointers.size ||
              touches
            ) {
              scheduleCheck();
              return;
            }
            pending = false;
            settle(started);
          });
        });
      },
      Math.max(0, Math.ceil(remainingDelay())),
    );
  };

  const listenerOpts = { signal, passive: true };
  pane.addEventListener("scrollend", scheduleCheck, listenerOpts);
  pane.addEventListener(
    "wheel",
    () => {
      lastWheel = performance.now();
      onInput();
    },
    listenerOpts,
  );
  pane.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0) return;
      pointers.add(event.pointerId);
      onInput();
    },
    listenerOpts,
  );

  const releasePointer = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    scheduleCheck();
  };
  window.addEventListener("pointerup", releasePointer, listenerOpts);
  window.addEventListener("pointercancel", releasePointer, listenerOpts);

  const clearPointers = () => {
    pointers.clear();
    scheduleCheck();
  };
  for (const eventName of ["blur", "contextmenu", "dragstart"] as const) {
    window.addEventListener(eventName, clearPointers, listenerOpts);
  }
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!event.buttons) clearPointers();
    },
    listenerOpts,
  );

  const onTouch = (event: TouchEvent) => {
    touches = event.touches?.length ?? 0;
    if (touches || event.type === "touchmove") onInput();
    else scheduleCheck();
  };
  for (const eventName of [
    "touchstart",
    "touchmove",
    "touchend",
    "touchcancel",
  ] as const) {
    pane.addEventListener(eventName, onTouch, listenerOpts);
  }

  signal.addEventListener(
    "abort",
    () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
    },
    { once: true },
  );

  return (intent: number) => {
    generation = intent;
    lastOffset = performance.now();
    pending = true;
    scheduleCheck();
  };
}
