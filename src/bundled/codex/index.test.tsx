import type { AgentExecutionBinding } from "../../features/agents/execution";
// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentType, SessionUsage } from "../../features/agents/service";
import type { HostProcessOptions } from "../../features/host/service";
import { lastDays, merge, stats } from "../usage/stats";
import { loadPrices } from "../usage/pricing";
import { UsagePage } from "../usage/UsagePage";
import type { Wire } from "./rpc";
import { CodexLogoIcon } from "../../shared/design-system/icons";
import { CodexRuntime } from "./runtime";
import { CodexSetup } from "./setup";
import { CodexProvider } from "./tabs";
import { readUsage } from "./usage";
import { apply, inject, MAINTENANCE_MS } from "./index";
import {
  expireStandaloneSessions,
  STANDALONE_PREFIX,
  standaloneEnds,
  standaloneSessions,
} from "../../features/agents/standalone-sessions";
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
  cleanup();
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

it("never looks up in Codex a one-off turn recorded in a form it cannot read, a newer build's, and still counts its neighbor", async () => {
  const storage = localStore(localStorage);
  const key = "a".repeat(64);
  const at = Date.now() - 5;
  await storage.set(
    `${STANDALONE_PREFIX}codex:${key}:${Math.floor(at / 86_400_000)}`,
    JSON.stringify({
      version: 1,
      sessions: [["newer", at, "timer/daily", { v: 2, turns: [] }]],
    }),
  );
  const observation = {
    at: at + 1,
    model: "gpt-a",
    tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  await standaloneSessions(storage, "codex", key).record(
    "temporary",
    at,
    { lastAt: at + 1, gaps: [], observations: [observation] },
    "watch/deploys",
  );
  vi.mocked(readUsage).mockResolvedValueOnce([]);
  // Opened as after a restart, over the same storage.
  const type = applied(undefined, apply, localStore(localStorage));
  if (!type?.usage) throw new Error("Codex usage is not registered");
  const found = await type.usage({ key, pubkey: key, name: "Sol" } as never, {
    since: 0,
    signal: new AbortController().signal,
  });
  expect(vi.mocked(readUsage).mock.calls[0]?.[4]).toEqual(new Set());
  expect(found.map(({ id, wake }) => [id, wake])).toEqual([
    ["temporary", "watch/deploys"],
  ]);
});

it("counts a timer turn an earlier build recorded, in its form, beside a watch turn recorded since, after the upgrade", async () => {
  await loadPrices();
  const storage = localStore(localStorage);
  const key = "a".repeat(64);
  const day = 86_400_000;
  const yesterday = Date.now() - day;
  // As 0908e5f21d's `record` saved it: absolute times, models by name, a
  // count not reported null.
  await storage.set(
    `${STANDALONE_PREFIX}codex:${key}:${Math.floor(yesterday / day)}`,
    JSON.stringify({
      version: 1,
      sessions: [
        [
          "earlier",
          yesterday,
          "timer/daily",
          {
            v: 1,
            last: yesterday + 2,
            obs: [
              [yesterday + 1, "gpt-5.4", 140_000, 0, 0, 0],
              [yesterday + 2, "gpt-5.4", 140_000, 0, 0, 0],
            ],
          },
        ],
      ],
    }),
  );
  const now = Date.now();
  const tokens = { input: 140_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  await standaloneSessions(storage, "codex", key).record(
    "later",
    now - 3,
    {
      lastAt: now - 1,
      gaps: [],
      observations: [
        { at: now - 2, model: "gpt-5.4", tokens },
        { at: now - 1, model: "gpt-5.4", tokens },
      ],
    },
    "watch/deploys",
  );
  vi.mocked(readUsage).mockResolvedValueOnce([]);
  const type = applied(undefined, apply, localStore(localStorage));
  if (!type?.usage) throw new Error("Codex usage is not registered");
  const agent = { key, pubkey: key, name: "Sol" };
  const found = await type.usage(agent as never, {
    since: 0,
    signal: new AbortController().signal,
  });
  expect(found.map(({ id, wake, expiresAt }) => [id, wake, expiresAt])).toEqual(
    [
      ["earlier", "timer/daily", standaloneEnds(yesterday)],
      ["later", "watch/deploys", standaloneEnds(now - 3)],
    ],
  );
  expect(found[0]).toMatchObject({
    startedAt: yesterday,
    lastAt: yesterday + 2,
    observations: [
      { at: yesterday + 1, model: "gpt-5.4", tokens },
      { at: yesterday + 2, model: "gpt-5.4", tokens },
    ],
  });
  const week = stats(
    [{ agent: agent as never, harness: "codex", sessions: found }],
    lastDays(now, 7),
  );
  expect(week.agents.map(({ sessions }) => sessions)).toEqual([2]);
  expect(week.tokens).toEqual({ value: 560_000, partial: false });
  expect(week.cost.partial).toBe(false);
  expect(week.cost.value).toBeCloseTo(1.4, 10);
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

it("across restarts, reuses a settled conversation's cache, counts each timer once with its wake, and drops one-off turns once their record ends, on the page too", async () => {
  const DAY = 86_400_000;
  const day0 = Date.UTC(2026, 9, 16, 9);
  vi.useFakeTimers({ toFake: ["Date"], now: day0 + 3_600_000 });
  const key = "a".repeat(64);
  const line = (type: string, payload: Record<string, unknown>) =>
    JSON.stringify({ timestamp: new Date(day0).toISOString(), type, payload });
  const said = (role: string, text: string) =>
    line("response_item", {
      type: "message",
      role,
      content: [{ type: "input_text", text }],
    });
  const rollout = (asked: string) =>
    [
      said(
        "developer",
        `You are Sol (pubkey ${key}), a coding agent in Buzz.\nTeam:\n- Relay (pubkey ${"b".repeat(64)})`,
      ),
      line("turn_context", { model: "gpt-a" }),
      said("user", asked),
      line("token_usage_record", {
        response_id: `resp-${asked.length}`,
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 },
      }),
    ].join("\n");
  const files: Record<string, string> = {
    "talk.jsonl": rollout(
      `<context>\n{"channel_id":"chan","session_scope":"thread","session_thread":"${"c".repeat(64)}"}\n</context>\n<buzz-event>\n{"id":"e"}\n</buzz-event>`,
    ),
    // An earlier build's timer thread: it names no conversation.
    "legacy.jsonl": rollout("<watch-task>\nTimer: hourly\n</watch-task>"),
  };
  const threads = ["talk", "legacy"].map((id) => ({
    id,
    name: `Buzz ${id} · Sol`,
    path: `${id}.jsonl`,
    updatedAt: (day0 + 1000) / 1000,
  }));
  /** Codex's app-server, as far as Usage asks it: both threads stay. */
  const spawn = async (_id: string, options: HostProcessOptions = {}) => {
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      exit = resolve;
    });
    return {
      write: async (text: string) => {
        const wire: Wire = JSON.parse(text);
        if (wire.id == null) return;
        const params = wire.params as Record<string, unknown>;
        const thread = threads.find(({ id }) => id === params.threadId);
        const reply =
          wire.method === "thread/list"
            ? {
                result: {
                  data: params.parentThreadId
                    ? []
                    : threads.filter(({ name }) =>
                        name.includes(String(params.searchTerm)),
                      ),
                  nextCursor: null,
                },
              }
            : wire.method === "thread/read"
              ? thread
                ? { result: { thread } }
                : { error: { code: -32600, message: "thread not loaded" } }
              : { result: {} };
        options.onStdout?.(`${JSON.stringify({ id: wire.id, ...reply })}\n`);
      },
      end: async () => exit(0),
      kill: async () => exit(1),
      exited,
    };
  };
  const reads: string[] = [];
  const { readUsage: real } =
    await vi.importActual<typeof import("./usage")>("./usage");
  vi.mocked(readUsage).mockImplementation(real);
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
  const storage = localStore(localStorage);
  /** A fresh Buzz process: a new plugin and app-server, the same storage and
   * persistent usage cache. */
  const open = async (since: number) => {
    const type = applied(undefined, apply, storage, {
      spawn,
      readFile: async (path: string) => {
        reads.push(path);
        return new TextEncoder().encode(files[path]);
      },
    });
    if (!type?.usage) throw new Error("Codex usage is not registered");
    return type.usage({ key, pubkey: key, name: "Sol" } as never, {
      since,
      signal: new AbortController().signal,
    });
  };
  const ids = (sessions: readonly SessionUsage[]) =>
    sessions.map(({ id, wake }) => [id, wake]).sort();

  // As main's build read it: the timer thread is no one's, and that miss is
  // cached with the conversation.
  expect(ids(await open(day0 - DAY))).toEqual([["talk", undefined]]);
  expect(reads.sort()).toEqual(["legacy.jsonl", "talk.jsonl"]);
  // Saved under main's own stamp, so main's cached reads stay valid.
  expect(persisted.get(`${key}/talk`)?.stamp).toBe(
    JSON.stringify([["talk", "talk.jsonl", (day0 + 1000) / 1000]]),
  );
  const sessions = standaloneSessions(storage, "codex", key);
  await sessions.add("legacy", "timer/hourly");
  await sessions.record(
    "ephemeral",
    day0,
    {
      lastAt: day0 + 1000,
      gaps: [],
      observations: [
        { at: day0 + 1000, model: "gpt-a", tokens: { input: 7, output: 1 } },
      ],
    },
    "watch/deploys",
  );

  vi.setSystemTime(day0 + DAY);
  reads.length = 0;
  const warm = await open(day0 - DAY);
  // The conversation comes from the cache; the cached miss is read again now
  // the record has the timer thread.
  expect(reads).toEqual(["legacy.jsonl"]);
  expect(ids(warm)).toEqual([
    ["ephemeral", "watch/deploys"],
    ["legacy", "timer/hourly"],
    ["talk", undefined],
  ]);
  const byId = new Map(warm.map((session) => [session.id, session]));
  expect(byId.get("talk")).toMatchObject({ launcherSessionId: launcher });
  expect(byId.get("talk")).not.toHaveProperty("expiresAt");
  expect(byId.get("legacy")?.observations).toHaveLength(1);
  expect(byId.get("ephemeral")?.observations).toHaveLength(1);
  // No one-off turn's count enters the year-long cache: the recorded turn's
  // is not there, and the timer thread's still holds main's miss.
  expect([...persisted.keys()].sort()).toEqual([
    `${key}/legacy`,
    `${key}/talk`,
  ]);
  expect(persisted.get(`${key}/legacy`)?.value).toBeUndefined();

  // Past the record's 32 days, even a 90-day read has only the
  // conversation, and the page that kept the earlier read agrees.
  vi.setSystemTime(day0 + 34 * DAY);
  await expireStandaloneSessions(storage);
  const fresh = await open(day0 + 34 * DAY - 90 * DAY);
  expect(ids(fresh)).toEqual([["talk", undefined]]);
  expect(ids(merge(warm, fresh))).toEqual([["talk", undefined]]);
});

/** $1 of tokens at `at`. */
const spent = (id: string, at: number, more = {}): SessionUsage => ({
  id,
  revision: id,
  gaps: [],
  startedAt: at,
  lastAt: at,
  observations: [
    {
      at,
      model: "claude-opus-5-5",
      tokens: { input: 250_000, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ],
  ...more,
});
/** A daily timer's $1 turns at each of `runs`, those its record still
 * holds, as Codex reports them. */
const timer = (runs: readonly number[]) =>
  runs
    .filter((at) => standaloneEnds(at) >= Date.now())
    .map((at, index) =>
      spent(`timer-${index}`, at, {
        wake: "timer/daily",
        expiresAt: standaloneEnds(at),
      }),
    );
/** Usage, showing what the registered Codex type reads as `sessions`. */
async function usagePage(sessions: readonly SessionUsage[]) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const registered = applied();
  if (!registered?.usage) throw new Error("Codex usage is not registered");
  const sol = {
    key: "s".repeat(64),
    pubkey: "s".repeat(64),
    name: "Sol",
    type: "buzz.codex/codex",
    owner: "f".repeat(64),
    relay: "wss://relay.example.com",
    place: "here",
  };
  const snapshot = { status: "ready", agents: [sol], running: [sol] };
  // The registered type as is, reading these sessions.
  const types = [
    {
      ...registered,
      key: "buzz.codex/codex",
      usage: async (_: unknown, { since }: { since: number }) =>
        sessions.filter((session) => session.lastAt >= since),
    },
  ];
  const agents = {
    snapshot: () => snapshot,
    types: () => types,
    subscribe: () => () => {},
    conversationReads: () => ({ ownerReadable: () => true }),
  };
  render(<UsagePage agents={agents as never} open={vi.fn()} />);
  await screen.findByRole("region", { name: "Estimated cost" });
  const user = userEvent.setup();
  return {
    hero: () => screen.getByRole("region", { name: "Estimated cost" }),
    period: async (name: string) => {
      await user.click(screen.getByRole("combobox", { name: "Period" }));
      await user.click(await screen.findByRole("option", { name }));
    },
  };
}

it("never compares a Codex total with a period whose timer and watch spend has expired", async () => {
  const DAY = 86_400_000;
  const noon = new Date().setHours(12, 0, 0, 0);
  // A daily timer at $1 a day, the record holding its last 32 turns,
  // and a conversation from 60 days ago, whose transcript stays.
  const page = await usagePage([
    ...timer(Array.from({ length: 32 }, (_, day) => noon - day * DAY)),
    spent("talk", noon - 60 * DAY, { channelId: "chan" }),
  ]);
  expect(within(page.hero()).getByText("$30.00")).toBeTruthy();
  expect(page.hero().textContent).not.toContain("previous 30 days");
  await page.period("Last 7 days");
  expect(within(page.hero()).getByText("$7.00")).toBeTruthy();
  expect(page.hero().textContent).toContain(
    "No change from the previous 7 days",
  );
  await page.period("Last 3 months");
  await waitFor(() =>
    expect(within(page.hero()).getByText("$33.00")).toBeTruthy(),
  );
});

it("never compares a Codex total with a day the record kept only in part, across a clock change", async () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  try {
    // After November's clock change, the record's 32 × 24 hours reach back
    // to 12:45 a.m. on Oct 1: that day's 12:15 a.m. run is gone.
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date(2026, 10, 1, 23, 45).getTime(),
    });
    const page = await usagePage(
      timer(
        Array.from({ length: 40 }, (_, day) =>
          new Date(2026, 10, 1 - day, 0, 15).getTime(),
        ),
      ),
    );
    await page.period("Custom");
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "2026-10-17" },
    });
    await waitFor(() =>
      expect(within(page.hero()).getByText("$16.00")).toBeTruthy(),
    );
    expect(page.hero().textContent).not.toContain("previous 16 days");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
