import { codexWakeKey } from "../../features/agent-harness/codex-wake-key";

export { keyedStoreKey } from "../../features/agent-harness/codex-wake-key";

export type KeyedMethod = "turn/start" | "turn/steer";

export type KeyedRpc = {
  supportsKeyed(method: KeyedMethod): boolean;
  request<T>(method: string, params: Record<string, unknown>): Promise<T>;
};

/** What a keyed wake sends: the method, where it goes, and the input with its
 * settings. */
export type KeyedSend = Readonly<{
  method: KeyedMethod;
  routing: Readonly<{ threadId: string } & Record<string, unknown>>;
  payload: Readonly<{
    input: unknown;
    settings: Readonly<Record<string, unknown>>;
  }>;
  notes?: readonly string[];
  shown?: readonly string[];
}>;

/** Saved under the key before the first dispatch, first writer winning, so
 * every retry sends the same method, route and bytes. `receipt` is the ids
 * Codex fixed for the key, and `conflict` the reason a key can never settle. */
export type KeyedRecord = KeyedSend &
  Readonly<{
    receipt?: Readonly<{ turnId: string; itemId: string }>;
    conflict?: string;
    /** Codex settled it as interrupted with its dispatch uncertain. */
    interrupted?: true;
    refusedSteer?: true;
    refused?: true;
  }>;

export const replaceablePreparedKey = (record: KeyedRecord) =>
  record.method === "turn/start" &&
  !record.receipt &&
  !record.interrupted &&
  !record.refused &&
  !record.conflict;

export type KeyedStore = {
  read(key: string): Promise<string | null>;
  /** Resolves with the value kept: `value`, or what was saved first. */
  add(key: string, value: string): Promise<string>;
  set(key: string, value: string | null): Promise<void>;
};

export type KeyedDrop =
  | "unsupported"
  | "pending"
  | "refused"
  | "unavailable"
  | "conflict"
  | "interrupted";
export type KeyedOutcome =
  | Readonly<{ status: "delivered" }>
  | Readonly<{ status: "dropped"; reason: KeyedDrop; detail?: string }>;

const KEYED_ADMISSION_VERSION = 1;
const ADMITTED = { "turn/start": "started", "turn/steer": "steered" } as const;
/** Codex's refusals that no retry can change: the key belongs to another
 * thread, or was used with other input. */
const PERMANENT = /belongs to thread|different payload/;

/** Whether an `initialize` result offers keyed admission for `method`. */
export const keyedAdmission = (initialized: unknown, method: KeyedMethod) => {
  const capabilities = (initialized as { capabilities?: unknown } | null)
    ?.capabilities;
  const offered = (capabilities as { keyedAdmission?: unknown } | null)
    ?.keyedAdmission as { version?: unknown; methods?: unknown } | undefined;
  return (
    offered?.version === KEYED_ADMISSION_VERSION &&
    Array.isArray(offered.methods) &&
    offered.methods.includes(method)
  );
};

/** The key of a saved wake, whose earlier keyed sends pin its thread. */
export const savedKey = (wake: { id: string; keyed?: true } | undefined) =>
  wake?.keyed ? codexWakeKey(wake.id) : undefined;
/** The key a saved wake is sent with, when the recipient offers keyed
 * admission for `method`; otherwise it is sent unkeyed. */
export const wakeKey = (
  wake: { id: string; keyed?: true } | undefined,
  rpc: Pick<KeyedRpc, "supportsKeyed">,
  method: KeyedMethod,
) => (rpc.supportsKeyed(method) ? savedKey(wake) : undefined);

const parse = (text: string | null) =>
  text === null ? undefined : (JSON.parse(text) as KeyedRecord);

/** The record saved for `key`, if any. */
export async function keyedRecord(
  store: Pick<KeyedStore, "read">,
  storeKey: string,
) {
  return parse(await store.read(storeKey));
}

const conflict = (detail: string): KeyedOutcome => ({
  status: "dropped",
  reason: "conflict",
  detail,
});

async function prepareKeyed(
  rpc: KeyedRpc,
  send: KeyedSend,
  store: KeyedStore,
  storeKey: string,
  replace?: () => Promise<boolean>,
): Promise<{ record: KeyedRecord } | { outcome: KeyedOutcome }> {
  let kept = await keyedRecord(store, storeKey);
  if (kept?.conflict) return { outcome: conflict(kept.conflict) };
  if (kept?.refused)
    return { outcome: { status: "dropped", reason: "refused" } };
  if (kept?.interrupted)
    return { outcome: { status: "dropped", reason: "interrupted" } };
  if (kept && kept.routing.threadId !== send.routing.threadId) {
    if (!replace || !replaceablePreparedKey(kept))
      return {
        outcome: conflict(
          `The wake was keyed to thread ${kept.routing.threadId}, not ${send.routing.threadId}`,
        ),
      };
    if (!rpc.supportsKeyed(send.method))
      return { outcome: { status: "dropped", reason: "unsupported" } };
    // The host claim must win before replacing what an older sender prepared.
    if (!(await replace()))
      return { outcome: { status: "dropped", reason: "unavailable" } };
    await store.set(storeKey, JSON.stringify(send));
    kept = send;
  }
  if (kept?.refusedSteer) {
    if (send.method !== "turn/start")
      return { outcome: { status: "dropped", reason: "unavailable" } };
    if (!rpc.supportsKeyed("turn/start"))
      return { outcome: { status: "dropped", reason: "unsupported" } };
    await store.set(storeKey, JSON.stringify(send));
    kept = send;
  }
  if (!rpc.supportsKeyed((kept ?? send).method))
    return { outcome: { status: "dropped", reason: "unsupported" } };
  if (!kept) {
    kept = parse(await store.add(storeKey, JSON.stringify(send)));
    if (!kept || kept.routing.threadId !== send.routing.threadId)
      return {
        outcome: conflict("Another delivery keyed this wake to another thread"),
      };
  }
  return { record: kept };
}

/** Sends one keyed `turn/start` or `turn/steer` and settles it from Codex's
 * receipt alone.
 *
 * Delivered needs a receipt for the saved thread, for the saved method, with
 * the ids Codex first fixed for the key, that shows the input started or
 * steered into a turn. Unsupported, pending and every unknown outcome stay
 * retryable; a key Codex says belongs to another thread, or was used with
 * other input, or whose receipt contradicts the record, is a conflict and is
 * never sent again. A receipt Codex settles as interrupted, or marks
 * `dispatchUncertain`, is saved and is never delivered nor sent again by
 * itself: only a new key, by the owner's explicit retry, sends it anew. A
 * recipient that does not offer keyed admission for the
 * method is sent nothing: there is no unkeyed fallback. An explicit Codex
 * refusal records non-delivery. A lost transport reply leaves it unknown. */
export async function sendKeyed<T>(options: {
  rpc: KeyedRpc;
  key: string;
  send: KeyedSend;
  store: KeyedStore;
  storeKey: string;
  current?: () => boolean;
  beforeSend?: (input: unknown) => Promise<boolean>;
  onSend?: (record: KeyedRecord) => void;
  replacePreparedThread?: boolean;
  isRefused?: (error: unknown) => boolean;
}): Promise<{ outcome: KeyedOutcome; response?: T }> {
  const { rpc, key, store, storeKey } = options;
  let replacedClaim = false;
  const replace =
    options.replacePreparedThread && options.beforeSend
      ? async () => {
          if (options.current?.() === false) return false;
          replacedClaim =
            (await options.beforeSend?.(options.send.payload.input)) === true;
          return replacedClaim;
        }
      : undefined;
  const prepared = await prepareKeyed(
    rpc,
    options.send,
    store,
    storeKey,
    replace,
  ).catch((error: unknown) => {
    console.warn("A Codex keyed request was not saved", error);
    return {
      outcome: {
        status: "dropped",
        reason: replacedClaim ? "refused" : "pending",
      },
    } as const;
  });
  if ("outcome" in prepared) return prepared;
  const { record } = prepared;
  const refuse = async (detail: string) => {
    await store.set(storeKey, JSON.stringify({ ...record, conflict: detail }));
    return { outcome: conflict(detail) };
  };
  if (options.current?.() === false)
    return {
      outcome: {
        status: "dropped",
        reason: replacedClaim ? "refused" : "unavailable",
      },
    };
  const claimed =
    replacedClaim || (await options.beforeSend?.(record.payload.input));
  if (claimed === false || options.current?.() === false)
    return {
      outcome: {
        status: "dropped",
        reason: claimed ? "refused" : "unavailable",
      },
    };
  let response: T;
  options.onSend?.(record);
  try {
    response = await rpc.request<T>(record.method, {
      ...record.payload.settings,
      ...record.routing,
      input: record.payload.input,
      idempotencyKey: key,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (PERMANENT.test(reason)) return refuse(reason);
    if (
      record.method === "turn/steer" &&
      options.send.method === "turn/steer" &&
      !record.receipt &&
      reason === "no active turn to steer" &&
      options.isRefused?.(error)
    ) {
      try {
        await store.set(
          storeKey,
          JSON.stringify({ ...record, refusedSteer: true }),
        );
      } catch (error) {
        console.warn("A Codex steer refusal was not saved", error);
        return {
          outcome: { status: "dropped", reason: "refused", detail: reason },
        };
      }
      throw error;
    }
    if (!record.receipt && options.isRefused?.(error)) {
      await store
        .set(storeKey, JSON.stringify({ ...record, refused: true }))
        .catch((error) => console.warn("A Codex refusal was not saved", error));
      return {
        outcome: { status: "dropped", reason: "refused", detail: reason },
      };
    }
    throw error;
  }
  const receipt = (response as { receipt?: unknown } | null)?.receipt as
    | Record<string, unknown>
    | undefined;
  if (
    !receipt ||
    receipt.threadId !== record.routing.threadId ||
    typeof receipt.itemId !== "string" ||
    typeof receipt.turnId !== "string"
  )
    return { outcome: { status: "dropped", reason: "unavailable" }, response };
  if (
    receipt.admittedDisposition !== ADMITTED[record.method] ||
    (record.receipt &&
      (record.receipt.itemId !== receipt.itemId ||
        record.receipt.turnId !== receipt.turnId))
  )
    return refuse("Codex answered the key with a receipt that does not match");
  const interrupted =
    receipt.disposition === "interrupted" || receipt.dispatchUncertain === true;
  if (!record.receipt || interrupted)
    await store
      .set(
        storeKey,
        JSON.stringify({
          ...record,
          receipt: { turnId: receipt.turnId, itemId: receipt.itemId },
          ...(interrupted ? { interrupted: true } : {}),
        }),
      )
      .catch((error: unknown) => {
        console.warn("A Codex keyed receipt was not saved", error);
      });
  if (interrupted)
    return {
      outcome: { status: "dropped", reason: "interrupted" },
      response,
    };
  if (receipt.disposition === "pending")
    return { outcome: { status: "dropped", reason: "pending" }, response };
  if (
    (receipt.disposition === "started" || receipt.disposition === "steered") &&
    typeof receipt.executionTurnId === "string" &&
    receipt.executionTurnId
  )
    return { outcome: { status: "delivered" }, response };
  return { outcome: { status: "dropped", reason: "unavailable" }, response };
}
