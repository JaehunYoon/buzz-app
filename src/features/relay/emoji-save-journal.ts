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
  ): Promise<"confirmed" | "unconfirmed" | "unavailable">;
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

/** The reservation and its version check are one durable transaction. */
async function transact<T>(
  scope: string,
  mode: "readonly" | "readwrite",
  change: (current: unknown, store: IDBObjectStore, strict: boolean) => T,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const db = await openDatabase();
  try {
    signal?.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode, { durability: "strict" });
      const strict = tx.durability === "strict";
      if (mode === "readwrite" && !strict) {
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

function lock<T>(scope: string, signal: AbortSignal, run: () => Promise<T>) {
  if (!globalThis.navigator?.locks) return Promise.reject(unavailable());
  return navigator.locks.request(`${database}:${scope}`, { signal }, run);
}

function notifyOtherWindows(channel: BroadcastChannel | undefined) {
  // The payload has no state. All readers reread their own committed row.
  try {
    channel?.postMessage(null);
  } catch {
    // An invalidation failure cannot change the outcome of a committed transaction.
  }
}

export function createEmojiSaveJournal(
  scope: string,
  notify: (listener: () => void) => void,
) {
  const listeners = new Set<() => void>();
  let channel: BroadcastChannel | undefined;
  let snapshot: GuardedAddRecoverySnapshot = Object.freeze({
    status: "loading",
  });
  let current: Row | undefined;
  let active: EmojiEdit | undefined;
  let generation = 0;
  let durable = false;
  const canGuard = () => durable && !!channel && !!globalThis.crypto?.subtle;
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
    durable = strict && !!globalThis.crypto?.randomUUID;
    project();
  }
  const read = (signal?: AbortSignal) =>
    transact(
      scope,
      "readonly",
      (value, _store, strict) => ({ state: row(value), strict }),
      signal,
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
  if (typeof indexedDB === "undefined" || !globalThis.navigator?.locks) {
    project();
  } else {
    try {
      channel = new BroadcastChannel(`${database}:${scope}`);
      channel.onmessage = () => void refresh();
    } catch {
      // The lock still lets legacy edits inspect the journal safely.
    }
    void refresh();
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async read(signal: AbortSignal) {
      if (closed) throw unavailable();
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
          const state = { ...values, revision: crypto.randomUUID() };
          store.put(state, scope);
          return state;
        },
        signal,
      );
      adopt(next, true);
      notifyOtherWindows(channel);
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
  if (typeof indexedDB === "undefined") return;
  const signal = AbortSignal.timeout(12_000);
  await lock(scope, signal, async () => {
    await transact(
      scope,
      "readwrite",
      (_current, store) => {
        store.delete(scope);
      },
      signal,
    );
    if (typeof BroadcastChannel !== "function") return;
    const channel = new BroadcastChannel(`${database}:${scope}`);
    try {
      notifyOtherWindows(channel);
    } finally {
      channel.close();
    }
  });
}
