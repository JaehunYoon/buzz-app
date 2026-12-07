import { Context } from "@deepseek-ai/cordis";
import { afterEach, assert, expect, it, vi } from "vitest";
import { messageLinksFor } from "./message-links";
import { PagesService, type MessagePageLink } from "./service";

const scope = { viewer: "a".repeat(64), communityOrigin: "wss://example.org" };
const rootId = "b".repeat(64);
const hit = { channelId: "discussion", messageId: rootId };
const roots: Context[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await root.fiber.dispose();
});

async function setup() {
  const root = new Context();
  roots.push(root);
  let active = true;
  const isActive = vi.fn(() => active);
  root.provide("pluginStatus", {
    isActive,
    subscribe: () => () => {},
  });
  const pages = new PagesService(root);
  const validate = vi.fn((params: unknown) => typeof params === "string");
  let ctx!: Context;
  const fiber = root
    .extend({ pluginOwner: { id: "example", revision: "one" } })
    .plugin((plugin) => {
      ctx = plugin;
      ctx.pages.register({
        id: "board",
        title: "Board",
        component: () => null,
        route: { version: 1, validate },
      });
    });
  await fiber.await();
  const register = (change: Partial<MessagePageLink> = {}) => {
    assert(ctx.pages.registerMessageLink);
    return ctx.pages.registerMessageLink({
      id: "binding",
      scope,
      channelId: hit.channelId,
      label: "Project",
      target: {
        version: 1,
        kind: "page",
        pluginId: "example",
        pageId: "board",
        scope,
        route: { version: 1, params: "project" },
      },
      ...change,
    });
  };
  const reader = messageLinksFor(pages);
  assert(reader);
  return {
    root,
    ctx,
    pages,
    reader,
    validate,
    isActive,
    register,
    fiber,
    deactivate: () => {
      active = false;
    },
  };
}

it("matches only provider-published scope/conversation bindings without calling the provider", async () => {
  const { reader, register, validate, deactivate } = await setup();
  register({ id: "conversation" });
  register({ id: "thread", threadRootId: rootId, label: "Thread project" });
  validate.mockClear();
  const [link] = reader.match(scope, hit);
  assert(link);
  expect(link.label).toBe("Thread project");
  expect(
    reader.match(scope, {
      ...hit,
      messageId: "c".repeat(64),
      threadRootId: rootId,
    }),
  ).toEqual([link]);
  expect(
    reader.match(scope, { ...hit, messageId: "c".repeat(64) })[0]?.label,
  ).toBe("Project");
  expect(reader.match(scope, { ...hit, channelId: "private-chat" })).toEqual(
    [],
  );
  expect(reader.match({ ...scope, viewer: "d".repeat(64) }, hit)).toEqual([]);
  expect(
    reader.match({ ...scope, communityOrigin: "wss://other.example.org" }, hit),
  ).toEqual([]);
  expect(validate).not.toHaveBeenCalled();
  expect(reader.activate(link, scope, hit)?.kind).toBe("page");
  expect(validate).toHaveBeenCalledTimes(1);
  validate.mockReturnValue(false);
  expect(reader.activate(link, scope, hit)).toBeUndefined();
  deactivate();
  expect(reader.match(scope, hit)).toEqual([]);
});

it("keeps root and reply lookups bounded with many sibling threads and duplicate destinations", async () => {
  const { reader, register, isActive } = await setup();
  register({ id: "conversation" });
  for (let i = 0; i < 10_000; i++)
    register({
      id: `sibling-${i}`,
      threadRootId: i.toString(16).padStart(64, "0"),
    });
  const staleDispose = register({
    id: "selected",
    threadRootId: rootId,
    label: "Thread project",
  });
  const duplicates = [];
  for (let i = 0; i < 10_000; i++) {
    duplicates.push(register({ id: `conversation-copy-${i}` }));
    duplicates.push(
      register({
        id: `thread-copy-${i}`,
        threadRootId: rootId,
        label: "Thread project",
      }),
    );
  }
  for (const message of [
    hit,
    { ...hit, messageId: "c".repeat(64), threadRootId: rootId },
  ]) {
    isActive.mockClear();
    expect(reader.match(scope, message).map((link) => link.label)).toEqual([
      "Thread project",
    ]);
    // One host page-status check for the exact destination, not its duplicates
    // or the less-specific conversation and unrelated sibling threads.
    expect(isActive).toHaveBeenCalledTimes(1);
  }
  for (const dispose of duplicates) dispose();
  const movedRoot = "d".repeat(64);
  const dispose = register({
    id: "selected",
    threadRootId: movedRoot,
    label: "Moved project",
  });
  staleDispose();
  isActive.mockClear();
  expect(reader.match(scope, hit).map((link) => link.label)).toEqual([
    "Project",
  ]);
  expect(isActive).toHaveBeenCalledTimes(1);
  const movedHit = { ...hit, messageId: movedRoot };
  expect(reader.match(scope, movedHit).map((link) => link.label)).toEqual([
    "Moved project",
  ]);
  dispose();
  isActive.mockClear();
  expect(reader.match(scope, movedHit).map((link) => link.label)).toEqual([
    "Project",
  ]);
  expect(isActive).toHaveBeenCalledTimes(1);
});

it("deduplicates equivalent structured destinations while preserving array order and real conflicts", async () => {
  const { reader, register, validate } = await setup();
  validate.mockReturnValue(true);
  const target = (params: import("../navigation/targets").JsonValue) => ({
    version: 1 as const,
    kind: "page" as const,
    pluginId: "example",
    pageId: "board",
    scope,
    route: { version: 1, params },
  });
  register({
    id: "first",
    target: target({ project: "one", view: { order: [1, 2], mode: "board" } }),
  });
  register({
    id: "equivalent",
    target: target({ view: { mode: "board", order: [1, 2] }, project: "one" }),
  });
  const links = reader.match(scope, hit);
  expect(links).toHaveLength(1);
  const [link] = links;
  assert(link);
  expect(reader.activate(link, scope, hit)).toEqual({
    ...target({ project: "one", view: { mode: "board", order: [1, 2] } }),
    scope: { ...scope, communityOrigin: "https://example.org" },
  });
  const revoke = register({
    id: "different",
    target: target({ project: "one", view: { mode: "board", order: [2, 1] } }),
  });
  expect(reader.match(scope, hit)).toEqual([]);
  revoke();
  expect(reader.match(scope, hit)).toEqual(links);
});

it("keeps the host controller off scoped service views and isolates providers with the same binding id", async () => {
  const { root, ctx, pages, reader, register } = await setup();
  expect(Reflect.get(ctx.pages, "messageLinkRegistration")).toBeUndefined();
  expect(Reflect.get(ctx.pages, "match")).toBeUndefined();
  expect(Reflect.get(ctx.pages, "activate")).toBeUndefined();
  register();
  const fiber = root
    .extend({ pluginOwner: { id: "other", revision: "one" } })
    .plugin((other) => {
      other.pages.register({
        id: "board",
        title: "Other board",
        component: () => null,
      });
      const binding = {
        id: "binding",
        scope,
        channelId: hit.channelId,
        label: "Other project",
        target: {
          version: 1 as const,
          kind: "page" as const,
          pluginId: "other",
          pageId: "board",
          scope,
        },
      };
      expect(() =>
        other.pages.registerMessageLink?.({
          ...binding,
          target: { ...binding.target, pluginId: "example" },
        }),
      ).toThrow();
      other.pages.registerMessageLink?.(binding);
      expect(
        Reflect.get(other.pages, "messageLinkRegistration"),
      ).toBeUndefined();
    });
  await fiber.await();
  expect(reader.match(scope, hit).map((link) => link.key)).toEqual([
    "example/binding",
    "other/binding",
  ]);
  await fiber.dispose();
  expect(reader.match(scope, hit).map((link) => link.key)).toEqual([
    "example/binding",
  ]);
  expect(() =>
    pages.registerMessageLink({
      id: "host",
      scope,
      channelId: hit.channelId,
      label: "Host",
      target: {
        version: 1,
        kind: "page",
        pluginId: "example",
        pageId: "board",
        scope,
      },
    }),
  ).toThrow();
});

it("rejects foreign, cross-scope, malformed and invalid-route targets at registration", async () => {
  const { register, validate } = await setup();
  const target = {
    version: 1 as const,
    kind: "page" as const,
    pluginId: "example",
    pageId: "board",
    scope,
  };
  for (const change of [
    { target: { ...target, pluginId: "another" } },
    { target: { ...target, pageId: "missing" } },
    { target: { ...target, scope: { ...scope, viewer: "d".repeat(64) } } },
    { target: { ...target, route: { version: 2, params: "project" } } },
    { target: { ...target, route: { version: 1, params: false } } },
    { label: "two\nlines" },
    { threadRootId: "not-a-root" },
  ])
    expect(() => register(change)).toThrow();
  validate.mockReturnValue(false);
  expect(() => register()).toThrow();
});

it("suppresses conflicts and makes replaced, revoked and unloaded links inert", async () => {
  const { reader, register, fiber } = await setup();
  const staleDispose = register();
  const [old] = reader.match(scope, hit);
  assert(old);
  const dispose = register({ label: "Replacement" });
  staleDispose();
  expect(reader.activate(old, scope, hit)).toBeUndefined();
  const [current] = reader.match(scope, hit);
  assert(current);
  expect(current.label).toBe("Replacement");
  const conflict = register({
    id: "conflict",
    target: {
      version: 1,
      kind: "page",
      pluginId: "example",
      pageId: "board",
      scope,
      route: { version: 1, params: "other-project" },
    },
  });
  expect(reader.match(scope, hit)).toEqual([]);
  expect(reader.activate(current, scope, hit)).toBeUndefined();
  conflict();
  expect(reader.match(scope, hit)).toEqual([current]);
  dispose();
  expect(reader.activate(current, scope, hit)).toBeUndefined();
  register();
  const [unloaded] = reader.match(scope, hit);
  assert(unloaded);
  await fiber.dispose();
  expect(reader.match(scope, hit)).toEqual([]);
  expect(reader.activate(unloaded, scope, hit)).toBeUndefined();
});
