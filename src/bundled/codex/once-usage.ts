// The usage of a one-off turn (a watch's or a timer's), seen live. Such a turn
// runs on an ephemeral thread, which leaves no rollout for Usage to read
// later, so Buzz notes each model response as Codex reports it and records
// the turn itself (`standaloneSessions(...).record`).
//
// Codex 0.172.0 sends `thread/tokenUsage/updated` after each response of a
// thread, with `total`, the thread's running sum, and `last`, that response.
// A response is counted as the change in `total`, so an update sent twice
// adds nothing; a thread's first update counts `last`, as does one whose
// total went down. A spawned agent runs on a thread of its own, on the same
// connection: it is this turn's when the spawn call (`collabAgentToolCall`)
// names it, or its turn serves this turn (`rootTurnId`; the turn's own start
// names itself so). Its own updates count only its responses, so nothing is
// counted twice.
//
// A response is the thread's model's unless Codex says otherwise: it sends
// `model/rerouted` as the first response of a turn that another model served
// starts, before that response's update, and not again that turn. So the next
// response counted is `toModel`'s, and those after it in the turn are of no
// known model (`UNKNOWN_MODEL`), their cost unknown, until the thread's next
// turn starts.
import type {
  TokenCounts,
  UsageObservation,
} from "../../features/agents/service";
import type { TurnUsage } from "../../features/agents/standalone-sessions";
import type { AppServer } from "./rpc";

/** The model of a response whose model Codex did not say: no model has its
 * rates, so Usage counts its cost as unknown. */
export const UNKNOWN_MODEL = "unknown";
/** How long after the turn ends its spawned agents are still waited on. */
export const LATE_MS = 60_000;

type Json = Record<string, unknown>;
type Breakdown = Partial<
  Record<
    | "inputTokens"
    | "cachedInputTokens"
    | "cacheWriteInputTokens"
    | "outputTokens",
    number
  >
>;
const FIELDS = [
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
] as const;

const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const str = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

function breakdown(value: unknown): Breakdown | undefined {
  const found = object(value);
  if (!found) return undefined;
  const counts: Breakdown = {};
  for (const field of FIELDS) {
    const value = count(found[field]);
    if (value !== undefined) counts[field] = value;
  }
  return counts;
}
/** `total` less `before`, or undefined when any count went down. */
function less(total: Breakdown, before: Breakdown): Breakdown | undefined {
  const change: Breakdown = {};
  for (const field of FIELDS) {
    const now = total[field];
    if (now === undefined) continue;
    const was = before[field] ?? 0;
    if (now < was) return undefined;
    change[field] = now - was;
  }
  return change;
}
/** As the rollout reader counts a response (`usage.ts`): the input without
 * its cached part, known only with both cache counts. */
function tokens(used: Breakdown): TokenCounts {
  const {
    inputTokens: prompt,
    cachedInputTokens: cacheRead,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: output,
  } = used;
  return {
    ...(prompt !== undefined &&
    cacheRead !== undefined &&
    cacheWrite !== undefined
      ? { input: Math.max(0, prompt - cacheRead - cacheWrite) }
      : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

/** Follows the one-off turn on thread `threadId`, which answers with
 * `model`, and its spawned agents' threads, on `rpc`. */
export function onceUsage(
  rpc: Pick<AppServer, "onMessage">,
  threadId: string,
  model: string,
  now: () => number = Date.now,
) {
  type Thread = {
    model: string;
    total?: Breakdown;
    running: boolean;
    /** The model of the next response, after a reroute. */
    next?: string | undefined;
    /** Whether responses this turn are of no known model. */
    unknown?: boolean;
  };
  const threads = new Map<string, Thread>([
    [threadId, { model, running: false }],
  ]);
  const observations: UsageObservation[] = [];
  let lastAt = now();
  let rootTurn: string | undefined;
  let ended: (() => void) | undefined;
  const join = (id: string, model: string) => {
    const thread = threads.get(id);
    if (thread) return thread;
    const joined: Thread = { model, running: true };
    threads.set(id, joined);
    return joined;
  };
  const off = rpc.onMessage(({ method, params }) => {
    const p = object(params);
    const id = str(p?.threadId);
    if (!p || !id) return;
    const turn = object(p.turn);
    if (
      method === "turn/started" &&
      id !== threadId &&
      rootTurn &&
      str(turn?.rootTurnId) === rootTurn
    )
      join(id, model).running = true;
    const thread = threads.get(id);
    if (!thread) return;
    if (method === "turn/started") {
      thread.next = undefined;
      thread.unknown = false;
    }
    if (method === "model/rerouted") {
      thread.next = str(p.toModel);
      thread.unknown = !thread.next;
    }
    const item = object(p.item);
    if (item?.type === "collabAgentToolCall") {
      const spawned = str(item.model);
      const receivers = Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds
        : [];
      for (const receiver of receivers) {
        const child = str(receiver);
        if (!child || child === threadId) continue;
        const joined = join(child, spawned ?? thread.model);
        if (spawned) joined.model = spawned;
      }
    }
    if (method === "turn/completed" && id !== threadId) {
      thread.running = false;
      if (ended && [...threads.values()].every(({ running }) => !running))
        ended();
    }
    if (method !== "thread/tokenUsage/updated") return;
    const usage = object(p.tokenUsage);
    const total = breakdown(usage?.total);
    const last = breakdown(usage?.last);
    const before = thread.total;
    if (total) thread.total = total;
    const used =
      before && total ? (less(total, before) ?? last) : (last ?? total);
    if (!used || FIELDS.every((field) => !used[field])) return;
    lastAt = now();
    const served =
      thread.next ?? (thread.unknown ? UNKNOWN_MODEL : thread.model);
    if (thread.next) {
      thread.next = undefined;
      thread.unknown = true;
    }
    observations.push({
      at: lastAt,
      model: served || "codex",
      tokens: tokens(used),
    });
  });
  return {
    /** The turn's id, by which its spawned agents' turns name it. */
    turn(id: string) {
      rootTurn = id;
    },
    /** Once the turn has ended: its usage, when every spawned agent has
     * finished or after `LATE_MS`, those still running then its gaps. */
    async finish(): Promise<TurnUsage> {
      if ([...threads.values()].some(({ running }) => running))
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, LATE_MS);
          ended = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      off();
      const gaps = [...threads]
        .filter(([, { running }]) => running)
        .map(([id]) => id);
      return { lastAt, gaps, observations: [...observations] };
    },
  };
}
