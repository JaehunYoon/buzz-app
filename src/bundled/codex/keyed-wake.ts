export type KeyedMethod = "turn/start" | "turn/steer";

export type KeyedRpc = {
  supportsKeyed(method: KeyedMethod): boolean;
  request<T>(method: string, params: Record<string, unknown>): Promise<T>;
};

/** What a keyed wake sends: the method, where it goes, and the input with its
 * settings. */
export type KeyedSend = Readonly<{
  /** The wake it delivers, kept so an interrupted one can be retried. */
  wake?: Readonly<{
    channel: string;
    root?: string;
    topLevel?: true;
    text: string;
    occurrence?: string;
    plugin?: string;
  }>;
  /** The key of the interrupted wake this one retries, whose route it keeps. */
  retryOf?: string;
  method: KeyedMethod;
  routing: Readonly<{ threadId: string } & Record<string, unknown>>;
  payload: Readonly<{
    input: unknown;
    settings: Readonly<Record<string, unknown>>;
  }>;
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
  }>;

export type KeyedStore = {
  read(key: string): Promise<string | null>;
  /** Resolves with the value kept: `value`, or what was saved first. */
  add(key: string, value: string): Promise<string>;
  set(key: string, value: string | null): Promise<void>;
};

export type KeyedDrop =
  | "unsupported"
  | "pending"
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

export const wakeKey = (wake: { id: string; keyed?: true } | undefined) =>
  wake?.keyed ? `buzz-wake:${wake.id}` : undefined;

export const keyedStoreKey = (agent: string, key: string) =>
  `buzz.codex.keyed-wake.v1:${agent}:${key}`;

const parse = (text: string | null) =>
  text === null ? undefined : (JSON.parse(text) as KeyedRecord);

/** The record saved for `key`, if any. */
export async function keyedRecord(store: KeyedStore, storeKey: string) {
  return parse(await store.read(storeKey));
}

const conflict = (detail: string): KeyedOutcome => ({
  status: "dropped",
  reason: "conflict",
  detail,
});

/** The saved records of `agent`'s keyed wakes, by key. */
export async function keyedRecords(
  store: KeyedStore & { scan(prefix: string): Promise<Record<string, string>> },
  agent: string,
) {
  const prefix = keyedStoreKey(agent, "");
  return Object.entries(await store.scan(prefix)).map(
    ([name, text]) =>
      [name.slice(prefix.length), JSON.parse(text) as KeyedRecord] as const,
  );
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
 * method is sent nothing: there is no unkeyed fallback. A transport or Codex
 * error rejects, and the same key stays safe to retry. */
export async function sendKeyed<T>(options: {
  rpc: KeyedRpc;
  key: string;
  send: KeyedSend;
  store: KeyedStore;
  storeKey: string;
}): Promise<{ outcome: KeyedOutcome; response?: T }> {
  const { rpc, key, store, storeKey } = options;
  let kept = await keyedRecord(store, storeKey);
  if (kept?.conflict) return { outcome: conflict(kept.conflict) };
  if (kept?.interrupted)
    return { outcome: { status: "dropped", reason: "interrupted" } };
  if (kept && kept.routing.threadId !== options.send.routing.threadId)
    return {
      outcome: conflict(
        `The wake was keyed to thread ${kept.routing.threadId}, not ${options.send.routing.threadId}`,
      ),
    };
  if (!rpc.supportsKeyed((kept ?? options.send).method))
    return { outcome: { status: "dropped", reason: "unsupported" } };
  if (!kept) {
    kept = parse(await store.add(storeKey, JSON.stringify(options.send)));
    if (!kept || kept.routing.threadId !== options.send.routing.threadId)
      return {
        outcome: conflict("Another delivery keyed this wake to another thread"),
      };
  }
  const record = kept;
  const refuse = async (detail: string) => {
    await store.set(storeKey, JSON.stringify({ ...record, conflict: detail }));
    return { outcome: conflict(detail) };
  };
  let response: T;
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
    await store.set(
      storeKey,
      JSON.stringify({
        ...record,
        receipt: { turnId: receipt.turnId, itemId: receipt.itemId },
        ...(interrupted ? { interrupted: true } : {}),
      }),
    );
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
