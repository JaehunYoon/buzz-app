import type { AgentExecutionBinding } from "../../features/agents/execution";
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentType } from "../../features/agents/service";
import { CodexLogoIcon } from "../../shared/design-system/icons";
import { CodexRuntime } from "./runtime";
import { CodexSetup } from "./setup";
import { CodexProvider } from "./tabs";
import { readUsage } from "./usage";
import { apply, inject, MAINTENANCE_MS } from "./index";
import { standaloneSessions } from "../../features/agents/standalone-sessions";
import { localStore } from "../../features/agents/store";
import { apply as applyClaude } from "../claude-code/index";
import { apply as applyGoose } from "../goose/index";
import { apply as applyPi } from "../pi/index";

vi.mock("./launcher", () => ({
  // Buzz's file commands are the launcher's own tests'; these start its
  // processes by name.
  codexLauncher: (host: { spawn?: (...args: never[]) => unknown }) =>
    host.spawn && {
      spawn: host.spawn.bind(host),
      dispose: async () => {},
    },
}));

const desktop = vi.hoisted(() => ({ tauri: true }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => desktop.tauri }));
vi.mock("./usage", async (original) => ({
  ...(await original<typeof import("./usage")>()),
  readUsage: vi.fn(async () => []),
}));
/** The persistent usage cache, as main's IndexedDB keeps it across restarts. */
const persisted = vi.hoisted(
  () => new Map<string, { stamp: string; value: unknown }>(),
);
vi.mock("../../features/agents/session-usage", async (original) => ({
  ...(await original<typeof import("../../features/agents/session-usage")>()),
  usageCache: () => ({
    purged: false,
    load: async (_harness: string, prefix: string) =>
      new Map([...persisted].filter(([key]) => key.startsWith(prefix))),
    save: (_harness: string, key: string, stamp: string, value: unknown) => {
      persisted.set(key, { stamp, value });
    },
  }),
}));

beforeEach(() => {
  desktop.tauri = true;
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
});
afterEach(() => {
  localStorage.clear();
  persisted.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Applies the plugin to a stand-in context and returns the registered type. */
function applied(
  binding?: AgentExecutionBinding,
  applyType = apply,
  storage = localStore(localStorage),
  host: object = { spawn: vi.fn(), readFile: vi.fn() },
) {
  let type: AgentType | undefined;
  const subscribe = () => () => undefined;
  const ctx = {
    agentProtection: { registerModels: vi.fn() },
    settingsCards: { register: vi.fn() },
    pluginOwner: { id: "buzz.codex", revision: "r1" },
    host: { request: vi.fn(), ...host },
    agents: {
      executionBinding: () => binding,
      inspectExecution: async () => binding,
      execution: async () => undefined,
      register: (registered: AgentType) => {
        type = registered;
      },
      snapshot: () => ({ status: "ready", agents: [], running: [] }),
      relay: () => undefined,
      subscribe,
      storage,
    },
    effect: vi.fn(),
  };
  applyType(ctx as never);
  return type;
}

it.each([
  ["Claude", applyClaude],
  ["Goose", applyGoose],
  ["Pi", applyPi],
])("keeps session scope when switching between Codex and %s", (_, plugin) => {
  const codex = applied();
  const target = applied(undefined, plugin);
  const migrate = (
    source: AgentType | undefined,
    destination: AgentType | undefined,
    saved: unknown,
  ) =>
    destination?.adopt?.(
      source?.carry?.(saved) ?? {},
      destination.defaults().config,
    );
  for (const scope of ["thread", "channel", "community"]) {
    const switched = migrate(codex, target, {
      scope,
      instructions: "Triage.",
      model: "codex-only",
    });
    expect(switched).toMatchObject({
      scope,
      instructions: "Triage.",
      model: "",
    });
    expect(migrate(target, codex, switched)).toMatchObject({
      scope,
      instructions: "Triage.",
    });
  }
});

it("injects the settings cards it asks whether Usage is on from", () => {
  expect(inject).toContain("settingsCards");
});

it("registers in the desktop app on every OS", () => {
  const check = vi.spyOn(CodexProvider.prototype, "check").mockResolvedValue();
  const type = applied();
  expect(check).not.toHaveBeenCalled();
  expect(type).toMatchObject({
    id: "codex",
    title: "Codex",
    Create: expect.any(Function),
    icon: CodexLogoIcon,
    gateway: { harness: "codex", mode: "attribution" },
  });
  expect(type?.provider).toBeDefined();
  expect(type?.tabs?.map(({ title, role }) => [title, role])).toEqual([
    ["Settings", "settings"],
    ["Activity", "activity"],
  ]);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  expect(applied()).toBeDefined();
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  expect(applied()).toBeDefined();
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  desktop.tauri = false;
  expect(applied()).toBeUndefined();
});

it("adopts an agent's instructions and compatible workspace without its model", () => {
  const type = applied();
  const saved = type?.defaults().config;
  expect(type?.skillFolders).toEqual([
    "$CODEX_HOME/skills",
    "~/.agents/skills",
  ]);
  expect(
    type?.adopt?.({ instructions: "Triage.", model: "gpt" } as never, saved),
  ).toEqual({ ...(saved as object), instructions: "Triage." });
  expect(type?.adopt?.({ workspace: "/work/code" }, saved)).toEqual({
    ...(saved as object),
    workspace: "/work/code",
  });
  expect(type?.adopt?.({ workspace: "~/code" }, saved)).toEqual({
    ...(saved as object),
    workspace: "~/code",
  });
  // A workspace Codex cannot run in stays the default.
  expect(type?.adopt?.({ workspace: "code" }, saved)).toEqual(saved);
  expect(
    type?.carry?.({ ...(saved as object), model: "gpt", instructions: " " }),
  ).toEqual({});
  expect(
    type?.carry?.({ instructions: "Triage.", workspace: "/work/code" }),
  ).toEqual({ instructions: "Triage.", workspace: "/work/code" });
  expect(type?.describeMigration?.(saved)).toEqual([
    { id: "model", label: "Model", isOverride: false },
    { id: "thinking", label: "Thinking", isOverride: false },
    { id: "voice", label: "Voice", isOverride: false },
    { id: "apps", label: "Codex apps and plugins", isOverride: false },
  ]);
  expect(
    type?.describeMigration?.({
      ...(saved as object),
      model: "gpt-5",
      effort: "high",
      scope: "channel",
      voice: "maple",
      apps: true,
    }),
  ).toEqual([
    { id: "model", label: "Model", isOverride: true },
    { id: "thinking", label: "Thinking", isOverride: true },
    { id: "voice", label: "Voice", isOverride: true },
    { id: "apps", label: "Codex apps and plugins", isOverride: true },
  ]);
  expect(type?.migrationWarning).toBe(
    "Any commands Codex left running will stop.",
  );
});

it("stops agents that stop running even when the agent list could not be read", () => {
  const sync = vi.spyOn(CodexRuntime.prototype, "sync");
  const agent = { pubkey: "agent", type: "buzz.codex/codex" };
  let state = { status: "ready", agents: [agent], running: [agent] };
  let notify = () => undefined;
  apply({
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.codex" },
    host: { spawn: vi.fn(), request: vi.fn() },
    agents: {
      executionBinding: () => undefined,
      inspectExecution: async () => undefined,
      execution: async () => undefined,
      register: () => undefined,
      snapshot: () => state,
      relay: () => undefined,
      subscribe: (listener: () => undefined) => {
        notify = listener;
        return () => undefined;
      },
    },
    effect: vi.fn(),
  } as never);
  expect(sync).toHaveBeenLastCalledWith([agent]);
  // A failed refresh keeps the list; leaving the community then empties it.
  state = { ...state, status: "error", agents: [], running: [] };
  notify();
  expect(sync).toHaveBeenLastCalledWith([]);
});

it("starts the server once Codex is updated and checked, only while a Codex agent runs", async () => {
  /** What the next update and check leave behind. */
  let left: { running?: "install"; readiness: string } = { readiness: "ready" };
  /** Held updates and checks, released in order. */
  const held: (() => void)[] = [];
  const hold = (target: object, change: () => object) =>
    new Promise<void>((resolve) => {
      held.push(() => {
        const own = target as { state: object };
        own.state = { ...own.state, ...change() };
        resolve();
      });
    });
  const update = vi
    .spyOn(CodexSetup.prototype, "update")
    .mockImplementation(function (this: CodexSetup) {
      return hold(this, () => ({ running: left.running }));
    });
  const check = vi
    .spyOn(CodexProvider.prototype, "check")
    .mockImplementation(function (this: CodexProvider) {
      return hold(this, () => ({ readiness: left.readiness }));
    });
  const warm = vi
    .spyOn(CodexRuntime.prototype, "warm")
    .mockImplementation(() => undefined);
  vi.spyOn(CodexRuntime.prototype, "sync").mockImplementation(() => undefined);
  const release = async () => {
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    held.shift()?.();
  };
  // Every step is a microtask, so a macrotask has seen the chain through.
  const settled = () => new Promise((resolve) => setTimeout(resolve));
  const agent = { pubkey: "agent", type: "buzz.codex/codex" };
  let state = { status: "ready", agents: [agent], running: [agent] };
  let notify = () => undefined;
  const restart = () => {
    state = { ...state, running: [] };
    notify();
    state = { ...state, running: [agent] };
    notify();
  };
  let cleanup: () => void = () => undefined;
  apply({
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.codex" },
    host: { spawn: vi.fn(), request: vi.fn() },
    agents: {
      executionBinding: () => undefined,
      inspectExecution: async () => undefined,
      execution: async () => undefined,
      register: () => undefined,
      snapshot: () => state,
      relay: () => undefined,
      subscribe: (listener: () => undefined) => {
        notify = listener;
        return () => undefined;
      },
    },
    effect: (setup: () => () => void) => {
      cleanup = setup();
    },
  } as never);
  expect(update).toHaveBeenLastCalledWith(true);
  await release();
  // Two first starts of Codex race on its state, so the check goes first.
  await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
  await settled();
  expect(warm).not.toHaveBeenCalled();
  await release();
  await vi.waitFor(() => expect(warm).toHaveBeenCalledOnce());

  // An agent that stops meanwhile, a Codex that needs attention, and an
  // install in progress all leave the start to the mention.
  restart();
  state = { ...state, running: [] };
  notify();
  await release();
  await release();
  await settled();
  expect(warm, "stopped").toHaveBeenCalledOnce();
  for (const next of [
    { readiness: "attention" },
    { readiness: "ready", running: "install" as const },
  ]) {
    left = next;
    restart();
    await release();
    await release();
    await settled();
    expect(warm, JSON.stringify(next)).toHaveBeenCalledOnce();
  }
  // Nor does a plugin disposed meanwhile start one.
  left = { readiness: "ready" };
  restart();
  await release();
  cleanup();
  await release();
  await settled();
  expect(update).toHaveBeenCalledTimes(5);
  expect(warm).toHaveBeenCalledOnce();
});

it("runs Codex's maintenance on its own interval, timers or not, only while a local Codex agent runs and Codex is ready, and never once disposed", async () => {
  vi.useFakeTimers();
  try {
    let readiness = "ready";
    vi.spyOn(CodexSetup.prototype, "update").mockResolvedValue();
    vi.spyOn(CodexProvider.prototype, "check").mockImplementation(
      async function (this: CodexProvider) {
        const own = this as unknown as { state: object };
        own.state = { ...own.state, readiness };
      },
    );
    vi.spyOn(CodexRuntime.prototype, "warm").mockImplementation(
      () => undefined,
    );
    vi.spyOn(CodexRuntime.prototype, "sync").mockImplementation(
      () => undefined,
    );
    const maintain = vi
      .spyOn(CodexRuntime.prototype, "maintain")
      .mockImplementation(() => undefined);
    const agent = { pubkey: "agent", type: "buzz.codex/codex" };
    let state = { status: "ready", agents: [agent], running: [agent] };
    let notify = () => undefined;
    let cleanup: () => void = () => undefined;
    apply({
      agentProtection: { registerModels: vi.fn() },
      pluginOwner: { id: "buzz.codex" },
      host: { spawn: vi.fn(), request: vi.fn() },
      agents: {
        executionBinding: () => undefined,
        inspectExecution: async () => undefined,
        execution: async () => undefined,
        register: () => undefined,
        snapshot: () => state,
        relay: () => undefined,
        subscribe: (listener: () => undefined) => {
          notify = listener;
          return () => undefined;
        },
      },
      effect: (setup: () => () => void) => {
        cleanup = setup();
      },
    } as never);
    // Not as Buzz opens: once a quiet interval has passed.
    await vi.advanceTimersByTimeAsync(MAINTENANCE_MS - 1);
    expect(maintain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(maintain).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(MAINTENANCE_MS);
    expect(maintain).toHaveBeenCalledTimes(2);
    // Not while Codex needs attention, nor with no Codex agent running.
    readiness = "attention";
    state = { ...state, running: [] };
    notify();
    state = { ...state, running: [agent] };
    notify();
    await vi.advanceTimersByTimeAsync(MAINTENANCE_MS);
    expect(maintain).toHaveBeenCalledTimes(2);
    state = { ...state, running: [] };
    notify();
    await vi.advanceTimersByTimeAsync(MAINTENANCE_MS);
    expect(maintain).toHaveBeenCalledTimes(2);
    readiness = "ready";
    state = { ...state, running: [agent] };
    notify();
    await vi.advanceTimersByTimeAsync(MAINTENANCE_MS);
    expect(maintain).toHaveBeenCalledTimes(3);
    cleanup();
    await vi.advanceTimersByTimeAsync(2 * MAINTENANCE_MS);
    expect(maintain).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("observes each saved conversation as a session, read-only", () => {
  vi.spyOn(CodexRuntime.prototype, "conversations").mockReturnValue([
    {
      key: JSON.stringify(["room", "r".repeat(64)]),
      channelId: "room",
      root: "r".repeat(64),
      threadId: "t1",
      at: 2000,
    },
    { key: JSON.stringify(["dm", "channel"]), channelId: "dm", threadId: "t2" },
    { key: "shared", channelId: "dm", threadId: "shared", community: true },
  ]);
  expect(applied()?.sessions?.list("a".repeat(64))).toEqual([
    { channelId: "room", root: "r".repeat(64), at: 2000 },
    { channelId: "dm" },
    { channelId: "dm", community: true },
  ]);
});

it("preserves a compatible shared Codex model", () => {
  const type = applied();
  expect(
    type?.importShared?.({
      runtime: "codex",
      provider: "openai",
      model: "gpt-shared",
    }),
  ).toMatchObject({ model: "gpt-shared" });
  expect(
    type?.importShared?.({ runtime: "buzz-agent", model: "gpt-shared" }),
  ).toBeUndefined();
  expect(
    type?.importShared?.({
      runtime: "codex",
      provider: "other",
      model: "gpt-shared",
    }),
  ).toBeUndefined();
  const shared = type?.exportShared?.({ model: "gpt-shared" });
  expect(shared).toEqual({ runtime: "codex", model: "gpt-shared" });
  expect(type?.importShared?.(shared ?? { model: "" })).toMatchObject({
    model: "gpt-shared",
  });
});

it("reports remote usage as unavailable before reading desktop history", async () => {
  const type = applied({
    provider: "test/guest",
  });
  if (!type?.usage) throw new Error("Codex usage is not registered");
  await expect(
    type.usage({ key: "a".repeat(64) } as never, {
      since: 0,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Usage is unavailable for remote Codex agents");
});

it("reports each one-off turn's recorded usage with its watch or timer, and reads the threads an earlier build kept", async () => {
  const storage = localStore(localStorage);
  const key = "a".repeat(64);
  const sessions = standaloneSessions(storage, "codex", key);
  // Kept by an earlier build: Codex still has its rollout to read.
  await sessions.add("kept", "timer/daily");
  const observation = {
    at: Date.now(),
    model: "gpt-a",
    tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  await sessions.record(
    "temporary",
    Date.now() - 5,
    { lastAt: Date.now(), gaps: [], observations: [observation] },
    "watch/deploys",
  );
  const session = {
    id: "kept",
    revision: "r",
    gaps: [],
    startedAt: 1,
    lastAt: 2,
    observations: [],
  };
  const conversation = { ...session, id: "talk", channelId: "chan" };
  vi.mocked(readUsage).mockResolvedValueOnce([session, conversation]);
  const type = applied(undefined, apply, storage);
  if (!type?.usage) throw new Error("Codex usage is not registered");
  const found = await type.usage({ key, pubkey: key, name: "Sol" } as never, {
    since: 0,
    signal: new AbortController().signal,
  });
  // Only the kept thread is looked up in Codex.
  expect(vi.mocked(readUsage).mock.calls[0]?.[4]).toEqual(new Set(["kept"]));
  expect(found.map(({ id, wake }) => [id, wake])).toEqual([
    ["kept", "timer/daily"],
    ["talk", undefined],
    ["temporary", "watch/deploys"],
  ]);
  expect(found[2]).toMatchObject({
    gaps: [],
    observations: [observation],
    revision: expect.any(String),
  });
});

it("gives a bound conversation its launcher session id beside a timer turn, which keeps its routine and counts once", async () => {
  const storage = localStore(localStorage);
  const key = "a".repeat(64);
  const observation = {
    at: Date.now(),
    model: "gpt-a",
    tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  await standaloneSessions(storage, "codex", key).record(
    "temporary",
    Date.now() - 5,
    { lastAt: Date.now(), gaps: [], observations: [observation] },
    "timer/daily",
  );
  const launcher = crypto.randomUUID().toLowerCase();
  vi.spyOn(
    CodexRuntime.prototype as unknown as { localBindings: () => unknown },
    "localBindings",
  ).mockReturnValue({
    talk: {
      threadId: "talk",
      gateway: {
        v: 1,
        client_session_id: launcher,
        identity: {
          agent_pubkey: key,
          community_id: crypto.randomUUID().toLowerCase(),
          human_pubkey: "b".repeat(64),
        },
      },
    },
  });
  const conversation = {
    id: "talk",
    channelId: "chan",
    revision: "r",
    gaps: [],
    startedAt: 1,
    lastAt: 2,
    observations: [],
  };
  vi.mocked(readUsage).mockResolvedValueOnce([conversation]);
  const type = applied(undefined, apply, storage);
  if (!type?.usage) throw new Error("Codex usage is not registered");
  const found = await type.usage({ key, pubkey: key, name: "Sol" } as never, {
    since: 0,
    signal: new AbortController().signal,
  });
  expect(found.map(({ id, wake }) => [id, wake])).toEqual([
    ["talk", undefined],
    ["temporary", "timer/daily"],
  ]);
  expect(found[0]).toMatchObject({ launcherSessionId: launcher });
  expect(found[0]?.revision).not.toBe("r");
  expect(found[1]).not.toHaveProperty("launcherSessionId");
  expect(found[1]).toMatchObject({ observations: [observation] });
});
