import type { AgentChoicesSnapshot } from "./choices";
import type { MemoryListing } from "./memory";
import type { MemoryWrite } from "./native";
import { fileStore } from "./state";
import { localStore, type AgentStore } from "./store";

/** Storage held in memory. It is also agent storage over the same items,
 * which saves as it is set, so a test can seed and read it either way. */
export function memoryStorage(): Storage & AgentStore {
  const items = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
  return Object.assign(storage, localStore(storage));
}

/** Agent storage files that programs share. Each program loads its own copy
 * once, as the app does at start, and then saves into them, adding a key
 * only where none is, as the native files do. A held program's saves wait
 * until it is released. */
export function sharedFiles(initial: Record<string, string> = {}) {
  const disk = new Map(Object.entries(initial));
  const open = (hold?: Promise<void>) =>
    fileStore(
      new Map(disk),
      async (key, value) => {
        await hold;
        if (value === null) disk.delete(key);
        else disk.set(key, value);
      },
      async (key, value) => {
        await hold;
        const held = disk.get(key);
        if (held !== undefined) return held;
        disk.set(key, value);
        return null;
      },
      async (key) => disk.get(key) ?? null,
      async (prefix) =>
        Object.fromEntries([...disk].filter(([key]) => key.startsWith(prefix))),
    );
  return { disk, open };
}

/** A complete, ready agent selection with these managed agents. */
export function readyAgentChoices(
  agents: readonly { pubkey: string; name: string }[],
): AgentChoicesSnapshot {
  const identities = agents.map((agent) => ({
    ...agent,
    managed: true,
    managedName: agent.name,
  }));
  return {
    status: "ready",
    identities,
    selectable: identities,
    archives: { status: "ready", archived: [] },
    templates: { status: "ready", identities, complete: true, pending: false },
    definitions: [],
    complete: true,
    pending: false,
  };
}

type Outcome =
  /** Stored, and the reply says so. */
  | "accepted"
  /** Refused outright; never stored. */
  | "refused"
  /** The reply is lost and it is never stored. */
  | "lost"
  /** The reply is lost, and it is stored when `land` says so. */
  | "late"
  /** The app stops after journaling it, before sending. */
  | "crash";

/** A community's memory entries for one agent, and what the app's native side
 * does around it: each write is journaled before it is sent, a newer event at
 * a slug replaces an older one, and Delete's tombstone is checked against the
 * entry it read, recorded before it is sent and sent again as it was. */
export function fakeMemoryRelay({
  pubkey = "a".repeat(64),
  relay = "wss://relay.example.test",
} = {}) {
  type Head = { id: string; at: number; body: string | null };
  const heads = new Map<string, Head>();
  const held = new Map<string, { slug: string; head: Head }>();
  const journal: MemoryWrite[] = [];
  const sent: string[] = [];
  let ids = 0;
  const apply = (slug: string, head: Head) => {
    const current = heads.get(slug);
    if (!current || head.at > current.at) heads.set(slug, head);
  };
  const record = (write: Omit<MemoryWrite, "relay" | "pubkey">) =>
    journal.push({ relay, pubkey, ...write });
  const settle = (eventId: string, state: MemoryWrite["state"]) => {
    const write = journal.find((entry) => entry.eventId === eventId);
    if (write) journal[journal.indexOf(write)] = { ...write, state };
  };
  const model = {
    relay,
    journal,
    /** The ids of the events that reached the community, in order. */
    sent,
    heads,
    /** A write by a plugin's tool (`plugin`), or one nothing claimed. */
    write(
      slug: string,
      body: string,
      at: number,
      outcome: Outcome,
      plugin: string | null = null,
    ) {
      const eventId = `w${++ids}`;
      record({
        slug,
        plugin,
        eventId,
        createdAt: at,
        kind: "data",
        state: "pending",
      });
      const head = { id: eventId, at, body };
      if (outcome === "accepted") {
        apply(slug, head);
        settle(eventId, "confirmed");
      } else if (outcome === "refused") settle(eventId, "refused");
      else if (outcome === "late") held.set(eventId, { slug, head });
      return eventId;
    },
    /** A write reaches the community late. */
    land(eventId: string) {
      const late = held.get(eventId);
      if (late) apply(late.slug, late.head);
    },
    /** A deletion some other writer left, as at `at`. */
    deleteAt(slug: string, at: number) {
      heads.set(slug, { id: `x${++ids}`, at, body: null });
    },
    listing(): MemoryListing {
      const entries = [...heads]
        .filter(([, head]) => head.body !== null)
        .map(([slug, head]) => ({
          slug,
          body: head.body ?? "",
          eventId: head.id,
          createdAt: head.at,
        }));
      const deleted = [...heads]
        .filter(([, head]) => head.body === null)
        .map(([slug, head]) => ({ slug, createdAt: head.at }));
      return {
        entries,
        ...(deleted.length ? { deleted } : {}),
        partial: false,
      };
    },
    /** Native's `tombstoneMemory`. `lands` is whether the event reaches the
     * community when sent; with `reply` false its receipt is lost. */
    tombstone(
      slug: string,
      head: string | null,
      after: number,
      options: {
        lands?: boolean;
        reply?: boolean;
        crash?: boolean;
        beforeLanding?: () => void;
      } = {},
    ) {
      const { lands = true, reply = true, crash = false } = options;
      const current = heads.get(slug);
      const live = current?.body !== null && current ? current.id : null;
      if (live !== head)
        throw new Error("Its memory entry changed while it was being deleted");
      const newest = Math.max(
        after,
        ...journal
          .filter(
            (write) =>
              write.slug === slug &&
              write.kind === "data" &&
              write.state !== "refused",
          )
          .map((write) => write.createdAt),
      );
      const pending = journal.find(
        (write) =>
          write.slug === slug &&
          write.kind === "tombstone" &&
          write.state !== "refused" &&
          write.createdAt > newest,
      );
      const eventId = pending?.eventId ?? `t${++ids}`;
      if (!pending)
        record({
          slug,
          plugin: null,
          eventId,
          createdAt: newest + 1,
          kind: "tombstone",
          state: "pending",
        });
      const at = pending?.createdAt ?? newest + 1;
      if (crash) throw new Error("The app stopped before sending it");
      options.beforeLanding?.();
      sent.push(eventId);
      if (lands) apply(slug, { id: eventId, at, body: null });
      if (!reply) throw new Error(`Agent event ${eventId} unconfirmed`);
      settle(eventId, "confirmed");
    },
  };
  return model;
}
