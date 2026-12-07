// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { LATE_MS, onceUsage, UNKNOWN_MODEL } from "./once-usage";
import type { Wire } from "./rpc";

afterEach(() => {
  vi.useRealTimers();
});

/** A stand-in app-server connection that the test sends notifications on. */
function connection() {
  const listeners = new Set<(wire: Wire) => void>();
  return {
    onMessage(listener: (wire: Wire) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send(method: string, params: unknown) {
      for (const listener of listeners) listener({ method, params });
    },
    get listening() {
      return listeners.size;
    },
  };
}
/** Codex's token breakdown, as `thread/tokenUsage/updated` reports it. */
const usage = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
/** One response's update: `total` so far on the thread, and `last`. */
const update = (
  threadId: string,
  total: ReturnType<typeof usage>,
  last: ReturnType<typeof usage>,
) =>
  [
    "thread/tokenUsage/updated",
    { threadId, turnId: "turn", tokenUsage: { total, last } },
  ] as const;

it("counts each model response once from Codex's running totals, under the model that answered it until a reroute", async () => {
  const rpc = connection();
  let now = 1_000;
  const recorder = onceUsage(rpc, "root", "gpt-a", () => now);
  recorder.turn("turn-1");
  now = 2_000;
  rpc.send(...update("root", usage(1000, 0, 20), usage(1000, 0, 20)));
  // The same update again, as after a reconnect, adds nothing.
  rpc.send(...update("root", usage(1000, 0, 20), usage(1000, 0, 20)));
  rpc.send("model/rerouted", {
    threadId: "root",
    turnId: "turn-1",
    fromModel: "gpt-a",
    toModel: "gpt-b",
  });
  now = 3_000;
  rpc.send(...update("root", usage(2500, 800, 50), usage(1500, 800, 30)));
  // Another agent's thread on the same server is not this turn's.
  rpc.send(...update("elsewhere", usage(9, 0, 9), usage(9, 0, 9)));
  rpc.send("turn/completed", {
    threadId: "root",
    turn: { id: "turn-1", status: "completed" },
  });
  await expect(recorder.finish()).resolves.toEqual({
    lastAt: 3_000,
    gaps: [],
    observations: [
      {
        at: 2_000,
        model: "gpt-a",
        tokens: { input: 1000, output: 20, cacheRead: 0, cacheWrite: 0 },
      },
      {
        at: 3_000,
        model: UNKNOWN_MODEL,
        tokens: { input: 700, output: 30, cacheRead: 800, cacheWrite: 0 },
      },
    ],
  });
  expect(rpc.listening).toBe(0);
});

it("counts a spawned agent under its own model, as either multi-agent protocol reports it, including what it reports after the parent's turn ends", async () => {
  const rpc = connection();
  const recorder = onceUsage(rpc, "root", "gpt-a", () => 5);
  recorder.turn("turn-1");
  rpc.send(...update("root", usage(1000, 0, 20), usage(1000, 0, 20)));
  rpc.send("item/completed", {
    threadId: "root",
    turnId: "turn-1",
    item: {
      type: "collabAgentToolCall",
      tool: "spawnAgent",
      receiverThreadIds: ["child"],
      model: "gpt-luna",
    },
  });
  // Codex 0.174's multi_agent_v2 names the model of the agent it spawned in
  // an activity item instead.
  rpc.send("item/completed", {
    threadId: "root",
    turnId: "turn-1",
    item: {
      type: "subAgentActivity",
      id: "call-2",
      kind: "started",
      agentThreadId: "v2-child",
      agentPath: "/root/helper",
      model: "gpt-sol",
      reasoningEffort: null,
    },
  });
  rpc.send("turn/started", {
    threadId: "child",
    turn: { id: "child-turn", rootTurnId: "turn-1" },
  });
  rpc.send("turn/started", {
    threadId: "v2-child",
    turn: { id: "v2-turn", rootTurnId: "turn-1" },
  });
  rpc.send(...update("v2-child", usage(200, 0, 2), usage(200, 0, 2)));
  // A grandchild, known first only by the root turn it serves, so of no
  // known model until its spawn says, and one never named at all.
  rpc.send("turn/started", {
    threadId: "grandchild",
    turn: { id: "g-turn", rootTurnId: "turn-1" },
  });
  rpc.send(...update("grandchild", usage(10, 0, 1), usage(10, 0, 1)));
  rpc.send("item/completed", {
    threadId: "v2-child",
    turnId: "v2-turn",
    item: {
      type: "subAgentActivity",
      id: "call-3",
      kind: "started",
      agentThreadId: "grandchild",
      agentPath: "/root/helper/sub",
      model: "gpt-mini",
      reasoningEffort: null,
    },
  });
  rpc.send("turn/started", {
    threadId: "unnamed",
    turn: { id: "u-turn", rootTurnId: "turn-1" },
  });
  rpc.send(...update("unnamed", usage(7, 0, 1), usage(7, 0, 1)));
  for (const [threadId, id] of [
    ["grandchild", "g-turn"],
    ["unnamed", "u-turn"],
    ["v2-child", "v2-turn"],
    ["root", "turn-1"],
  ])
    rpc.send("turn/completed", {
      threadId,
      turn: { id, status: "completed" },
    });
  const done = recorder.finish();
  // The child's total covers only its own responses, never the parent's.
  rpc.send(...update("child", usage(300, 0, 4), usage(300, 0, 4)));
  rpc.send("turn/completed", {
    threadId: "child",
    turn: { id: "child-turn", status: "completed" },
  });
  const found = await done;
  expect(found.gaps).toEqual([]);
  expect(
    found.observations.map(({ model, tokens }) => [model, tokens]),
  ).toEqual([
    ["gpt-a", { input: 1000, output: 20, cacheRead: 0, cacheWrite: 0 }],
    ["gpt-sol", { input: 200, output: 2, cacheRead: 0, cacheWrite: 0 }],
    ["gpt-mini", { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }],
    [UNKNOWN_MODEL, { input: 7, output: 1, cacheRead: 0, cacheWrite: 0 }],
    ["gpt-luna", { input: 300, output: 4, cacheRead: 0, cacheWrite: 0 }],
  ]);
});

it("stops waiting on a spawned agent that never finishes, and says so", async () => {
  vi.useFakeTimers();
  const rpc = connection();
  const recorder = onceUsage(rpc, "root", "gpt-a");
  recorder.turn("turn-1");
  rpc.send("turn/started", {
    threadId: "child",
    turn: { id: "child-turn", rootTurnId: "turn-1" },
  });
  rpc.send(...update("child", usage(50, 0, 5), usage(50, 0, 5)));
  const done = recorder.finish();
  await vi.advanceTimersByTimeAsync(LATE_MS);
  const found = await done;
  expect(found.gaps).toEqual(["child"]);
  expect(found.observations).toHaveLength(1);
  expect(rpc.listening).toBe(0);
});

it("saves a turn as soon as it ends when its own start arrives after the reply, as Codex sends it", async () => {
  vi.useFakeTimers();
  const rpc = connection();
  const recorder = onceUsage(rpc, "root", "gpt-a");
  recorder.turn("turn-1");
  // Codex 0.172.0 names the turn's own id as its root turn.
  rpc.send("turn/started", {
    threadId: "root",
    turn: { id: "turn-1", rootTurnId: "turn-1" },
  });
  rpc.send(...update("root", usage(100, 0, 5), usage(100, 0, 5)));
  rpc.send("turn/completed", {
    threadId: "root",
    turn: { id: "turn-1", status: "completed" },
  });
  let found: Awaited<ReturnType<typeof recorder.finish>> | undefined;
  void recorder.finish().then((usage) => {
    found = usage;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(found?.gaps).toEqual([]);
  expect(found?.observations).toHaveLength(1);
  expect(rpc.listening).toBe(0);
});

it("counts what follows a reroute in that turn at no known model, its tokens kept, as Codex ties no update to the rerouted response", async () => {
  const rpc = connection();
  const recorder = onceUsage(rpc, "root", "gpt-5.2", () => 7);
  recorder.turn("turn-1");
  // Codex says once a turn, as a response from another model starts, that
  // it was rerouted. That response reported no usage, so the next update is
  // the following response's, which the requested model may have served.
  rpc.send("model/rerouted", {
    threadId: "root",
    turnId: "turn-1",
    fromModel: "gpt-5.2",
    toModel: "gpt-6.1-sol",
  });
  rpc.send(...update("root", usage(1000, 0, 20), usage(1000, 0, 20)));
  rpc.send("turn/completed", {
    threadId: "root",
    turn: { id: "turn-1", status: "completed" },
  });
  const found = await recorder.finish();
  expect(found.observations).toEqual([
    {
      at: 7,
      model: UNKNOWN_MODEL,
      tokens: { input: 1000, output: 20, cacheRead: 0, cacheWrite: 0 },
    },
  ]);
});

it("knows a spawned agent's model again at its next turn after a reroute", async () => {
  const rpc = connection();
  const recorder = onceUsage(rpc, "root", "gpt-a", () => 7);
  recorder.turn("turn-1");
  rpc.send("item/completed", {
    threadId: "root",
    turnId: "turn-1",
    item: {
      type: "collabAgentToolCall",
      receiverThreadIds: ["child"],
      model: "gpt-luna",
    },
  });
  rpc.send("model/rerouted", {
    threadId: "child",
    turnId: "c1",
    fromModel: "gpt-luna",
    toModel: "gpt-b",
  });
  rpc.send(...update("child", usage(10, 0, 1), usage(10, 0, 1)));
  rpc.send(...update("child", usage(30, 0, 2), usage(20, 0, 1)));
  rpc.send("turn/completed", {
    threadId: "child",
    turn: { id: "c1", status: "completed" },
  });
  rpc.send("turn/started", {
    threadId: "child",
    turn: { id: "c2", rootTurnId: "turn-1" },
  });
  rpc.send(...update("child", usage(60, 0, 3), usage(30, 0, 1)));
  rpc.send("turn/completed", {
    threadId: "child",
    turn: { id: "c2", status: "completed" },
  });
  const found = await recorder.finish();
  expect(found.observations.map(({ model }) => model)).toEqual([
    UNKNOWN_MODEL,
    UNKNOWN_MODEL,
    "gpt-luna",
  ]);
  expect(found.gaps).toEqual([]);
});
