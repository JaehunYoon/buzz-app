import {
  normalizeWidthBucket,
  type CacheableHeightEntry,
  type ThreadHeightStore,
} from "./height-cache";

/** All offsets are raw CSS pixels. Ranges are half-open: `[start, end)`. */
export type IndexRange = Readonly<{ start: number; end: number }>;

export type LayoutItem = Readonly<{
  id: string;
  sig: number;
  volatile: boolean;
  estimate: number;
}>;

export type LayoutUpdateOptions = Readonly<{
  /** When true, omitted items are treated as unloaded rather than deleted. */
  preserveMissing?: boolean | undefined;
  /** Rendering environment key (e.g. text scale, density, media review). */
  envKey?: string | undefined;
  /**
   * Currently mounted item IDs. When a mounted item's signature changes at the
   * same width, retain its last measured height for the current commit until
   * ResizeObserver measures the new height (preventing an estimate-bounce flash),
   * while marking its signature stale so it will not be persisted until remeasured.
   */
  mountedIds?: ReadonlySet<string> | undefined;
}>;

type HeightRecord = {
  id: string;
  index: number;
  estimate: number;
  height: number;
  measuredSig: number | undefined;
  version: number;
  sig: number;
  volatile: boolean;
};

/**
 * Iterative bottom-up segment tree over `Float64Array`.
 * Provides O(log N) point updates, O(log N) prefix sums, O(1) total height,
 * and O(log N) offset-to-index lookup with zero cumulative floating-point drift.
 */
export class PrefixSumTree {
  private tree = new Float64Array(2);
  private size = 1;
  private length = 0;

  get count(): number {
    return this.length;
  }

  get total(): number {
    return this.length > 0 ? (this.tree[1] ?? 0) : 0;
  }

  reset(heights: readonly number[]) {
    const n = heights.length;
    this.length = n;
    let size = 1;
    while (size < n) size <<= 1;
    this.size = size;
    if (this.tree.length < size * 2) {
      this.tree = new Float64Array(size * 2);
    }
    const tree = this.tree;
    for (let i = 0; i < n; i++) {
      const value = heights[i] ?? 0;
      tree[size + i] = value > 0 && Number.isFinite(value) ? value : 0;
    }
    tree.fill(0, size + n, size * 2);
    for (let p = size - 1; p >= 1; p--) {
      tree[p] = (tree[p << 1] ?? 0) + (tree[(p << 1) | 1] ?? 0);
    }
  }

  set(index: number, value: number) {
    if (index < 0 || index >= this.length) return;
    const safe = value > 0 && Number.isFinite(value) ? value : 0;
    let p = this.size + index;
    if (this.tree[p] === safe) return;
    this.tree[p] = safe;
    for (p >>= 1; p >= 1; p >>= 1) {
      this.tree[p] = (this.tree[p << 1] ?? 0) + (this.tree[(p << 1) | 1] ?? 0);
    }
  }

  get(index: number): number {
    if (index < 0 || index >= this.length) return 0;
    return this.tree[this.size + index] ?? 0;
  }

  /** Sum of heights in `[0, index)`. */
  prefixSum(index: number): number {
    if (index <= 0 || this.length === 0) return 0;
    if (index >= this.length) return this.total;
    let sum = 0;
    let p = this.size + index;
    while (p > 1) {
      if (p & 1) sum += this.tree[p - 1] ?? 0;
      p >>= 1;
    }
    return sum;
  }

  /**
   * Smallest index `i` in `[0, count]` whose end offset `prefixSum(i + 1)`
   * is strictly greater than `offsetPx`.
   */
  findFirstEndingAfter(offsetPx: number): number {
    const n = this.length;
    if (n === 0) return 0;
    if (offsetPx < 0) return 0;
    if (offsetPx >= this.total) return n;

    let p = 1;
    let rem = offsetPx;
    const size = this.size;
    const tree = this.tree;
    while (p < size) {
      const left = p << 1;
      const leftSum = tree[left] ?? 0;
      if (leftSum > rem) {
        p = left;
      } else {
        rem -= leftSum;
        p = left | 1;
      }
    }
    let idx = Math.min(n, p - size);
    // Guard against 1-ULP subtraction drift so results match `prefixSum` exactly.
    while (idx > 0 && this.prefixSum(idx) > offsetPx) idx--;
    while (idx < n && this.prefixSum(idx + 1) <= offsetPx) idx++;
    return idx;
  }

  /**
   * Smallest index `i` in `[0, count]` whose start offset `prefixSum(i)`
   * is greater than or equal to `offsetPx`.
   */
  findFirstStartingAtOrAfter(offsetPx: number): number {
    const n = this.length;
    if (n === 0 || offsetPx <= 0) return 0;
    if (offsetPx > this.total) return n;

    // Find smallest `j` with `prefixSum(j + 1) >= offsetPx`, then `i = j + 1`.
    let p = 1;
    let rem = offsetPx;
    const size = this.size;
    const tree = this.tree;
    while (p < size) {
      const left = p << 1;
      const leftSum = tree[left] ?? 0;
      if (leftSum >= rem) {
        p = left;
      } else {
        rem -= leftSum;
        p = left | 1;
      }
    }
    let idx = Math.min(n, p - size + 1);
    while (idx > 0 && this.prefixSum(idx - 1) >= offsetPx) idx--;
    while (idx < n && this.prefixSum(idx) < offsetPx) idx++;
    return idx;
  }
}

/**
 * Layer 1 geometry store keyed by stable top-level reply ID.
 * Uses an O(log N) prefix-sum tree and width-scoped per-item height cache.
 */
export class VirtualListLayout {
  private entries = new Map<string, HeightRecord>();
  private order: HeightRecord[] = [];
  private readonly tree = new PrefixSumTree();
  width = 0;
  widthBucket = 0;
  private envKey = "";
  private cache: ThreadHeightStore | undefined;

  constructor(
    private readonly getCache?: (
      envKey: string,
    ) => ThreadHeightStore | undefined,
  ) {}

  update(
    width: number,
    items: readonly LayoutItem[],
    options: LayoutUpdateOptions = {},
  ) {
    const envKey = options.envKey ?? "";
    const preserveMissing = options.preserveMissing ?? false;
    const mountedIds = options.mountedIds;
    const cache = this.getCache?.(envKey);
    this.cache = cache;
    const nextWidthBucket = cache
      ? cache.widthBucket(width)
      : normalizeWidthBucket(width);
    const sameWidth =
      this.widthBucket === nextWidthBucket &&
      this.widthBucket > 0 &&
      this.envKey === envKey;
    this.envKey = envKey;
    const seeds = cache?.read(width);

    if (cache && !preserveMissing && this.entries.size > 0) {
      const remaining = new Set(items.map((item) => item.id));
      const deleted: string[] = [];
      for (const id of this.entries.keys()) {
        if (!remaining.has(id)) deleted.push(id);
      }
      if (deleted.length) cache.forget(deleted);
    }

    const version = cache?.version() ?? 0;
    const nextEntries = new Map<string, HeightRecord>();
    const sameOrder = items.length === this.order.length;
    let structureChanged = !sameOrder;
    const changedIndices: number[] = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      const { id, sig, volatile } = item;
      const estimate =
        item.estimate >= 0 && Number.isFinite(item.estimate)
          ? item.estimate
          : 0;
      const old = sameWidth ? this.entries.get(id) : undefined;
      const seed = !volatile ? seeds?.get(id) : undefined;
      const validSeed = seed && seed.sig === sig ? seed : undefined;

      let height: number;
      let measuredSig: number | undefined;
      if (old && old.measuredSig === sig) {
        height = old.height;
        measuredSig = old.measuredSig;
      } else if (old && old.measuredSig !== undefined && mountedIds?.has(id)) {
        // Keep the mounted node's previous DOM height for this commit so
        // visible rows don't flash to estimates before ResizeObserver fires.
        height = old.height;
        measuredSig = old.measuredSig;
      } else {
        height = validSeed?.height ?? estimate;
        measuredSig = validSeed?.sig;
      }

      const prevAtIndex = this.order[i];
      if (!structureChanged) {
        if (prevAtIndex?.id !== id) {
          structureChanged = true;
        } else if (prevAtIndex.height !== height) {
          changedIndices.push(i);
        }
      }

      nextEntries.set(id, {
        id,
        index: i,
        estimate,
        height,
        measuredSig,
        version: this.entries.get(id)?.version ?? version,
        sig,
        volatile,
      });
    }

    this.entries = nextEntries;
    this.order = [...nextEntries.values()];
    this.width = width;
    this.widthBucket = nextWidthBucket;

    if (
      structureChanged ||
      changedIndices.length > Math.max(16, items.length >>> 3)
    ) {
      this.tree.reset(this.order.map((entry) => entry.height));
    } else {
      for (const index of changedIndices) {
        const entry = this.order[index];
        if (entry) this.tree.set(index, entry.height);
      }
    }
  }

  saveSettledWidth() {
    if (!this.cache || this.width <= 0) return;
    const entries = new Map<string, CacheableHeightEntry>();
    for (const [id, entry] of this.entries) entries.set(id, entry);
    this.cache.save(this.width, entries);
  }

  /** Record a measured border-box height for `id` in O(log N). Returns height delta. */
  measure(id: string, height: number): number {
    const entry = this.entries.get(id);
    if (!entry || height < 0 || !Number.isFinite(height)) return 0;
    entry.measuredSig = entry.sig;
    const delta = height - entry.height;
    if (delta === 0) return 0;
    entry.height = height;
    this.tree.set(entry.index, height);
    return delta;
  }

  /**
   * Invalidate cached/measured height for a single top-level item without
   * disturbing any other item in the thread. Pass `preserveHeight: true` for
   * mounted rows so their DOM height stays intact until ResizeObserver reports
   * any actual change.
   */
  invalidate(
    id: string,
    options?: Readonly<{ preserveHeight?: boolean }>,
  ): boolean {
    this.cache?.invalidateItem(id);
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.measuredSig = undefined;
    entry.version = this.cache?.version() ?? entry.version;
    if (!options?.preserveHeight && entry.height !== entry.estimate) {
      entry.height = entry.estimate;
      this.tree.set(entry.index, entry.estimate);
    }
    return true;
  }

  indexOf(id: string): number | undefined {
    return this.entries.get(id)?.index;
  }

  key(index: number): string | undefined {
    return this.order[index]?.id;
  }

  heightOf(id: string): number | undefined {
    return this.entries.get(id)?.height;
  }

  isMeasured(id: string): boolean {
    const entry = this.entries.get(id);
    return !!entry && entry.measuredSig === entry.sig;
  }

  get count(): number {
    return this.order.length;
  }

  /** Start offset of item `index` in O(log N). */
  start(index: number): number {
    return this.tree.prefixSum(index);
  }

  /** End offset of item `index` in O(log N). */
  end(index: number): number {
    return this.tree.prefixSum(index + 1);
  }

  /** Total height of all items in O(1). */
  get total(): number {
    return this.tree.total;
  }

  /** Half-open index range of items intersecting `[startPx, endPx)` in O(log N). */
  getRangeForOffsets(startPx: number, endPx: number): IndexRange {
    if (this.order.length === 0 || endPx <= startPx) {
      const start = this.tree.findFirstEndingAfter(startPx);
      return { start, end: start };
    }
    const start = this.tree.findFirstEndingAfter(startPx);
    const end = this.tree.findFirstStartingAtOrAfter(endPx);
    return { start, end: Math.max(start, end) };
  }
}

/** Unions the viewport/overscan range with bounded exception/staging indices. */
export function computeMountedIndices(
  range: IndexRange,
  retainedIndices: Iterable<number>,
  count?: number,
): number[] {
  const indices = new Set<number>();
  const upper = count ?? Infinity;
  for (const index of retainedIndices) {
    if (index >= 0 && index < upper) indices.add(index);
  }
  const rangeStart = Math.max(0, range.start);
  const rangeEnd = Math.min(upper, range.end);
  for (let i = rangeStart; i < rangeEnd; i++) indices.add(i);
  return [...indices].sort((a, b) => a - b);
}
