import { isObject } from "./body";
import { normalizeShortcode } from "./emoji";
import type { EventData } from "./events";

const database = "buzz-emoji-save-journal-v1";
const storeName = "scopes";
const hex = /^[\da-f]{64}$/;
const revisionId = /^[\da-f-]{36}$/;
const unavailable = () => new Error("Emoji save journal is unavailable.");

export type EmojiSetVersion = Pick<EventData, "id" | "created_at">;
type EmojiEdit = Readonly<{ shortcode: string; operation?: "remove" }>;
// Keep the existing Add shape. A Remove has no image, so older journal readers
// cannot match it as an Add and refuse edits until a current host can check it.
type PendingEmojiEdit = Readonly<{
  version: EmojiSetVersion;
  observed: EmojiSetVersion | null;
  shortcode: string;
}> &
  (
    | Readonly<{ image: string; operation?: undefined }>
    | Readonly<{ operation: "remove"; image?: never }>
  );
type Values = Readonly<{
  floor: EmojiSetVersion | null;
  pending: PendingEmojiEdit | null;
}>;
type Row = Values & Readonly<{ revision: string | null }>;
const empty: Row = Object.freeze({
  revision: null,
  floor: null,
  pending: null,
});

export type GuardedAddRecoverySnapshot =
  | Readonly<{ status: "loading" | "ready" | "unavailable" }>
  | (Readonly<{
      status: "adding" | "unconfirmed";
      /** Opaque token for the unconfirmed edit shown to the caller. */
      intentId?: string;
    }> &
      EmojiEdit);
export type GuardedAddRecovery = Readonly<{
  /** No-replace Add that requires a durable journal reservation. */
  add(name: string, url: string): Promise<string>;
  snapshot(): GuardedAddRecoverySnapshot;
  subscribe(listener: () => void): () => void;
  check(
    signal: AbortSignal,
    expectedIntentId?: string,
  ): Promise<"confirmed" | "superseded" | "unconfirmed" | "unavailable">;
}>;

function version(value: unknown): value is EmojiSetVersion {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    hex.test(value.id) &&
    typeof value.created_at === "number" &&
    Number.isSafeInteger(value.created_at) &&
    value.created_at >= 0
  );
}

function row(value: unknown): Row {
  if (value === undefined) return empty;
  if (
    !isObject(value) ||
    typeof value.revision !== "string" ||
    !revisionId.test(value.revision) ||
    (value.floor !== null && !version(value.floor))
  )
    throw unavailable();
  const pending = value.pending;
  if (
    pending !== null &&
    (!isObject(pending) ||
      typeof pending.shortcode !== "string" ||
      normalizeShortcode(pending.shortcode) !== pending.shortcode ||
      (pending.operation === "remove"
        ? pending.image !== undefined
        : pending.operation !== undefined ||
          typeof pending.image !== "string" ||
          !hex.test(pending.image)) ||
      !version(pending.version) ||
      (pending.observed !== null && !version(pending.observed)))
  )
    throw unavailable();
  return { revision: value.revision, floor: value.floor, pending } as Row;
}

export function emojiSetVersion({
  id,
  created_at,
}: EmojiSetVersion): EmojiSetVersion {
  return { id, created_at };
}

/** Store exact media identity without retaining a URL that may carry credentials. */
export async function emojiImageFingerprint(url: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  return [...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onblocked = () => {
      blocked = true;
      reject(unavailable());
    };
    request.onerror = () => reject(request.error ?? unavailable());
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

function hasDatabase() {
  try {
    return typeof globalThis.indexedDB !== "undefined";
  } catch {
    return true; // Exposed but inaccessible is not proof of absence.
  }
}

function hasLocks() {
  try {
    return typeof globalThis.navigator?.locks !== "undefined";
  } catch {
    return true;
  }
}
const scopeKey = (scope: string) => `${database}:${scope}`;

function knownScope(scope: string) {
  // Missing IndexedDB is safe for legacy edits only when this scope has no
  // durable history. If the marker is unreadable, its state is unknown.
  try {
    return (
      typeof window !== "undefined" &&
      localStorage.getItem(scopeKey(scope)) !== null
    );
  } catch {
    return true;
  }
}

/** The reservation and its version check are one durable transaction. */
async function transact<T>(
  scope: string,
  mode: "readonly" | "readwrite",
  change: (current: unknown, store: IDBObjectStore, strict: boolean) => T,
  { signal, durable = false }: { signal?: AbortSignal; durable?: boolean } = {},
) {
  signal?.throwIfAborted();
  const db = await openDatabase();
  try {
    signal?.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx =
        mode === "readonly" || durable
          ? db.transaction(storeName, mode, { durability: "strict" })
          : db.transaction(storeName, mode);
      const strict = tx.durability === "strict";
      if (durable && !strict) {
        tx.abort();
        reject(unavailable());
        return;
      }
      const store = tx.objectStore(storeName);
      const read = store.get(scope);
      const cancel = () => {
        // Completion may already be queued once the transaction starts committing.
        try {
          tx.abort();
        } catch {}
      };
      signal?.addEventListener("abort", cancel, { once: true });
      let result: T;
      let failure: unknown;
      read.onsuccess = () => {
        try {
          signal?.throwIfAborted();
          result = change(read.result, store, strict);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      tx.oncomplete = () => {
        signal?.removeEventListener("abort", cancel);
        resolve(result);
      };
      tx.onabort = () => {
        signal?.removeEventListener("abort", cancel);
        reject(failure ?? signal?.reason ?? tx.error ?? unavailable());
      };
    });
  } finally {
    db.close();
  }
}

async function lock<T>(
  scope: string,
  signal: AbortSignal,
  run: () => Promise<T>,
) {
  if (!hasLocks()) throw unavailable();
  return navigator.locks.request(scopeKey(scope), { signal }, run);
}

function notifyOtherWindows(scope: string, channel?: BroadcastChannel) {
  // The payload has no state. All readers reread their own committed row.
  try {
    const sender = channel ?? new BroadcastChannel(scopeKey(scope));
    try {
      sender.postMessage(null);
    } finally {
      if (!channel) sender.close();
    }
  } catch {
    // An invalidation failure cannot change the outcome of a committed transaction.
  }
}

export function createEmojiSaveJournal(
  scope: string,
  notify: (listener: () => void) => void,
) {
  const databaseAvailable = hasDatabase();
  const locksAvailable = hasLocks();
  const legacyOnly = !databaseAvailable || !locksAvailable;
  const listeners = new Set<() => void>();
  let channel: BroadcastChannel | undefined;
  let snapshot: GuardedAddRecoverySnapshot = Object.freeze({
    status: "loading",
  });
  let current: Row | undefined;
  let active: EmojiEdit | undefined;
  let generation = 0;
  let durable = false;
  const canGuard = () =>
    !legacyOnly && durable && !!channel && !!globalThis.crypto?.subtle;
  let closed = false;

  function project() {
    const pending = canGuard() ? current?.pending : undefined;
    const edit = active ?? pending;
    const intentId = active ? undefined : pending?.version.id;
    const next: GuardedAddRecoverySnapshot = edit
      ? {
          status: active ? "adding" : "unconfirmed",
          shortcode: edit.shortcode,
          ...(intentId ? { intentId } : {}),
          ...(edit.operation === "remove" ? { operation: edit.operation } : {}),
        }
      : { status: closed || !current || !canGuard() ? "unavailable" : "ready" };
    if (
      snapshot.status === next.status &&
      (!("shortcode" in snapshot) ||
        (snapshot.shortcode === edit?.shortcode &&
          snapshot.operation === edit.operation &&
          snapshot.intentId === intentId))
    )
      return;
    snapshot = Object.freeze(next);
    for (const listener of listeners) notify(listener);
  }
  function adopt(state: Row | undefined, strict = false) {
    if (closed) return;
    ++generation;
    current = state;
    if (state?.pending || state?.floor) {
      try {
        localStorage.setItem(scopeKey(scope), "1");
      } catch {
        // The actual row still protects writes while it is readable.
      }
    }
    durable = strict && !!globalThis.crypto?.randomUUID;
    project();
  }
  const read = (signal?: AbortSignal) =>
    transact(
      scope,
      "readonly",
      (value, _store, strict) => ({ state: row(value), strict }),
      signal ? { signal } : undefined,
    );
  async function refresh() {
    const observed = ++generation;
    try {
      const { state, strict } = await read();
      if (observed === generation) adopt(state, strict);
    } catch {
      if (observed === generation && !current?.pending) adopt(undefined);
    }
  }
  if (legacyOnly) {
    project();
  } else {
    try {
      channel = new BroadcastChannel(scopeKey(scope));
      channel.onmessage = () => void refresh();
    } catch {
      // The lock still lets legacy edits inspect the journal safely.
    }
    void refresh();
  }

  return {
    legacyOnly,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async read(signal: AbortSignal) {
      if (closed) throw unavailable();
      if (!databaseAvailable) {
        if (knownScope(scope)) throw unavailable();
        return { state: empty, canGuard: false };
      }
      const { state, strict } = await read(signal);
      adopt(state, strict);
      return { state, canGuard: canGuard() };
    },
    async write(expected: Row, values: Values, signal: AbortSignal) {
      const next = await transact(
        scope,
        "readwrite",
        (actual, store) => {
          if (row(actual).revision !== expected.revision) throw unavailable();
          // Record potential history before a reservation can commit. This
          // only participates in fallback if IndexedDB does not exist.
          if (values.pending) localStorage.setItem(scopeKey(scope), "1");
          const state = { ...values, revision: crypto.randomUUID() };
          store.put(state, scope);
          return state;
        },
        { signal, durable: true },
      );
      adopt(next, true);
      notifyOtherWindows(scope, channel);
      return next;
    },
    lock: <T>(signal: AbortSignal, run: () => Promise<T>) =>
      lock(scope, signal, run),
    active(edit?: EmojiEdit) {
      if (closed) return;
      active = edit;
      project();
    },
    dispose() {
      closed = true;
      current = undefined;
      active = undefined;
      channel?.close();
      channel = undefined;
      project();
      listeners.clear();
    },
  };
}

export async function purgeEmojiSaveJournal(scope: string) {
  if (!hasDatabase()) {
    if (knownScope(scope)) throw unavailable();
    return;
  }
  const signal = AbortSignal.timeout(12_000);
  const purge = async () => {
    await transact(
      scope,
      "readwrite",
      (_current, store) => {
        store.delete(scope);
      },
      { signal },
    );
    try {
      localStorage.removeItem(scopeKey(scope));
    } catch {
      // An unreadable marker stays conservative if the database goes away.
    }
    notifyOtherWindows(scope);
  };
  if (hasLocks()) await lock(scope, signal, purge);
  else await purge();
}
