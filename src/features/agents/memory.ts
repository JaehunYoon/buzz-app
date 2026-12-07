/** Owner-view NIP-AE snapshot from a purpose-bound key-owning host. */
import { retryRead } from "../relay/read-retry.ts";
import { freezeArray } from "../../shared/freeze-array.ts";
/** Budgets of the development broker's single memory query. */
export const MEMORY_EVENT_LIMIT = 256;
export const MEMORY_WIRE_BYTES = 2 * 1024 * 1024;
export const MEMORY_TEXT_BYTES = 1024 * 1024;
/** Budgets of a listing from any host; the native host pages past the broker's
 * single query, up to the same caps. */
const LISTING_ENTRIES = 4096;
const LISTING_TEXT_BYTES = 8 * 1024 * 1024;
const SCOPED_MEMORY_PAGES = 64;
const SCOPED_MEMORY_TEXT_BYTES = 32 * 1024 * 1024;
const SCOPED_MEMORY_TIMEOUT_MS = 30_000;
export interface MemoryEntry {
  slug: string;
  body: string;
  eventId: string;
  createdAt: number;
}
export interface MemoryListing {
  entries: readonly MemoryEntry[];
  /** Deleted entries' tombstones, which a write recreating one must follow. */
  deleted?: readonly Readonly<{ slug: string; createdAt: number }>[];
  partial: boolean;
}
export type MemoryCursor = readonly [createdAt: number, eventId: string];
export type ScopedMemoryPage =
  | Readonly<{ status: "incomplete" }>
  | Readonly<{ status: "more"; cursor: MemoryCursor; listing: MemoryListing }>
  | Readonly<{ status: "exhausted"; listing: MemoryListing }>;
export type MemoryPageReader = (
  agent: string,
  prefix: string,
  cursor: MemoryCursor | undefined,
  signal: AbortSignal,
  strong: boolean,
) => Promise<ScopedMemoryPage>;

export function scopedMemoryPage(
  input: unknown,
  prefix: string,
): ScopedMemoryPage {
  const page = input as
    | Partial<{ status: string; listing: unknown; cursor: unknown }>
    | undefined;
  if (page?.status === "incomplete") return { status: "incomplete" };
  const listing = memoryListing(page?.listing);
  if (
    listing.partial ||
    [...listing.entries, ...(listing.deleted ?? [])].some(
      (entry) => !entry.slug.startsWith(prefix),
    )
  )
    throw new Error("Invalid scoped memory page");
  if (page?.status === "exhausted") return { status: "exhausted", listing };
  const cursor = page?.cursor;
  if (
    page?.status !== "more" ||
    !Array.isArray(cursor) ||
    cursor.length !== 2 ||
    !Number.isSafeInteger(cursor[0]) ||
    cursor[0] < 0 ||
    typeof cursor[1] !== "string" ||
    !/^[a-f0-9]{64}$/.test(cursor[1])
  )
    throw new Error("Invalid scoped memory cursor");
  return { status: "more", cursor: [cursor[0], cursor[1]], listing };
}

export type ReadMemoryScope = (
  prefix: string,
  signal: AbortSignal,
  strong: boolean,
) => Promise<MemoryListing>;

async function collectScope(
  read: (
    cursor: MemoryCursor | undefined,
    signal: AbortSignal,
  ) => Promise<ScopedMemoryPage>,
  signal: AbortSignal,
): Promise<MemoryListing> {
  const entries: MemoryEntry[] = [];
  const deleted: NonNullable<MemoryListing["deleted"]>[number][] = [];
  const seen = new Set<string>();
  let cursor: MemoryCursor | undefined;
  let bytes = 0;
  const result = (partial: boolean) =>
    Object.freeze({
      entries: freezeArray(entries),
      ...(deleted.length ? { deleted: freezeArray(deleted) } : {}),
      partial,
    });
  const bounded = AbortSignal.any([
    signal,
    AbortSignal.timeout(SCOPED_MEMORY_TIMEOUT_MS),
  ]);
  for (let pageIndex = 0; pageIndex < SCOPED_MEMORY_PAGES; pageIndex++) {
    let page: ScopedMemoryPage;
    try {
      page = await read(cursor, bounded);
    } catch (reason) {
      if (bounded.aborted && !signal.aborted) return result(true);
      throw reason;
    }
    signal.throwIfAborted();
    if (bounded.aborted || page.status === "incomplete") return result(true);
    for (const entry of page.listing.entries) {
      if (seen.has(entry.slug)) continue;
      bytes += entryBytes(entry);
      if (bytes > SCOPED_MEMORY_TEXT_BYTES) return result(true);
      seen.add(entry.slug);
      entries.push(entry);
    }
    for (const item of page.listing.deleted ?? []) {
      if (seen.has(item.slug)) continue;
      bytes += new TextEncoder().encode(JSON.stringify(item)).length;
      if (bytes > SCOPED_MEMORY_TEXT_BYTES) return result(true);
      seen.add(item.slug);
      deleted.push(item);
    }
    if (page.status === "exhausted") return result(false);
    const next = page.cursor;
    if (
      cursor &&
      (next[0] > cursor[0] || (next[0] === cursor[0] && next[1] <= cursor[1]))
    )
      return result(true);
    cursor = next;
  }
  return result(true);
}

/** Reads every entry, or only entry `slug` when given. With `onPage`, a
 * reader may report the entries each page adds or changes as it lands.
 * `strong` reads from the writer, for a check before or after a write. */
export type MemoryReader = (
  agent: string,
  signal: AbortSignal,
  slug?: string,
  onPage?: (page: MemoryListing) => void,
  strong?: boolean,
) => Promise<MemoryListing>;
export type MemorySnapshot = Readonly<{
  /** `loading` may carry the entries read so far. */
  status:
    | "idle"
    | "blocked"
    | "loading"
    | "ready"
    | "error"
    | "denied"
    | "unavailable";
  listing?: MemoryListing;
}>;
export function memoryAgent(agent: unknown, viewer: string): agent is string {
  return (
    typeof agent === "string" &&
    /^[0-9a-f]{64}$/.test(agent) &&
    agent !== viewer
  );
}
/** NIP-AE address grammar, shared by host evidence and renderer DTO validation. */
export function memorySlug(slug: unknown): slug is string {
  return (
    typeof slug === "string" &&
    slug.length <= 255 &&
    (slug === "core" ||
      /^mem\/[a-z0-9][a-z0-9_-]{0,63}(\/[a-z0-9][a-z0-9_-]{0,63})*$/.test(slug))
  );
}
/** Bound bytes before parsing ciphertext or plaintext responses. */
export async function memoryResponseText(response: Response): Promise<string> {
  if (!response.body) throw new Error("Memory response missing");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MEMORY_WIRE_BYTES)
        throw new Error("Memory response exceeds budget");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** An entry's share of a listing's text budget. */
function entryBytes(entry: MemoryEntry) {
  const { slug, body, eventId, createdAt } = entry;
  return new TextEncoder().encode(
    JSON.stringify({ slug, body, eventId, createdAt }),
  ).length;
}
/** Every live owner's kept listings, so a community switch can forget them
 * all. An owner leaves when it is disposed. */
const owners = new Set<() => void>();
/** Forgets every kept listing, fencing reads still in flight from keeping
 * theirs. Sessions, views and runtime reads carry on. */
export function forgetMemoryListings() {
  for (const forget of owners) forget();
}
/** Forgets kept listings whenever the selected community changes: a retained
 * session keeps its owner, but its listings must not outlive the selection. */
export function forgetMemoryListingsOnSelection(communities: {
  snapshot(): { selected: string | null };
  subscribe(listener: () => void): () => void;
}) {
  let selected = communities.snapshot().selected;
  return communities.subscribe(() => {
    const next = communities.snapshot().selected;
    if (next === selected) return;
    selected = next;
    forgetMemoryListings();
  });
}
/** Validate the host DTO before retaining plaintext, including aggregate size. */
export function memoryListing(input: unknown): MemoryListing {
  const value = input as MemoryListing | null;
  if (
    !value ||
    typeof value.partial !== "boolean" ||
    !Array.isArray(value.entries) ||
    value.entries.length > LISTING_ENTRIES ||
    !Array.isArray(value.deleted ?? []) ||
    (value.deleted?.length ?? 0) > LISTING_ENTRIES
  )
    throw new Error("Invalid memory listing");
  const slugs = new Set<string>();
  let bytes = 0;
  const entries = value.entries.map((entry) => {
    if (
      !entry ||
      !memorySlug(entry.slug) ||
      typeof entry.body !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.eventId) ||
      !Number.isSafeInteger(entry.createdAt) ||
      entry.createdAt < 0 ||
      slugs.has(entry.slug)
    )
      throw new Error("Invalid memory entry");
    slugs.add(entry.slug);
    const copy = {
      slug: entry.slug,
      body: entry.body,
      eventId: entry.eventId,
      createdAt: entry.createdAt,
    };
    bytes += entryBytes(copy);
    if (bytes > LISTING_TEXT_BYTES)
      throw new Error("Memory listing exceeds budget");
    return Object.freeze(copy);
  });
  const deleted = (value.deleted ?? []).map((entry) => {
    if (
      !entry ||
      !memorySlug(entry.slug) ||
      !Number.isSafeInteger(entry.createdAt) ||
      entry.createdAt < 0 ||
      slugs.has(entry.slug)
    )
      throw new Error("Invalid memory entry");
    slugs.add(entry.slug);
    return Object.freeze({ slug: entry.slug, createdAt: entry.createdAt });
  });
  return Object.freeze({
    entries: freezeArray(entries.sort((a, b) => a.slug.localeCompare(b.slug))),
    ...(deleted.length ? { deleted: freezeArray(deleted) } : {}),
    partial: value.partial,
  });
}

/** Merges each streamed page into one listing: a page names its slugs' newest
 * heads, so a later page's entry replaces an earlier one. `cached` entries
 * only fill in until fresh ones arrive; they give way, oldest first, to keep
 * the listing within budget. Each entry is measured once. */
export function mergePage(cached: MemoryListing | undefined) {
  const stale = new Map(
    [...(cached?.entries ?? [])]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => [entry.slug, entry]),
  );
  const fresh = new Map<string, MemoryEntry>();
  const sizes = new Map<string, number>();
  let bytes = 0;
  for (const entry of stale.values()) {
    const size = entryBytes(entry);
    sizes.set(entry.slug, size);
    bytes += size;
  }
  const drop = (slug: string) => {
    bytes -= sizes.get(slug) ?? 0;
    sizes.delete(slug);
    stale.delete(slug);
    fresh.delete(slug);
  };
  return (page: MemoryListing): MemoryListing => {
    for (const entry of page.entries) {
      drop(entry.slug);
      const size = entryBytes(entry);
      fresh.set(entry.slug, entry);
      sizes.set(entry.slug, size);
      bytes += size;
    }
    for (const entry of page.deleted ?? []) drop(entry.slug);
    for (const slug of stale.keys()) {
      if (
        fresh.size + stale.size <= LISTING_ENTRIES &&
        bytes <= LISTING_TEXT_BYTES
      )
        break;
      drop(slug);
    }
    return Object.freeze({
      entries: freezeArray(
        [...fresh.values(), ...stale.values()].sort((a, b) =>
          a.slug.localeCompare(b.slug),
        ),
      ),
      partial: true,
    });
  };
}

/** How long a closed view's last listing stays in memory, so reopening it
 * shows that listing at once while it reads again. Never stored anywhere. */
export const MEMORY_CACHE_MS = 30_000;

/** Each mounted consumer owns a view; session retirement revokes every view
 * and drops the listings kept for reopening. */
export function createAgentMemories(
  source: MemoryReader | undefined,
  viewer: string,
  available: () => boolean,
  notify = (listener: () => void) => listener(),
  pageSource?: MemoryPageReader,
) {
  const views = new Set<ReturnType<typeof open>>();
  const reads = new Set<AbortController>();
  let closed = false;
  let generation = 0;
  let queued = Promise.resolve();
  /** Each agent's last complete read; released `MEMORY_CACHE_MS` after its
   * view closes, unless one opens again first. */
  const kept = new Map<
    string,
    {
      listing: MemoryListing;
      release?: ReturnType<typeof setTimeout> | undefined;
    }
  >();
  let keeping = 0;
  const forget = () => {
    keeping++;
    for (const entry of kept.values()) clearTimeout(entry.release);
    kept.clear();
  };
  owners.add(forget);
  function open(agent: string, prefix?: string) {
    if (closed || views.size >= 4) throw new Error("Memory views unavailable");
    const eligible = memoryAgent(agent, viewer);
    const cacheKey = prefix ? `${agent}:${prefix}` : agent;
    const cached = kept.get(cacheKey);
    if (cached) {
      clearTimeout(cached.release);
      cached.release = undefined;
    }
    let disposed = false;
    let controller: AbortController | undefined;
    let snapshot: MemorySnapshot = {
      status: source && eligible ? "idle" : "unavailable",
    };
    const listeners = new Set<() => void>();
    const publish = (next: MemorySnapshot) => {
      snapshot = Object.freeze(next);
      for (const listener of listeners) notify(listener);
    };
    const clear = () => {
      controller?.abort();
      controller = undefined;
      publish({
        status:
          disposed || closed || !source || !eligible ? "unavailable" : "idle",
      });
    };
    const view = {
      snapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async refresh() {
        if (disposed || closed || !source || !eligible || controller) return;
        if (!available()) {
          publish({ status: "blocked" });
          return;
        }
        const owned = new AbortController();
        controller = owned;
        const admitted = keeping;
        // What the view shows, a failed read's included, fills in until
        // fresh entries arrive.
        const cached = snapshot.listing ?? kept.get(cacheKey)?.listing;
        publish(
          cached
            ? { status: "loading", listing: cached }
            : { status: "loading" },
        );
        try {
          owned.signal.throwIfAborted();
          const signal = owned.signal;
          const listing =
            prefix && readScope
              ? await readScope(agent, prefix, signal, false)
              : memoryListing(
                  await retryRead((signal) => {
                    // Each attempt starts its own listing.
                    const merge = mergePage(cached);
                    return source(agent, signal, undefined, (page) => {
                      if (signal.aborted || !available()) return;
                      publish({ status: "loading", listing: merge(page) });
                    });
                  }, signal),
                );
          signal.throwIfAborted();
          if (admitted === keeping && available())
            kept.set(cacheKey, { listing });
          if (!owned.signal.aborted)
            publish(
              available()
                ? { status: "ready", listing }
                : { status: "blocked" },
            );
        } catch (error) {
          // A failed refresh keeps what it showed, beside Retry; denial
          // clears it and its kept listing, fencing reads still in flight.
          // Invalidation and retirement abort, publishing nothing.
          const denied =
            error instanceof Error && error.name === "MemoryDenied";
          if (denied) {
            keeping++;
            for (const [key, cached] of kept) {
              if (key !== agent && !key.startsWith(`${agent}:`)) continue;
              clearTimeout(cached.release);
              kept.delete(key);
            }
          }
          if (!owned.signal.aborted)
            publish(
              denied
                ? { status: "denied" }
                : snapshot.listing && available()
                  ? { status: "error", listing: snapshot.listing }
                  : { status: "error" },
            );
        } finally {
          if (controller === owned) controller = undefined;
        }
      },
      clear,
      dispose() {
        disposed = true;
        clear();
        listeners.clear();
        views.delete(view);
        const entry = kept.get(cacheKey);
        if (entry && !entry.release)
          entry.release = setTimeout(() => {
            if (kept.get(cacheKey) === entry) kept.delete(cacheKey);
          }, MEMORY_CACHE_MS);
      },
    };
    views.add(view);
    return view;
  }
  /** Runtime reads do not consume mounted-view capacity. They are serialized so
   * bursts across agents still impose one bounded owner-view read per session. */
  function runRead<T>(
    agent: string,
    signal: AbortSignal,
    run: (bounded: AbortSignal) => Promise<T>,
  ) {
    const admitted = generation;
    const task = queued.then(async () => {
      signal.throwIfAborted();
      if (
        admitted !== generation ||
        closed ||
        !memoryAgent(agent, viewer) ||
        !available()
      )
        throw new Error("Memory read unavailable");
      const controller = new AbortController();
      reads.add(controller);
      try {
        const combined = AbortSignal.any([
          signal,
          controller.signal,
          AbortSignal.timeout(10000),
        ]);
        const result = await run(combined);
        combined.throwIfAborted();
        if (admitted !== generation || !available())
          throw new Error("Memory read unavailable");
        return result;
      } finally {
        reads.delete(controller);
      }
    });
    queued = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
  function read(
    agent: string,
    signal: AbortSignal,
    slug?: string,
    strong?: boolean,
  ) {
    return runRead(agent, signal, async (bounded) => {
      if (!source || (slug !== undefined && !memorySlug(slug)))
        throw new Error("Memory read unavailable");
      const listing = memoryListing(
        await source(agent, bounded, slug, undefined, strong),
      );
      return slug === undefined
        ? listing
        : Object.freeze({
            ...listing,
            entries: freezeArray(
              listing.entries.filter((entry) => entry.slug === slug),
            ),
          });
    });
  }
  const readPage: MemoryPageReader | undefined = pageSource
    ? (agent, prefix, cursor, signal, strong) =>
        runRead(agent, signal, (bounded) => {
          if (
            !prefix.startsWith("mem/") ||
            !prefix.endsWith("/") ||
            !memorySlug(prefix.slice(0, -1))
          )
            throw new Error("Invalid scoped memory prefix");
          return pageSource(agent, prefix, cursor, bounded, strong);
        })
    : undefined;
  const readScope = readPage
    ? async (
        agent: string,
        prefix: string,
        signal: AbortSignal,
        strong: boolean,
      ) => {
        const admitted = generation;
        const listing = await collectScope((cursor, bounded) => {
          if (admitted !== generation)
            throw new Error("Memory read unavailable");
          return readPage(agent, prefix, cursor, bounded, strong);
        }, signal);
        if (admitted !== generation || !available())
          throw new Error("Memory read unavailable");
        return listing;
      }
    : undefined;
  return {
    capability: Object.freeze({
      open: (agent: string) => open(agent),
      read,
      ...(readScope
        ? {
            readScope,
            openScoped: (agent: string, prefix: string) => open(agent, prefix),
          }
        : {}),
    }),
    clear() {
      generation++;
      forget();
      for (const controller of reads) controller.abort();
      for (const view of views) view.clear();
    },
    dispose() {
      closed = true;
      generation++;
      forget();
      owners.delete(forget);
      for (const controller of reads) controller.abort();
      for (const view of views) view.dispose();
    },
  };
}
