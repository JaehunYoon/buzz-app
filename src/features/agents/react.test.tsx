// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, waitFor, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  type HarnessRoutes,
  resetModelRoutesForTests,
  setModelRouters,
  withRoutes,
} from "./model-routes";
import {
  useActiveSessionAgents,
  useActiveSessions,
  useAgent,
  useMentionModels,
  AgentsContext,
} from "./react";
import type { Agent, Agents, Models } from "./service";

// Unmount first: a mounted hook would render again, after its test, when the
// routers are cleared.
afterEach(() => {
  cleanup();
  resetModelRoutesForTests();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("still finds a saved agent whose type plugin is not registered", () => {
  const agent = { pubkey: "a".repeat(64), type: "gone/echo" } as Agent;
  const agents = {
    subscribe: () => () => {},
    find: (pubkey: string) => (pubkey === agent.pubkey ? agent : undefined),
    types: () => [],
  } as unknown as Agents;
  const { result } = renderHook(() => useAgent(agents, agent.pubkey));
  expect(result.current).toEqual({ agent, type: undefined });
  const other = renderHook(() => useAgent(agents, "b".repeat(64)));
  expect(other.result.current).toBeUndefined();
});

const high = { id: "high", label: "High" };
const models = (current: string) => ({
  current,
  models: [{ id: current, label: current, efforts: [high] }],
});

it("loads models and their effort levels asynchronously before an agent runs", async () => {
  const pending = deferred<Models>();
  const agent = { pubkey: "agent", type: "codex", name: "Codex" } as Agent;
  const snapshot = { status: "ready", agents: [agent] };
  const types = [{ key: "codex", models: () => pending.promise }];
  const service = {
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AgentsContext.Provider value={service}>{children}</AgentsContext.Provider>
  );
  const { result } = renderHook(() => useMentionModels(["agent"]), {
    wrapper,
  });
  expect(result.current).toEqual([
    { pubkey: "agent", name: "Codex", current: "", models: [], loading: true },
  ]);
  await act(async () => {
    pending.resolve({ ...models("GPT test"), sendDefaults: true });
  });
  expect(result.current).toEqual([
    {
      pubkey: "agent",
      name: "Codex",
      ...models("GPT test"),
      sendDefaults: true,
    },
  ]);
});

it("loads a single model without effort levels for saved-choice validation", async () => {
  const agents = ["fixed", "tunable"].map(
    (pubkey) => ({ pubkey, type: pubkey, name: pubkey }) as Agent,
  );
  const snapshot = { status: "ready", agents };
  const types = [
    {
      key: "fixed",
      models: async () => ({
        current: "only",
        models: [{ id: "only", label: "Only", efforts: [] }],
      }),
    },
    { key: "tunable", models: async () => models("Tunable") },
  ];
  const service = {
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AgentsContext.Provider value={service}>{children}</AgentsContext.Provider>
  );
  const { result } = renderHook(() => useMentionModels(["fixed", "tunable"]), {
    wrapper,
  });
  // Both lookups settle together, so the tunable one is the barrier.
  await waitFor(() =>
    expect(result.current.map((choice) => choice.current)).toEqual([
      "only",
      "Tunable",
    ]),
  );
});

it("discards pending metadata after the mentioned agent changes", async () => {
  const pending = deferred<ReturnType<typeof models>>();
  const agents = ["old", "new"].map(
    (pubkey) => ({ pubkey, type: "type", name: pubkey }) as Agent,
  );
  const snapshot = { status: "ready", agents };
  const types = [
    {
      key: "type",
      models: async (agent: Agent) =>
        agent.pubkey === "old" ? pending.promise : models("New model"),
    },
  ];
  const service = {
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AgentsContext.Provider value={service}>{children}</AgentsContext.Provider>
  );
  const { result, rerender } = renderHook(
    ({ pubkey }) => useMentionModels([pubkey]),
    { initialProps: { pubkey: "old" }, wrapper },
  );
  rerender({ pubkey: "new" });
  await waitFor(() => expect(result.current[0]?.current).toBe("New model"));
  await act(async () => {
    pending.resolve(models("Old model"));
  });
  expect(result.current.map((choice) => choice.pubkey)).toEqual(["new"]);
});

it("lists a mentioned agent's models again when a plugin changes its routes", async () => {
  let offered: HarnessRoutes = {
    routes: [{ id: "auto-balanced", label: "Auto Balanced" }],
  };
  const notify = new Set<() => void>();
  setModelRouters([
    {
      id: "router",
      routes: () => offered,
      subscribe: (listener) => {
        notify.add(listener);
        return () => notify.delete(listener);
      },
      select: async () => undefined,
    },
  ]);
  const agent = { pubkey: "agent", type: "codex", name: "Codex" } as Agent;
  const snapshot = { status: "ready", agents: [agent] };
  const types = [
    {
      key: "codex",
      models: async () => withRoutes("codex", models("GPT test")),
    },
  ];
  const service = {
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AgentsContext.Provider value={service}>{children}</AgentsContext.Provider>
  );
  const { result } = renderHook(() => useMentionModels(["agent"]), {
    wrapper,
  });
  const ids = () => result.current[0]?.models.map((model) => model.id);
  await waitFor(() =>
    expect(ids()).toEqual(["route:auto-balanced", "GPT test"]),
  );

  offered = { routes: [{ id: "auto-fast", label: "Auto Fast" }] };
  act(() => {
    for (const listener of notify) listener();
  });
  await waitFor(() => expect(ids()).toEqual(["route:auto-fast", "GPT test"]));

  act(() => setModelRouters([]));
  await waitFor(() => expect(ids()).toEqual(["GPT test"]));
  expect(result.current[0]?.loading).toBeUndefined();
});

it("shares one view of the active sessions across every reader, and follows each type's sessions", () => {
  const upstream = new Set<() => void>();
  const typeListeners = new Set<() => void>();
  let sessions: ReadonlyMap<string, readonly string[]> = new Map();
  let types: unknown[] = [];
  const agents = {
    subscribe: (listener: () => void) => {
      upstream.add(listener);
      return () => upstream.delete(listener);
    },
    types: () => types,
    activeSessions: () => sessions,
  } as unknown as Agents;
  const type = {
    key: "harness",
    sessionControls: {
      subscribe: (listener: () => void) => {
        typeListeners.add(listener);
        return () => typeListeners.delete(listener);
      },
    },
  };
  const all = renderHook(() => useActiveSessions(agents));
  const row = renderHook(() => useActiveSessionAgents(agents, "c1"));
  const quiet = renderHook(() => useActiveSessionAgents(agents, "c2"));
  // However many readers, the agents and each type are subscribed once.
  expect(upstream.size).toBe(1);
  expect(all.result.current.size).toBe(0);
  // A type registered after the first read is followed once agents change.
  act(() => {
    types = [type];
    for (const listener of upstream) listener();
  });
  expect(typeListeners.size).toBe(1);
  const before = all.result.current;
  act(() => {
    sessions = new Map([
      ["c1", ["b", "a"]],
      ["c3", ["a"]],
    ]);
    for (const listener of typeListeners) listener();
  });
  expect([...all.result.current.keys()]).toEqual(["c1", "c3"]);
  expect(row.result.current).toEqual(["a", "b"]);
  expect(quiet.result.current).toEqual([]);
  // The same sessions again leave the readers as they were.
  const rows = row.result.current;
  const now = all.result.current;
  act(() => {
    sessions = new Map([
      ["c3", ["a"]],
      ["c1", ["a", "b"]],
    ]);
    for (const listener of typeListeners) listener();
  });
  expect(all.result.current).toBe(now);
  expect(row.result.current).toBe(rows);
  expect(now).not.toBe(before);
  all.unmount();
  row.unmount();
  quiet.unmount();
  expect(upstream.size).toBe(0);
  expect(typeListeners.size).toBe(0);
});
