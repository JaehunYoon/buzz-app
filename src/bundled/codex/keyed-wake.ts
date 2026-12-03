export type KeyedMethod = "turn/start" | "turn/steer";

export type KeyedRpc = {
  supportsKeyed(method: KeyedMethod): boolean;
  request<T>(method: string, params: Record<string, unknown>): Promise<T>;
};

/** What a keyed wake sent the first time, kept so that every retry sends
 * the same bytes: Codex refuses a key reused with a different payload. */
export type KeyedPayload = Readonly<{
  input: unknown;
  settings: Readonly<Record<string, unknown>>;
}>;

/** First writer wins; resolves with the value kept. */
export type KeyedPayloadStore = {
  add(key: string, value: string): Promise<string>;
};

export type KeyedDrop = "unsupported" | "pending" | "unavailable";
export type KeyedOutcome =
  | Readonly<{ status: "delivered" }>
  | Readonly<{ status: "dropped"; reason: KeyedDrop }>;

const KEYED_ADMISSION_VERSION = 1;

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

/** Delivered only by a receipt for this thread that shows the input started
 * or steered into a turn; every other answer leaves the wake retryable. */
export function settle(response: unknown, threadId: string): KeyedOutcome {
  const receipt = (response as { receipt?: unknown } | null)?.receipt as
    | Record<string, unknown>
    | undefined;
  if (
    !receipt ||
    receipt.threadId !== threadId ||
    typeof receipt.itemId !== "string" ||
    typeof receipt.turnId !== "string"
  )
    return { status: "dropped", reason: "unavailable" };
  if (receipt.disposition === "pending")
    return { status: "dropped", reason: "pending" };
  if (
    (receipt.disposition === "started" || receipt.disposition === "steered") &&
    typeof receipt.executionTurnId === "string" &&
    receipt.executionTurnId
  )
    return { status: "delivered" };
  return { status: "dropped", reason: "unavailable" };
}

/** Sends one keyed `turn/start` or `turn/steer`. A recipient that does not
 * offer keyed admission for `method` on this connection is sent nothing;
 * there is no unkeyed fallback. A transport or Codex error rejects: the
 * outcome is unknown and the same key stays safe to retry. */
export async function sendKeyed<T>(options: {
  rpc: KeyedRpc;
  method: KeyedMethod;
  key: string;
  routing: Readonly<{ threadId: string } & Record<string, unknown>>;
  payload: KeyedPayload;
  store: KeyedPayloadStore;
  storeKey: string;
}): Promise<{ outcome: KeyedOutcome; response?: T }> {
  const { rpc, method, key, routing, store, storeKey } = options;
  if (!rpc.supportsKeyed(method))
    return { outcome: { status: "dropped", reason: "unsupported" } };
  const kept = JSON.parse(
    await store.add(storeKey, JSON.stringify(options.payload)),
  ) as KeyedPayload;
  const response = await rpc.request<T>(method, {
    ...kept.settings,
    ...routing,
    input: kept.input,
    idempotencyKey: key,
  });
  return { outcome: settle(response, routing.threadId), response };
}
