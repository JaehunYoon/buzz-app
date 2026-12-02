// Memory namespaces plugins claim, each one derived from its plugin's id. Delete tombstones an agent's
// entries under every declared namespace before it leaves its community and
// its key is forgotten, as only that key can delete them. Declarations are
// kept on this device after the plugin is turned off or removed, because its
// data outlives it. Forget, which gives up on a Delete that could not finish,
// deletes them too before removing the key, and keeps the key while its
// community is unreachable or the deletion can't be confirmed. A membership
// already deleted without its data deleted, as before this existed, has no
// key left: what it left is reported, not deleted.
import type { MemoryListing } from "./memory";
import type { AgentStore } from "./store";

const PREFIX = "buzz.agents.registered-memory.v1:";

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

/** Every namespace a plugin claimed on this device, read from saved state
 * so another copy of the app's claims count. A claim counts only when its
 * plugin's id derives its namespace. */
export async function registeredNamespaces(
  store: AgentStore,
): Promise<readonly string[]> {
  const saved = await store.scan(PREFIX);
  return Object.entries(saved)
    .flatMap(([key, plugin]) => {
      const namespace = key.slice(PREFIX.length);
      try {
        return pluginMemoryNamespace(plugin) === namespace ? [namespace] : [];
      } catch {
        return [];
      }
    })
    .sort();
}

export type MemoryCleanup = Readonly<{
  namespaces: readonly string[];
  list(signal: AbortSignal): Promise<MemoryListing>;
  remove(slug: string, after: number, signal: AbortSignal): Promise<unknown>;
}>;

const inside = (namespaces: readonly string[], slug: string) =>
  namespaces.some((namespace) => slug.startsWith(`${namespace}/`));

/** How many entries are left under the namespaces; a partial listing counts
 * as unknown, reported as at least one. */
export function pluginMemoryLeft(
  namespaces: readonly string[],
  listing: MemoryListing,
) {
  const left = listing.entries.filter((entry) =>
    inside(namespaces, entry.slug),
  ).length;
  return listing.partial ? Math.max(left, 1) : left;
}

async function complete(cleanup: MemoryCleanup, signal: AbortSignal) {
  const listing = await cleanup.list(signal);
  signal.throwIfAborted();
  if (listing.partial)
    throw new Error("Its memory could not be listed completely");
  return listing.entries.filter((entry) =>
    inside(cleanup.namespaces, entry.slug),
  );
}

/** Tombstones every entry under the namespaces, then lists again to confirm
 * none is left. Throws, deleting nothing more, on a partial listing, a
 * refused write or a survivor, so a retry starts over from what is left. */
export async function clearRegisteredMemory(
  cleanup: MemoryCleanup,
  signal: AbortSignal,
) {
  if (!cleanup.namespaces.length) return;
  for (const entry of await complete(cleanup, signal))
    await cleanup.remove(entry.slug, entry.createdAt, signal);
  const left = await complete(cleanup, signal);
  if (left.length)
    throw new Error(`${left.length} plugin memory entries were not deleted`);
}
