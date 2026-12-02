// Memory namespaces plugins declare as theirs. Delete tombstones an agent's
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

/** Claims the namespace for the plugin. The first plugin to declare one
 * keeps it, so a plugin cannot have another plugin's data deleted. */
export async function registerMemoryNamespace(
  store: AgentStore,
  plugin: string,
  namespace: string,
) {
  if (!memoryNamespace(namespace))
    throw new Error("A memory namespace is one `mem/<name>` segment");
  const owner = await store.add(`${PREFIX}${namespace}`, plugin);
  if (owner !== plugin)
    throw new Error(`${namespace} belongs to another plugin`);
}

export function registeredNamespaces(store: AgentStore): readonly string[] {
  return store
    .keys()
    .filter((key) => key.startsWith(PREFIX))
    .map((key) => key.slice(PREFIX.length))
    .filter(memoryNamespace)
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
