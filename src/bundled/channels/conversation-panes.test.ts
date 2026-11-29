import { expect, it, vi } from "vitest";
import type { Navigation } from "../../features/navigation/controller";
import { createConversationPanes, MAIN_PANE } from "./conversation-panes";

const viewer = "a".repeat(64);
const communityOrigin = "wss://relay.example";
const scope = `${communityOrigin}:${viewer}`;
const conversation = (channelId: string, threadRootId?: string) => ({
  version: 1 as const,
  kind: "conversation" as const,
  scope: { viewer, communityOrigin },
  channelId,
  ...(threadRootId && { messageId: threadRootId, threadRootId }),
});

it("opens up to three panes beside the main one and focuses each", () => {
  const panes = createConversationPanes();
  panes.reset(scope, viewer);
  expect(panes.open("a")).toBe(true);
  expect(panes.open("b")).toBe(true);
  expect(panes.open("c")).toBe(true);
  expect(panes.open("d")).toBe(false);
  const { extras, active } = panes.snapshot();
  expect(extras.map((pane) => pane.channelId)).toEqual(["a", "b", "c"]);
  expect(active).toBe(extras[2]?.id);
});

it("returns focus to the main pane when the active pane closes", () => {
  const panes = createConversationPanes();
  panes.reset(scope, viewer);
  panes.open("a");
  const id = panes.snapshot().active;
  panes.close(id);
  expect(panes.snapshot()).toMatchObject({ extras: [], active: MAIN_PANE });
});

it("routes sidebar choices to the active extra pane only", () => {
  const panes = createConversationPanes();
  panes.reset(scope, viewer);
  expect(panes.route(scope, "x")).toBe(false);
  panes.open("a");
  expect(panes.route(scope, "b")).toBe(true);
  expect(panes.snapshot().extras[0]?.channelId).toBe("b");
  // Another community's sidebar never reaches these panes.
  expect(panes.route("other", "c")).toBe(false);
  panes.focus(MAIN_PANE);
  expect(panes.route(scope, "c")).toBe(false);
});

it("keeps Back and Forward per pane", () => {
  const panes = createConversationPanes();
  panes.reset(scope, viewer);
  panes.open("a");
  const first = panes.snapshot().active;
  panes.route(scope, "b");
  panes.open("x");
  panes.route(scope, "y");
  // The second pane's history moves only it.
  panes.back();
  expect(panes.snapshot().extras.map((pane) => pane.channelId)).toEqual([
    "b",
    "x",
  ]);
  panes.focus(first);
  expect(panes.history()).toEqual({ canGoBack: true, canGoForward: false });
  panes.back();
  expect(panes.snapshot().extras[0]?.channelId).toBe("a");
  panes.forward();
  expect(panes.snapshot().extras[0]?.channelId).toBe("b");
  // A new choice drops what Forward held.
  panes.back();
  panes.route(scope, "c");
  expect(panes.history()).toEqual({ canGoBack: true, canGoForward: false });
});

it("starts empty in another community", () => {
  const panes = createConversationPanes();
  panes.reset(scope, viewer);
  panes.open("a");
  panes.reset("other", viewer);
  expect(panes.snapshot()).toMatchObject({ extras: [], active: MAIN_PANE });
});

it("shows each conversation in one pane only", () => {
  const panes = createConversationPanes();
  panes.reset(scope, viewer);
  panes.setMain("m");
  panes.open("a");
  const a = panes.snapshot().active;
  panes.open("b");
  const b = panes.snapshot().active;
  // Opening, choosing or dropping an open conversation focuses its pane.
  expect(panes.open("a")).toBe(true);
  expect(panes.snapshot().active).toBe(a);
  expect(panes.route(scope, "m")).toBe(true);
  expect(panes.snapshot().active).toBe(MAIN_PANE);
  panes.show(b, "a");
  expect(panes.snapshot().active).toBe(a);
  expect(panes.snapshot().extras.map((pane) => pane.channelId)).toEqual([
    "a",
    "b",
  ]);
  // The main pane routing to an extra pane's conversation takes it over.
  panes.setMain("b");
  expect(panes.snapshot().extras.map((pane) => pane.channelId)).toEqual(["a"]);
});

it("keeps a pane's own visits in its history and routes the rest", () => {
  const panes = createConversationPanes();
  panes.reset(scope, viewer);
  panes.setMain("m");
  panes.open("a");
  panes.open("b");
  const [a, b] = panes.snapshot().extras.map((pane) => pane.id);
  const main = { open: vi.fn() } as unknown as Navigation;
  const pane = panes.navigator(a as string, main);
  // Once its first visit has opened, as its presented conversation says.
  const { host } = panes.snapshot().extras[0] ?? {};
  host?.complete(host.navigation.snapshot().attempt, { status: "opened" });
  // Its own conversation's thread is a step in its own history.
  void pane?.open(conversation("a", "c".repeat(64)));
  expect(pane?.snapshot().canGoBack).toBe(true);
  expect(main.open).not.toHaveBeenCalled();
  // A conversation open in another pane opens there, focused.
  void pane?.open(conversation("b"));
  expect(panes.snapshot().active).toBe(b);
  expect(panes.snapshot().extras.map((item) => item.channelId)).toEqual([
    "a",
    "b",
  ]);
  // The main pane's conversation and other pages go to the app.
  void pane?.open(conversation("m"));
  void pane?.open({ version: 1, kind: "home" });
  expect(main.open).toHaveBeenCalledTimes(2);
  expect(panes.snapshot().active).toBe(MAIN_PANE);
});
