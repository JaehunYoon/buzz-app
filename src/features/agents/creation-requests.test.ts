// Plugins asking the owner to create an agent: `requestCreation` opens a
// filled-in Create agent form, and only the owner's review creates the agent.
import { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import { AgentsService } from "./service";
import {
  fakeCommunities,
  fakeNative,
  fakeRelay,
  viewer,
} from "./service-testing";
import { memoryStorage } from "./test-fakes";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function setup() {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
    settled: () => true,
  });
  const fake = fakeRelay();
  const client = fakeCommunities(fake);
  const native = fakeNative();
  const service = new AgentsService(
    ctx,
    client.communities,
    native,
    memoryStorage(),
  );
  const plugin = ctx.extend({
    pluginOwner: Object.freeze({ id: "example", revision: "one" }),
  });
  plugin.agents.register({
    id: "echo",
    title: "Echo",
    adopt: (carry, saved) => ({ reply: carry.instructions ?? saved.reply }),
    carry: ({ reply }) => ({ instructions: reply }),
    defaults: () => ({ config: { reply: "ok" } }),
    run: vi.fn(),
  });
  await vi.waitFor(() => expect(service.snapshot().status).toBe("ready"));
  return {
    service,
    native,
    plugin,
    ctx,
    switchViewer: client.switchViewer,
    signIn: fake.signIn,
  };
}

it("creates a plugin's requested agent only after owner review", async () => {
  const { service, native, plugin } = await setup();
  const { requestId, outcome } = plugin.agents.requestCreation({
    type: "example/echo",
    name: " Helper ",
    instructions: "Keep notes.",
  });
  expect(native.create).not.toHaveBeenCalled();
  expect(service.creationRequests()).toMatchObject([
    {
      id: requestId,
      requester: "plugin:example",
      requesterName: "example plugin",
      owner: viewer,
      community: "https://relay.example.test",
      type: "example/echo",
      name: "Helper",
      instructions: "Keep notes.",
    },
  ]);
  const settled = vi.fn();
  void outcome.then(settled);
  await settle();
  expect(settled).not.toHaveBeenCalled();
  const agent = await service.approveCreation(requestId, {
    type: "example/echo",
    name: "Reviewed",
  });
  expect(native.create).toHaveBeenCalledWith(
    "https://relay.example.test",
    viewer,
    "example/echo",
    "Reviewed",
  );
  await expect(outcome).resolves.toEqual({ status: "created", agent });
  expect(service.creationRequests()).toEqual([]);
});

it("settles a plugin's request as dismissed when the owner closes its review", async () => {
  const { service, native, plugin } = await setup();
  const { requestId, outcome } = plugin.agents.requestCreation({
    type: "example/echo",
    name: "Helper",
  });
  service.dismissCreation(requestId);
  await expect(outcome).resolves.toEqual({ status: "dismissed" });
  expect(service.creationRequests()).toEqual([]);
  expect(native.create).not.toHaveBeenCalled();
});

it("settles a plugin's request as dismissed when another owner signs in", async () => {
  const { service, plugin, switchViewer } = await setup();
  const { outcome } = plugin.agents.requestCreation({
    type: "example/echo",
    name: "Helper",
  });
  switchViewer("e".repeat(64));
  await expect(outcome).resolves.toEqual({ status: "dismissed" });
  expect(service.creationRequests()).toEqual([]);
});

it("reports an approval in flight as created when another owner signs in", async () => {
  const { service, native, plugin, switchViewer } = await setup();
  const create = native.create.getMockImplementation();
  if (!create) throw new Error("The fake creates agents");
  native.create.mockImplementationOnce(async (...input) => {
    switchViewer("e".repeat(64));
    return create(...input);
  });
  const { requestId, outcome } = plugin.agents.requestCreation({
    type: "example/echo",
    name: "Helper",
  });
  const agent = await service.approveCreation(requestId, {
    type: "example/echo",
    name: "Helper",
  });
  await expect(outcome).resolves.toEqual({ status: "created", agent });
  expect(service.creationRequests()).toEqual([]);
});

it("keeps a plugin's request pending after a failed approval", async () => {
  const { service, plugin } = await setup();
  const { requestId, outcome } = plugin.agents.requestCreation({
    type: "example/echo",
    name: "Helper",
  });
  const settled = vi.fn();
  void outcome.then(settled);
  await expect(
    service.approveCreation(requestId, { type: "missing", name: "Helper" }),
  ).rejects.toThrow("not available");
  await settle();
  expect(settled).not.toHaveBeenCalled();
  expect(service.creationRequests()).toHaveLength(1);
});

it("refuses plugin creation requests it cannot review", async () => {
  const { service, plugin, ctx } = await setup();
  ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register({
      id: "plain",
      title: "Plain",
      defaults: () => ({ config: {} }),
      run: vi.fn(),
    });
  expect(() =>
    service.requestCreation({ type: "example/echo", name: "Helper" }),
  ).toThrow("installed plugin");
  expect(() =>
    plugin.agents.requestCreation({ type: "missing", name: "Helper" }),
  ).toThrow("not available");
  expect(() =>
    plugin.agents.requestCreation({ type: "example/echo", name: " " }),
  ).toThrow("Name the agent");
  expect(() =>
    plugin.agents.requestCreation({
      type: "other/plain",
      name: "Helper",
      instructions: "Triage.",
    }),
  ).toThrow("Plain agents have no instructions to set");
  expect(service.creationRequests()).toEqual([]);
  for (let i = 0; i < 4; i++)
    plugin.agents.requestCreation({ type: "example/echo", name: `Kid ${i}` });
  expect(() =>
    plugin.agents.requestCreation({ type: "example/echo", name: "Kid" }),
  ).toThrow("this plugin's requests");
  const pluginNamed = (id: string) =>
    ctx.extend({ pluginOwner: Object.freeze({ id, revision: "one" }) }).agents;
  for (const id of ["two", "three", "four"])
    for (let i = 0; i < 4; i++)
      pluginNamed(id).requestCreation({
        type: "example/echo",
        name: `Kid ${i}`,
      });
  expect(service.creationRequests()).toHaveLength(16);
  expect(() =>
    pluginNamed("five").requestCreation({ type: "example/echo", name: "Kid" }),
  ).toThrow("pending agent requests");
});

it("refuses a plugin approving or dismissing an agent request itself", async () => {
  const { service, native, plugin } = await setup();
  const { requestId, outcome } = plugin.agents.requestCreation({
    type: "example/echo",
    name: "Helper",
  });
  await expect(
    plugin.agents.approveCreation(requestId, {
      type: "example/echo",
      name: "Helper",
    }),
  ).rejects.toThrow("Only the owner reviews");
  expect(() => plugin.agents.dismissCreation(requestId)).toThrow(
    "Only the owner reviews",
  );
  const settled = vi.fn();
  void outcome.then(settled);
  await settle();
  expect(settled).not.toHaveBeenCalled();
  expect(native.create).not.toHaveBeenCalled();
  expect(service.creationRequests()).toHaveLength(1);
});

it("makes a plugin wait a minute after the owner dismisses its request", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { service, plugin } = await setup();
    const ask = () =>
      plugin.agents.requestCreation({ type: "example/echo", name: "Helper" });
    service.dismissCreation(ask().requestId);
    expect(ask).toThrow("ask again later");
    vi.setSystemTime(Date.now() + 60_000);
    expect(ask().requestId).toEqual(expect.any(String));
  } finally {
    vi.useRealTimers();
  }
});

it("dismisses a plugin's pending agent requests when the plugin unloads", async () => {
  const { service, plugin } = await setup();
  let caller!: Context;
  const scope = plugin.plugin((ctx) => {
    caller = ctx;
  });
  await scope.await();
  const { outcome } = caller.agents.requestCreation({
    type: "example/echo",
    name: "Helper",
  });
  await scope.dispose();
  await expect(outcome).resolves.toEqual({ status: "dismissed" });
  expect(service.creationRequests()).toEqual([]);
});

it("dismisses a request whose plugin unloads during an approval that fails", async () => {
  const { service, native, plugin } = await setup();
  let caller!: Context;
  const scope = plugin.plugin((ctx) => {
    caller = ctx;
  });
  await scope.await();
  const { requestId, outcome } = caller.agents.requestCreation({
    type: "example/echo",
    name: "Helper",
  });
  native.create.mockImplementationOnce(async () => {
    await scope.dispose();
    throw new Error("create failed");
  });
  await expect(
    service.approveCreation(requestId, {
      type: "example/echo",
      name: "Helper",
    }),
  ).rejects.toThrow("create failed");
  await expect(outcome).resolves.toEqual({ status: "dismissed" });
  expect(service.creationRequests()).toEqual([]);
});

it("keeps one owner's dismissal from making a plugin wait for another owner", async () => {
  const { service, plugin, switchViewer, signIn } = await setup();
  const ask = () =>
    plugin.agents.requestCreation({ type: "example/echo", name: "Helper" });
  service.dismissCreation(ask().requestId);
  expect(ask).toThrow("ask again later");
  switchViewer("e".repeat(64));
  signIn("e".repeat(64));
  await vi.waitFor(() => expect(ask().requestId).toEqual(expect.any(String)));
});
