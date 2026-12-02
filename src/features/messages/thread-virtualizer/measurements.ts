import type { VirtualListLayout } from "./geometry";

export type ThreadMeasurementsWatcher = Readonly<{
  readonly delivering: boolean;
  /** Reconcile observed `[data-owner]` elements against `list.children`. Returns newly attached nodes. */
  sync(): ReadonlyMap<string, HTMLElement>;
  /** Feed measured border-box heights into Layer 1 layout. */
  ingest(
    layout: VirtualListLayout,
    measureAll: boolean,
    entries?: readonly ResizeObserverEntry[],
    added?: ReadonlyMap<string, HTMLElement>,
  ): void;
}>;

/**
 * Single shared `ResizeObserver` for the thread scroller, header, tail, and
 * mounted `[data-owner]` rows. Siblings mounted synchronously during a
 * ResizeObserver delivery are measured immediately and registered for ongoing
 * observation on the next animation frame so the browser never hits the
 * ResizeObserver loop depth limit.
 */
export function watchThreadMeasurements(
  pane: HTMLElement,
  list: HTMLElement,
  header: HTMLElement,
  tail: HTMLElement,
  nodes: Map<string, HTMLElement>,
  deliver: (entries: readonly ResizeObserverEntry[]) => void,
  signal: AbortSignal,
): ThreadMeasurementsWatcher {
  let delivering = false;
  let deferObserve = false;
  let frame = 0;
  const pendingObserve = new Set<HTMLElement>();

  const observer =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver((entries) => {
          delivering = true;
          deferObserve = true;
          try {
            deliver(entries);
          } finally {
            delivering = false;
            queueMicrotask(() => {
              deferObserve = false;
            });
          }
        });

  const observe = (node: HTMLElement) =>
    observer?.observe(node, { box: "border-box" });

  for (const node of [pane, header, tail]) observe(node);

  signal.addEventListener(
    "abort",
    () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      pendingObserve.clear();
      nodes.clear();
      deferObserve = false;
    },
    { once: true },
  );

  return {
    get delivering() {
      return delivering;
    },
    sync() {
      const added = new Map<string, HTMLElement>();
      for (const [id, node] of nodes) {
        if (node.parentElement === list && node.dataset.owner === id) continue;
        observer?.unobserve?.(node);
        pendingObserve.delete(node);
        nodes.delete(id);
      }
      for (const node of list.children) {
        if (!(node instanceof HTMLElement)) continue;
        const id = node.dataset.owner;
        if (id === undefined || nodes.get(id) === node) continue;
        nodes.set(id, node);
        added.set(id, node);
        if (delivering || deferObserve) pendingObserve.add(node);
        else observe(node);
      }
      if (pendingObserve.size > 0 && !frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          for (const node of pendingObserve) {
            if (node.isConnected && node.parentElement === list) observe(node);
          }
          pendingObserve.clear();
        });
      }
      return added;
    },
    ingest(layout, measureAll, entries, added) {
      const hasLayout = pane.clientWidth > 0 && pane.clientHeight > 0;
      if (measureAll || !entries) {
        const source = measureAll ? nodes : added;
        if (!source) return;
        for (const [id, node] of source) {
          const height = node.getBoundingClientRect().height;
          if (height > 0 || hasLayout) layout.measure(id, height);
        }
        return;
      }
      for (const entry of entries) {
        const node = entry.target;
        if (!(node instanceof HTMLElement)) continue;
        const id = node.dataset.owner;
        if (id !== undefined && nodes.get(id) === node) {
          const height =
            entry.borderBoxSize?.[0]?.blockSize ??
            node.getBoundingClientRect().height;
          if (height > 0 || hasLayout) layout.measure(id, height);
        }
      }
    },
  };
}
