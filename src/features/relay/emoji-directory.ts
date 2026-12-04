import { isTransientFailure } from "./errors";
import { createRecovery } from "./recovery";
import type { UploadedAttachment } from "./attachments";
import { byteSize } from "./budget";
import {
  EMOJI_SET,
  EMOJI_SET_KIND,
  communityEmoji,
  contentEmojiTags,
  emojiTags,
  normalizeShortcode,
  referencedEmoji,
  validEmojiSetTemplate,
  type CustomEmoji,
} from "./emoji";
import {
  createEmojiSaveJournal,
  emojiImageFingerprint,
  emojiSetVersion,
  type GuardedAddRecovery,
} from "./emoji-save-journal";
import { eventDto, newer, type RelayEvent } from "./events";
import { PublishRejected } from "./outbox";
import type { Priority, RelayReader } from "./reader";
import type { RelayWriter } from "./transport";
import { freezeArray } from "../../shared/freeze-array.ts";

export type EmojiSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  entries: readonly CustomEmoji[];
  /** The viewer's own latest set: the only one this client may republish. */
  mine: readonly CustomEmoji[];
  error?: string | undefined;
  /** The error is a failure session recovery retries; see recovery.ts. */
  transient?: true | undefined;
}>;
export type {
  GuardedAddRecovery,
  GuardedAddRecoverySnapshot,
} from "./emoji-save-journal";

export type EmojiAuthoring = Readonly<{
  writer: RelayWriter;
  partition?: string;
  upload?(file: File, signal: AbortSignal): Promise<UploadedAttachment>;
}>;
const LIMIT = 500;
const MAX_BYTES = 2 * 1024 * 1024;
export class EmojiNameTaken extends Error {
  readonly code = "emoji_name_taken";

  constructor() {
    super("That emoji name is already in use in your set.");
    this.name = "EmojiNameTaken";
  }
}

class EmojiAddUnconfirmed extends Error {
  readonly code = "emoji_add_unconfirmed";

  constructor() {
    super(
      "An emoji change is unconfirmed. Check save before editing your emojis.",
    );
  }
}

class EmojiAddRecoveryUnavailable extends Error {
  readonly code = "emoji_add_recovery_unavailable";

  constructor() {
    super(
      "The emoji save recovery or current list is unavailable. Try again when it is available.",
    );
  }
}
/** Community-owned latest complete member sets, including empty replacement evidence.
 * No LRU eviction: forgetting a replacement can resurrect a removed shortcode. */
export function createEmojiDirectory(
  reader: RelayReader,
  notify = (listener: () => void) => listener(),
  viewer?: string,
  authoring?: EmojiAuthoring,
) {
  const sets = new Map<string, { event: RelayEvent; bytes: number }>();
  const listeners = new Set<() => void>();
  let bytes = 0,
    closed = false,
    requested = false,
    limited = false;
  let controller: AbortController | undefined;
  let pending: Promise<void> | undefined;
  let pendingPriority: Priority = "background";
  /** Recovery hears when a read ends, even one that publishes nothing. */
  const settled = new Set<() => void>();
  const lifetime = new AbortController();
  let editing: Promise<unknown> = Promise.resolve();
  // Keep the last verified acknowledgement even when the catalog is cleared
  // or over budget and the relay has not caught up.
  let acknowledgedOwn: RelayEvent | undefined;
  const journal = authoring?.partition
    ? createEmojiSaveJournal(authoring.partition, notify)
    : undefined;
  let snapshot: EmojiSnapshot = Object.freeze({
    status: "idle",
    entries: freezeArray([]),
    mine: freezeArray([]),
  });
  function publish(patch: Partial<EmojiSnapshot> = {}) {
    snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of listeners) notify(listener);
  }
  function accept(incoming: readonly RelayEvent[]) {
    if (closed || limited) return;
    let changed = false;
    for (const event of incoming) {
      if (
        event.kind !== 30030 ||
        event.tags.find(([name]) => name === "d")?.[1] !== EMOJI_SET
      )
        continue;
      const old = sets.get(event.pubkey);
      if (newer(old?.event, event) === old?.event) continue;
      const size = byteSize(event);
      if (
        (!old && sets.size >= LIMIT) ||
        bytes - (old?.bytes ?? 0) + size > MAX_BYTES
      ) {
        limited = true;
        publish({
          status: "error",
          entries: freezeArray([]),
          mine: freezeArray([]),
          transient: undefined,
          error:
            "Community emoji exceeds the catalog budget. Retry after reducing the catalog.",
        });
        return;
      }
      sets.set(event.pubkey, { event, bytes: size });
      bytes += size - (old?.bytes ?? 0);
      changed = true;
    }
    if (!changed) return;
    publish({
      entries: freezeArray(
        communityEmoji([...sets.values()].map(({ event }) => event)),
      ),
      mine: viewer
        ? emojiTags(sets.get(viewer)?.event ?? { tags: [] })
        : snapshot.mine,
    });
  }
  /** Passive demand yields to other reads. An explicit retry runs in the
   * foreground and supersedes a passive load, which can spend its whole deadline
   * queued behind background profile reads without reaching the relay. */
  function load(priority: Priority): Promise<void> {
    if (closed) return Promise.resolve();
    requested = true;
    if (pending && (priority === "background" || pendingPriority === priority))
      return pending;
    controller?.abort();
    pendingPriority = priority;
    // Explicit recovery starts a new bounded read after overflow. Never expose a
    // partially retained set as ready; live replacements during this read still win.
    if (limited) {
      sets.clear();
      bytes = 0;
      limited = false;
    }
    const owned = new AbortController();
    controller = owned;
    // A loaded catalog stays ready while it revalidates: sends keep their tags
    // and pickers their custom category. Only a cold catalog shows loading.
    if (snapshot.status !== "ready")
      publish({ status: "loading", error: undefined, transient: undefined });
    else if (snapshot.error)
      publish({ error: undefined, transient: undefined });
    pending = (async () => {
      try {
        const events = await reader.read(
          [{ kinds: [30030], "#d": [EMOJI_SET], limit: LIMIT }],
          { signal: owned.signal, priority },
        );
        if (closed || owned.signal.aborted) return;
        accept(events);
        if (closed || owned.signal.aborted || limited) return;
        // NIP-01 relays return the newest events first under a limit, so a
        // capped read holds the latest sets and still resolves their shortcodes.
        publish({
          status: "ready",
          error:
            events.length >= LIMIT
              ? "Community emoji catalog may be incomplete (500-set read limit). Retry after reducing the catalog."
              : undefined,
        });
      } catch (error) {
        // A failed revalidation keeps the loaded catalog, with its error.
        if (!closed && !owned.signal.aborted)
          publish({
            status: snapshot.status === "ready" ? "ready" : "error",
            error: String(error),
            transient: isTransientFailure(error) || undefined,
          });
      } finally {
        if (controller === owned) {
          controller = undefined;
          pending = undefined;
          for (const listener of [...settled]) listener();
        }
      }
    })();
    return pending;
  }
  const refresh = () => load("foreground");
  function ensure(priority: Priority = "background") {
    // Active controls may remount on every keystroke. Promote passive demand
    // once; after an active failure, keep the error and explicit Retry stable.
    if (
      !limited &&
      (snapshot.status === "idle" ||
        (priority === "foreground" &&
          pendingPriority === "background" &&
          snapshot.status !== "ready"))
    )
      return load(priority);
    return pending ?? Promise.resolve();
  }
  function ownList(signal: AbortSignal, strong = false) {
    return reader.read(
      [
        {
          kinds: [EMOJI_SET_KIND],
          "#d": [EMOJI_SET],
          authors: [viewer ?? ""],
          limit: 1,
          ...(strong ? { consistency: "strong" as const } : {}),
        },
      ],
      { signal, fresh: true },
    );
  }

  function newestOwn(incoming: readonly RelayEvent[], current?: RelayEvent) {
    for (const event of incoming)
      if (
        event.pubkey === viewer &&
        event.kind === EMOJI_SET_KIND &&
        event.tags.find(([name]) => name === "d")?.[1] === EMOJI_SET
      )
        current = newer(current, event);
    return current;
  }

  function knownOwn() {
    const cached = viewer ? sets.get(viewer)?.event : undefined;
    return cached ? newer(acknowledgedOwn, cached) : acknowledgedOwn;
  }

  function acknowledge(event: RelayEvent) {
    if (closed) return;
    acknowledgedOwn = newer(acknowledgedOwn, event);
    accept([event]);
  }

  const checkSave: GuardedAddRecovery["check"] = async (
    signal,
    expectedIntentId,
  ) => {
    const caller = AbortSignal.any([signal, lifetime.signal]);
    const throwIfCanceled = () => {
      if (caller.aborted)
        throw new DOMException("Emoji check canceled", "AbortError");
    };
    throwIfCanceled();
    // Keep a one-argument caller bound to the pending edit it saw when it called.
    const visible = journal?.snapshot();
    const intentId =
      expectedIntentId ??
      (visible?.status === "unconfirmed" ? visible.intentId : undefined);
    if (!journal || !intentId) return "unavailable";
    const deadline = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
    try {
      return await journal.lock(deadline, async () => {
        const { state, canGuard } = await journal.read(deadline);
        deadline.throwIfAborted();
        if (!canGuard) return "unavailable";
        // The read refreshes the local snapshot even if another window has
        // already settled the intended edit or put a different one on hold.
        const intent = state.pending;
        if (intent?.version.id !== intentId) return "unconfirmed";
        const own = newestOwn(await ownList(deadline, true));
        deadline.throwIfAborted();
        if (!own) return "unconfirmed";

        // Reuse the broker's full shape check without a local-clock cutoff
        // when validating a signed set already returned by the relay.
        const complete = validEmojiSetTemplate(own, own.created_at);
        const image = own.tags.find(
          ([tag, code]) => tag === "emoji" && code === intent.shortcode,
        )?.[2];
        const matches =
          complete &&
          (intent.operation === "remove"
            ? image === undefined
            : image !== undefined &&
              (await emojiImageFingerprint(image)) === intent.image);
        deadline.throwIfAborted();

        const cached = knownOwn();
        const newest = cached ? newer(own, cached) : own;
        const observed = newer(
          intent.observed ?? undefined,
          newer(state.floor ?? undefined, emojiSetVersion(newest)),
        );
        // The strong read returns verified events. Only a complete own set
        // can settle the intent. Replaceable events prefer the newest time,
        // then the lowest id, so a different id on a winning event is newer.
        if (
          complete &&
          newer(own, intent.version) === own &&
          newer(own, observed) === own &&
          (matches || own.id !== intent.version.id)
        ) {
          await journal.write(
            state,
            { floor: emojiSetVersion(own), pending: null },
            deadline,
          );
          throwIfCanceled();
          acknowledge(own);
          return matches ? "confirmed" : "superseded";
        }
        // A stale replica cannot later release an attempt after a newer,
        // inconclusive own-set observation.
        if (observed !== intent.observed)
          await journal.write(
            state,
            { floor: state.floor, pending: { ...intent, observed } },
            deadline,
          );
        throwIfCanceled();
        return "unconfirmed";
      });
    } catch {
      throwIfCanceled();
      return "unavailable";
    }
  };

  /** Read-modify-write of the viewer's own set; an absent URL removes the shortcode. */
  async function publishEdit(
    writer: RelayWriter,
    shortcode: string,
    url?: string,
    mode: "replace" | "no-replace" | "guarded-add" = "replace",
  ): Promise<string> {
    const failure =
      url === undefined ? "Failed to remove emoji." : "Failed to add emoji.";
    const timeout = AbortSignal.timeout(12_000);
    const signal = AbortSignal.any([lifetime.signal, timeout]);
    if (!viewer) throw new Error(failure);
    const requireRecovery = mode === "guarded-add";
    if (requireRecovery && !journal) throw new EmojiAddRecoveryUnavailable();

    async function edit() {
      const local = await journal?.read(signal).catch(() => {
        throw new EmojiAddRecoveryUnavailable();
      });
      const state = local?.state;
      if (state?.pending) throw new EmojiAddUnconfirmed();
      const tracked = requireRecovery || !!state?.floor;
      if (tracked && !local?.canGuard) throw new EmojiAddRecoveryUnavailable();
      if (tracked)
        journal?.active(
          url === undefined
            ? { shortcode, operation: "remove" }
            : { shortcode },
        );
      try {
        const own = await ownList(signal, tracked).catch((error) => {
          if (tracked) throw new EmojiAddRecoveryUnavailable();
          throw error;
        });
        signal.throwIfAborted();
        accept(own);
        // A capped or refused catalog must not hide the latest own set.
        const current = newestOwn(own, knownOwn());
        if (
          state?.floor &&
          (!current || newer(current, state.floor) !== current)
        )
          throw new EmojiAddRecoveryUnavailable();
        const ownEntries = emojiTags(current ?? { tags: [] });
        if (
          mode !== "replace" &&
          ownEntries.some((entry) => entry.shortcode === shortcode)
        )
          throw new EmojiNameTaken();
        const entries = ownEntries.filter(
          (entry) => entry.shortcode !== shortcode,
        );
        if (url === undefined && entries.length === ownEntries.length)
          return shortcode;
        if (url !== undefined) entries.push({ shortcode, url });
        const template = {
          kind: EMOJI_SET_KIND,
          created_at: Math.max(
            Math.floor(Date.now() / 1000),
            (current?.created_at ?? 0) + 1,
          ),
          content: "",
          tags: [
            ["d", EMOJI_SET],
            ...entries.map((entry) => ["emoji", entry.shortcode, entry.url]),
          ],
        };
        const event = eventDto(await writer.sign(template, signal));
        if (
          event.pubkey !== viewer ||
          event.kind !== template.kind ||
          event.created_at !== template.created_at ||
          event.content !== template.content ||
          JSON.stringify(event.tags) !== JSON.stringify(template.tags)
        )
          throw new Error(failure);
        signal.throwIfAborted();

        if (journal && state && tracked) {
          const reserved = await journal
            .write(
              state,
              {
                floor: state.floor,
                pending: {
                  shortcode,
                  version: emojiSetVersion(event),
                  observed: null,
                  ...(url === undefined
                    ? { operation: "remove" }
                    : { image: await emojiImageFingerprint(url) }),
                },
              },
              signal,
            )
            .catch(() => {
              throw new EmojiAddRecoveryUnavailable();
            });
          let dispatched = false;
          try {
            signal.throwIfAborted();
            dispatched = true;
            await writer.publish(event, signal);
          } catch (error) {
            // Any error without proven non-delivery leaves an intent to check.
            if (
              dispatched &&
              (closed ||
                (!(error instanceof PublishRejected) &&
                  !writer.isNotSent?.(error)))
            )
              throw new EmojiAddUnconfirmed();
            await journal
              .write(
                reserved,
                { floor: state.floor, pending: null },
                dispatched ? lifetime.signal : AbortSignal.timeout(12_000),
              )
              .catch(() => {
                if (requireRecovery) throw new EmojiAddUnconfirmed();
              });
            throw error;
          }
          // An ordinary caller received a verified relay ACK. A local failure
          // leaves the durable intent for Check and must not report a failed edit.
          if (!requireRecovery) acknowledge(event);
          if (closed) {
            if (!requireRecovery) return shortcode;
            throw new EmojiAddUnconfirmed();
          }
          await journal
            .write(
              reserved,
              { floor: emojiSetVersion(event), pending: null },
              lifetime.signal,
            )
            .catch(() => {
              if (requireRecovery) throw new EmojiAddUnconfirmed();
            });
          if (requireRecovery) acknowledge(event);
        } else {
          await writer.publish(event, signal);
          acknowledge(event);
          signal.throwIfAborted();
        }
        return shortcode;
      } finally {
        if (tracked) journal?.active();
      }
    }

    try {
      if (!journal || journal.legacyOnly) return await edit();
      let started = false;
      return await journal
        .lock(signal, () => {
          started = true;
          return edit();
        })
        .catch((error) => {
          if (!started && !signal.aborted)
            throw new EmojiAddRecoveryUnavailable();
          throw error;
        });
    } catch (error) {
      if (
        error instanceof EmojiNameTaken ||
        error instanceof EmojiAddUnconfirmed ||
        error instanceof EmojiAddRecoveryUnavailable
      )
        throw error;
      throw new Error(
        timeout.aborted
          ? url === undefined
            ? "Timed out while removing emoji."
            : "Timed out while adding emoji."
          : failure,
      );
    }
  }
  function enqueueAdd(
    writer: RelayWriter,
    name: string,
    url: string,
    mode: "replace" | "no-replace" | "guarded-add",
  ) {
    const shortcode = normalizeShortcode(name);
    if (!shortcode)
      return Promise.reject(
        new Error(
          "Invalid emoji name. Use letters, numbers, hyphen, or underscore.",
        ),
      );
    if (closed) return Promise.reject(new Error("Failed to add emoji."));
    const run = editing.then(() => publishEdit(writer, shortcode, url, mode));
    editing = run.catch(() => undefined);
    return run;
  }
  const queries = Object.freeze({
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ensure,
    refresh,
    ...(authoring
      ? {
          /** Removes only from the viewer's set; absent or invalid names are no-ops. */
          remove(name: string): Promise<void> {
            const shortcode = normalizeShortcode(name);
            if (!shortcode) return Promise.resolve();
            if (closed)
              return Promise.reject(new Error("Failed to remove emoji."));
            const run = editing.then(() =>
              publishEdit(authoring.writer, shortcode),
            );
            editing = run.catch(() => undefined);
            return run.then(() => undefined);
          },
        }
      : {}),
    ...(authoring?.upload
      ? {
          upload: authoring.upload,
          /** Older hosts can accept the call while ignoring its options. */
          addSupportsNoReplace: true as const,
          ...(journal
            ? {
                guardedEmojiEdits: Object.freeze({
                  snapshot: journal.snapshot,
                  subscribe: journal.subscribe,
                  check: checkSave,
                  add: (name, url) =>
                    enqueueAdd(authoring.writer, name, url, "guarded-add"),
                } satisfies GuardedAddRecovery),
              }
            : {}),
          /** Adds a shortcode, replacing it by default. Returns the normalized shortcode. */
          add(
            name: string,
            url: string,
            options?: Readonly<{ replace: false }>,
          ): Promise<string> {
            return enqueueAdd(
              authoring.writer,
              name,
              url,
              options?.replace === false ? "no-replace" : "replace",
            );
          },
        }
      : {}),
  });
  function clear() {
    controller?.abort();
    controller = undefined;
    pending = undefined;
    sets.clear();
    bytes = 0;
    limited = false;
    publish({
      status: "idle",
      entries: freezeArray([]),
      mine: freezeArray([]),
      error: undefined,
      transient: undefined,
    });
    // Authority can cancel the initial optional read. Restart once per clear, not per render.
    if (requested && !closed)
      queueMicrotask(() => {
        if (!closed) void ensure();
      });
  }
  function reconnect() {
    if (!requested || closed) return;
    controller?.abort();
    controller = undefined;
    pending = undefined;
    void load("background");
  }
  // The catalog's only retry owner: a transient failure, cold or of a ready
  // catalog's refresh, retries with the shared capped backoff until it loads.
  // A read in flight is busy, so a ready catalog's refresh keeps the backoff.
  // Session recovery stays out of it; its state and notice describe the
  // relay connection. Equal jitter keeps clients that failed together, as on
  // a relay restart, from retrying in step.
  const recovery = createRecovery(
    [
      {
        status: () =>
          snapshot.transient ? "failed" : pending ? "busy" : "settled",
        subscribe(listener) {
          const stop = queries.subscribe(listener);
          settled.add(listener);
          return () => {
            stop();
            settled.delete(listener);
          };
        },
        retry: () => void refresh(),
      },
    ],
    {
      setTimeout: (callback, ms) =>
        globalThis.setTimeout(callback, ms * (0.5 + Math.random() / 2)),
      clearTimeout: (handle) =>
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
  );
  return {
    queries,
    accept,
    clear,
    reconnect,
    /** A continuous profiles replay delivered every set change since the last
     * connection heard the relay, so a complete ready catalog stays as it is.
     * Anything else, a read still out from before the drop included, reads
     * again as on any reconnect. */
    resume() {
      if (pending || snapshot.status !== "ready" || snapshot.error || limited)
        reconnect();
    },
    tags(content: string): string[][] {
      const codes = referencedEmoji(content);
      if (!codes.length) return [];
      if (closed) throw new Error("Community session is closed");
      if (snapshot.status !== "ready") {
        // A send retries a cold failure, but passive mounts cannot repeat
        // reads; refresh() shares a pending one. Overflow would repeat on every
        // read, so it waits for an explicit retry. The composer keeps this text
        // after the read settles, so it must not claim the read is still running.
        void (snapshot.status === "error" && !limited ? refresh() : ensure());
        throw new Error(
          snapshot.status === "error"
            ? `Community emoji unavailable. Retry message preparation or open the emoji picker. ${snapshot.error ?? ""}`
            : "Community emoji isn't ready. Your draft is kept; try sending again shortly.",
        );
      }
      return contentEmojiTags(content, snapshot.entries);
    },
    dispose() {
      closed = true;
      acknowledgedOwn = undefined;
      journal?.dispose();
      recovery.dispose();
      lifetime.abort();
      clear();
      listeners.clear();
    },
  };
}
