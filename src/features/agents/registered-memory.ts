// Memory namespaces plugins claim, each one derived from its plugin's id. Delete
// deletes an agent's entries under every claimed namespace before it leaves
// its community and its key is forgotten, as only that key can delete them.
// Claims are kept on this device after the plugin is turned off or removed,
// because its data outlives it. Delete knows which entries are the plugin's
// from the journal of memory writes the app keeps, and deletes only those: an
// entry nothing journaled, or a write whose outcome is unknown and that no
// plugin is known to have made, keeps the agent's key. Forget, which gives up
// on a Delete that could not finish, deletes nothing; it removes the key only
// when nothing is left, and keeps it while its community is unreachable or
// the deletion can't be confirmed. A membership already deleted without its
// data deleted, as before this existed, has no key left: what it left is
// reported, not deleted.
import type { MemoryEntry, MemoryListing } from "./memory";
import type { MemoryWrite } from "./native";
import type { AgentStore } from "./store";

export const CLAIM_PREFIX = "buzz.agents.registered-memory.v1:";
const PREFIX = CLAIM_PREFIX;

/** One top-level namespace under `mem/`, never `core`. */
export function memoryNamespace(namespace: unknown): namespace is string {
  return (
    typeof namespace === "string" &&
    /^mem\/[a-z0-9][a-z0-9_-]{0,63}$/.test(namespace)
  );
}

/** An installed plugin's id, as the plugin manager accepts one. */
const PLUGIN_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;

/** The plugin's own namespace, `mem/<id>` with its id's dots as `_`. Plugin
 * ids have no `_`, so no two plugins share one, and none is another's. */
export function pluginMemoryNamespace(plugin: string) {
  const namespace = `mem/${plugin.replaceAll(".", "_")}`;
  if (
    !PLUGIN_ID.test(plugin) ||
    plugin.length > 80 ||
    !memoryNamespace(namespace)
  )
    throw new Error(`Plugin ${plugin} has no memory namespace`);
  return namespace;
}

/** Saves the claim only if no program saved one, then checks the one kept
 * names this plugin. */
export async function claimMemoryNamespace(store: AgentStore, plugin: string) {
  const namespace = pluginMemoryNamespace(plugin);
  const owner = await store.add(`${PREFIX}${namespace}`, plugin);
  if (owner !== plugin)
    throw new Error(`${namespace} is claimed by another plugin`);
  return namespace;
}

export type Claim = Readonly<{ namespace: string; plugin: string }>;

/** Every namespace a plugin claimed on this device, read from saved state
 * so another copy of the app's claims count. A claim counts only when its
 * plugin's id derives its namespace. */
export async function registeredClaims(
  store: AgentStore,
): Promise<readonly Claim[]> {
  const saved = await store.scan(PREFIX);
  return Object.entries(saved)
    .flatMap(([key, plugin]) => {
      const namespace = key.slice(PREFIX.length);
      try {
        return pluginMemoryNamespace(plugin) === namespace
          ? [{ namespace, plugin }]
          : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => (a.namespace < b.namespace ? -1 : 1));
}

const claimOf = (claims: readonly Claim[], slug: string) =>
  claims.find(
    ({ namespace }) => slug === namespace || slug.startsWith(`${namespace}/`),
  );

/** How many entries are left under the namespaces; a partial listing counts
 * as unknown, reported as at least one. */
export function pluginMemoryLeft(
  claims: readonly Claim[],
  listing: MemoryListing,
) {
  const left = listing.entries.filter((entry) =>
    claimOf(claims, entry.slug),
  ).length;
  return listing.partial ? Math.max(left, 1) : left;
}

type Deletion = Readonly<{
  slug: string;
  /** The live entry's event id, or none when nothing is live. */
  head: string | null;
  /** Its deletion is newer than this: the entry and every write at the slug. */
  after: number;
}>;

type Survey = Readonly<{
  /** Slugs holding a live entry no plugin tool is known to have written. */
  collisions: readonly string[];
  /** Slugs an unmanaged write with no known outcome may still reach. */
  unknown: readonly string[];
  /** Slugs the plugin's writes may be live at, that no deletion newer than
   * every one of them covers yet. */
  deletions: readonly Deletion[];
}>;

/** Sorts what a claimed namespace holds, from the journal and a complete
 * listing. An entry is the plugin's only when the journal has its event id
 * from that plugin's tool. A write is settled by its refusal, or, with its
 * slug's live entry gone, by a deletion strictly newer than every write
 * there: a confirmed one Delete signed, or one the listing shows. */
function survey(
  claims: readonly Claim[],
  journal: readonly MemoryWrite[],
  listing: MemoryListing,
): Survey {
  const writes = new Map<string, MemoryWrite[]>();
  const confirmed = new Map<string, number>();
  for (const write of journal) {
    if (!claimOf(claims, write.slug)) continue;
    if (write.kind === "tombstone") {
      if (write.state === "confirmed")
        confirmed.set(
          write.slug,
          Math.max(confirmed.get(write.slug) ?? -1, write.createdAt),
        );
    } else if (write.state !== "refused")
      writes.set(write.slug, [...(writes.get(write.slug) ?? []), write]);
  }
  const live = new Map<string, MemoryEntry>(
    listing.entries
      .filter((entry) => claimOf(claims, entry.slug))
      .map((entry) => [entry.slug, entry]),
  );
  const deleted = new Map(
    (listing.deleted ?? []).map((entry) => [entry.slug, entry.createdAt]),
  );
  const collisions: string[] = [];
  const unknown: string[] = [];
  const deletions: Deletion[] = [];
  for (const slug of [...new Set([...writes.keys(), ...live.keys()])].sort()) {
    const plugin = claimOf(claims, slug)?.plugin;
    const here = writes.get(slug) ?? [];
    const head = live.get(slug);
    if (
      head &&
      !here.some(
        (write) => write.plugin === plugin && write.eventId === head.eventId,
      )
    ) {
      collisions.push(slug);
      continue;
    }
    const newest = Math.max(0, ...here.map((write) => write.createdAt));
    const barrier = Math.max(
      deleted.get(slug) ?? -1,
      confirmed.get(slug) ?? -1,
    );
    if (!head && barrier > newest) continue;
    if (
      here.some((write) => write.state === "pending" && write.plugin !== plugin)
    ) {
      unknown.push(slug);
      continue;
    }
    if (here.some((write) => write.plugin === plugin))
      deletions.push({
        slug,
        head: head?.eventId ?? null,
        after: Math.max(newest, head?.createdAt ?? 0),
      });
  }
  return { collisions, unknown, deletions };
}

/** How many slugs of the claimed namespaces are not settled, from a listing
 * and the journal. A partial listing counts as unknown, at least one. Reads
 * only. */
export function pluginMemoryUnresolved(
  claims: readonly Claim[],
  journal: readonly MemoryWrite[],
  listing: MemoryListing,
) {
  const { collisions, unknown, deletions } = survey(claims, journal, listing);
  const unresolved = collisions.length + unknown.length + deletions.length;
  return listing.partial ? Math.max(unresolved, 1) : unresolved;
}

export type MemoryCleanup = Readonly<{
  claims: readonly Claim[];
  /** The agent's memory writes in this community, from the journal. */
  journal(): Promise<readonly MemoryWrite[]>;
  list(signal: AbortSignal): Promise<MemoryListing>;
  /** Publishes the deletion, newer than `after`; refused if the entry now
   * at the slug is not `head`. */
  tombstone(
    slug: string,
    head: string | null,
    after: number,
    signal: AbortSignal,
  ): Promise<unknown>;
}>;

async function surveyed(cleanup: MemoryCleanup, signal: AbortSignal) {
  const journal = await cleanup.journal();
  const listing = await cleanup.list(signal);
  signal.throwIfAborted();
  if (listing.partial)
    throw new Error("Its memory could not be listed completely");
  return survey(cleanup.claims, journal, listing);
}

const slugs = (list: readonly string[]) =>
  list.length > 3 ? `${list.slice(0, 3).join(", ")} and more` : list.join(", ");

function refuseUnaccounted({ collisions, unknown }: Survey) {
  if (collisions.length)
    throw new Error(
      `${collisions.length} plugin memory entries (${slugs(collisions)}) weren't written by their plugin's tools, so none was deleted`,
    );
  if (unknown.length)
    throw new Error(
      `${unknown.length} memory writes in plugin memory (${slugs(unknown)}) have no known outcome and no plugin's tool is known to have made them, so none was deleted`,
    );
}

/** Deletes what each claiming plugin's tools wrote, and confirms nothing is
 * left that one of its writes may still reach. Deletes nothing when an entry
 * or an unfinished write is not the plugin's, or the listing is partial, and
 * throws whenever something is left, so a retry starts over from it. */
export async function clearRegisteredMemory(
  cleanup: MemoryCleanup,
  signal: AbortSignal,
) {
  if (!cleanup.claims.length) return;
  const first = await surveyed(cleanup, signal);
  refuseUnaccounted(first);
  for (const { slug, head, after } of first.deletions)
    await cleanup.tombstone(slug, head, after, signal);
  const left = await surveyed(cleanup, signal);
  refuseUnaccounted(left);
  if (left.deletions.length)
    throw new Error(
      `${left.deletions.length} plugin memory entries were not deleted`,
    );
}
