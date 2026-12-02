export type HeightSeed = Readonly<{
  height: number;
  sig: number;
}>;

export type CacheableHeightEntry = Readonly<{
  height: number;
  sig: number;
  measuredSig: number | undefined;
  version: number;
  volatile: boolean;
}>;

export type ThreadHeightStore = Readonly<{
  widthBucket(width: number): number;
  read(width: number): ReadonlyMap<string, HeightSeed> | undefined;
  version(): number;
  /** Invalidate a single item across width buckets for this thread without touching other items. */
  invalidateItem(key: string): void;
  /** Invalidate specific removed or reset item keys for this thread. */
  forget(keys: readonly string[]): void;
  /** Persist settled measurements for one width bucket. */
  save(width: number, entries: ReadonlyMap<string, CacheableHeightEntry>): void;
}>;

type Seeds = Map<string, HeightSeed>;
type Widths = Map<string, Seeds>;

type SessionCacheState = {
  threads: Map<string, Widths>;
  deleted: Map<string, number>;
  generation: number;
  oldest: number;
};

const MAX_SEEDS_PER_WIDTH = 1000;
const MAX_WIDTHS_PER_THREAD = 2;
const MAX_THREADS_PER_SESSION = 8;
const MAX_ENTRIES_PER_SESSION = 2048;
const MAX_TOMBSTONES_PER_SESSION = 2048;

function evictOldest<K, V>(map: Map<K, V>) {
  const first = map.keys().next();
  if (!first.done) map.delete(first.value);
}

export function normalizeWidthBucket(width: number, bucketPx = 1): number {
  if (width <= 0 || !Number.isFinite(width)) return 0;
  if (bucketPx <= 0) return width;
  return Math.round(width / bucketPx) * bucketPx;
}

/**
 * Width-scoped, message-ID-keyed height cache partitioned by session, thread,
 * rendering environment, and width bucket. Invalidations are strictly per item.
 */
export class ThreadHeightCache {
  private readonly sessions = new WeakMap<object, SessionCacheState>();
  private readonly widthBucketPx: number;

  constructor(options: { widthBucketPx?: number } = {}) {
    this.widthBucketPx = options.widthBucketPx ?? 1;
  }

  forThread(session: object, threadId: string, envKey = ""): ThreadHeightStore {
    let state = this.sessions.get(session);
    if (!state) {
      state = {
        threads: new Map<string, Widths>(),
        deleted: new Map<string, number>(),
        generation: 0,
        oldest: 0,
      };
      this.sessions.set(session, state);
    }
    const { threads, deleted } = state;
    const toWidthBucket = (width: number) =>
      normalizeWidthBucket(width, this.widthBucketPx);
    const bucketKey = (width: number) => `${envKey}/${toWidthBucket(width)}`;
    const forget = (keys: readonly string[]) => {
      if (!keys.length) return;
      state.generation++;
      for (const key of keys) {
        const widths = threads.get(threadId);
        if (widths) {
          for (const seeds of widths.values()) seeds.delete(key);
        }
        deleted.delete(key);
        deleted.set(key, state.generation);
      }
      // Layouts older than the bounded tombstone history can no longer vouch
      // for a reintroduced item's cached height.
      while (deleted.size > MAX_TOMBSTONES_PER_SESSION) {
        state.oldest = deleted.values().next().value ?? state.generation;
        evictOldest(deleted);
      }
    };

    return {
      widthBucket: toWidthBucket,
      read: (width: number) => {
        const normalized = toWidthBucket(width);
        if (normalized <= 0) return undefined;
        return threads.get(threadId)?.get(bucketKey(normalized));
      },
      version: () => state.generation,
      invalidateItem: (key: string) => forget([key]),
      forget,
      save: (
        width: number,
        entries: ReadonlyMap<string, CacheableHeightEntry>,
      ) => {
        const normalized = toWidthBucket(width);
        if (normalized <= 0) return;
        const key = bucketKey(normalized);
        const widths = threads.get(threadId) ?? new Map<string, Seeds>();
        const seeds: Seeds = widths.get(key) ?? new Map();
        for (const [id, entry] of entries) {
          if (entry.version < (deleted.get(id) ?? state.oldest)) continue;
          if (entry.volatile) {
            seeds.delete(id);
            continue;
          }
          if (entry.measuredSig !== entry.sig) continue;
          seeds.delete(id);
          seeds.set(id, { height: entry.height, sig: entry.sig });
        }
        while (seeds.size > MAX_SEEDS_PER_WIDTH) evictOldest(seeds);
        widths.delete(key);
        widths.set(key, seeds);
        if (widths.size > MAX_WIDTHS_PER_THREAD) evictOldest(widths);
        threads.delete(threadId);
        threads.set(threadId, widths);
        if (threads.size > MAX_THREADS_PER_SESSION) evictOldest(threads);

        const buckets = [...threads.values()].flatMap((w) => [...w.values()]);
        let total = buckets.reduce((count, bucket) => count + bucket.size, 0);
        for (const bucket of buckets) {
          while (total > MAX_ENTRIES_PER_SESSION && bucket.size) {
            evictOldest(bucket);
            total--;
          }
        }
      },
    };
  }
}
