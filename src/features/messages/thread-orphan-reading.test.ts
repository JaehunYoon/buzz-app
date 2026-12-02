// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useReading } from "./use-reading";
import { createRelaySession } from "../relay/session";
import type { RelayEvent } from "../relay/events";
import type { ReadStateSigning } from "../relay/read-state-host";
import {
  readJournal,
  type ReadJournal,
  type ReadStateStorage,
} from "../relay/read-state-storage";
import { keypair, message, metadata, roster } from "../relay/testing";
import {
  decodeReadState,
  signReadState,
  // @ts-expect-error Test the production Node codec with disposable identities.
} from "../../../browser-host/read-state.mjs";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const stop of stops.splice(0)) stop();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function createUnreadHarness(channelId: string, dm: boolean) {
  const viewer = keypair();
  const relay = keypair();
  const alice = keypair();
  let journal: ReadJournal | undefined;
  const storage: ReadStateStorage = {
    capture: async () => journal && readJournal(journal, viewer.pubkey),
    async update(change) {
      journal = readJournal(change(journal), viewer.pubkey);
      return journal;
    },
    close() {},
  };
  let incoming: (events: readonly RelayEvent[]) => void = () => {};
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      query: async () => [],
      media: () => undefined,
      readState: {
        decode: async (events: readonly RelayEvent[]) =>
          decodeReadState(events, viewer.secret),
        sign: async (intent: ReadStateSigning) =>
          signReadState(intent, viewer.secret),
        publish: async () => {},
      },
      subscribe(callbacks) {
        incoming = callbacks.receive;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      readStateStorage: storage,
      readPublisherLock: async (_signal, work) => work(),
    },
  );
  stops.push(owner.dispose);
  incoming([
    roster(relay, channelId, [viewer.pubkey, alice.pubkey], 1),
    metadata(relay, channelId, dm ? "DM" : "Room", 1, dm ? [["t", "dm"]] : []),
  ]);
  await owner.session.unread.ensure();

  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const list = document.createElement("div");
  list.tabIndex = 0;
  document.body.append(list);
  list.focus();
  vi.spyOn(list, "getClientRects").mockReturnValue([
    new DOMRect(0, 0, 500, 500),
  ] as unknown as DOMRectList);
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 500, 500),
  );

  function mountRows(
    ids: readonly { id: string; top: number; bottom: number }[],
  ) {
    list.replaceChildren(
      ...ids.map(({ id, top, bottom }) => {
        const row = document.createElement("div");
        row.dataset.messageId = id;
        vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
          new DOMRect(0, top, 400, bottom - top),
        );
        return row;
      }),
    );
  }

  return {
    viewer,
    alice,
    session: owner.session,
    unread: owner.session.unread,
    list,
    incoming,
    mountRows,
    journal: () => journal,
  };
}

it("protects a waiting hidden orphan in a non-DM thread until its parent arrives", async () => {
  const h = await createUnreadHarness("room", false);
  const root = message(h.viewer, "room", "Root", 10);
  const parent = message(h.alice, "room", "Parent", 11, [
    ["e", root.id, "", "reply"],
  ]);
  const visible1 = message(h.alice, "room", "Visible 1", 12, [
    ["e", root.id, "", "reply"],
  ]);
  const orphan = message(h.alice, "room", "Orphan", 13, [
    ["e", root.id, "", "root"],
    ["e", parent.id, "", "reply"],
  ]);
  const visible2 = message(h.alice, "room", "Visible 2", 14, [
    ["e", root.id, "", "reply"],
  ]);
  // The unread owner already received the thread's messages; the view is still seeking parent.
  h.incoming([root, visible1, orphan, visible2]);
  h.mountRows([
    { id: root.id, top: 0, bottom: 50 },
    { id: visible1.id, top: 60, bottom: 110 },
    { id: visible2.id, top: 120, bottom: 170 },
  ]);

  const props = {
    session: h.session,
    channelId: "room",
    rootId: root.id,
    scroller: { current: h.list },
    settled: { current: true },
    latestMessageId: visible2.id,
    protectHiddenOrphans: true,
    settledOrphanIds: [] as readonly string[],
  };
  const view = renderHook(useReading, { initialProps: props });

  await vi.advanceTimersByTimeAsync(1000);
  // Waiting orphan stays protected and thread frontier does not advance.
  expect(h.journal()?.state.frontiers[`thread:${root.id}`]).toBeUndefined();
  expect(h.unread.attention("room", orphan.id).unread).toBe(true);

  // Parent arrives and orphan becomes visible: protection lifts and dwell reads the thread.
  h.incoming([parent]);
  h.mountRows([
    { id: root.id, top: 0, bottom: 50 },
    { id: parent.id, top: 55, bottom: 90 },
    { id: orphan.id, top: 95, bottom: 130 },
    { id: visible1.id, top: 135, bottom: 170 },
    { id: visible2.id, top: 175, bottom: 210 },
  ]);
  view.rerender({ ...props, protectHiddenOrphans: false });
  await Promise.resolve();
  vi.advanceTimersToNextFrame();
  await vi.advanceTimersByTimeAsync(300);

  expect(h.journal()?.state.frontiers[`thread:${root.id}`]).toBe(14);
  expect(h.unread.attention("room", orphan.id).unread).toBe(false);
  expect(h.unread.attention("room", visible2.id).unread).toBe(false);
});

it("never advances a DM channel cutoff over waiting hidden orphans, then respects dmCut once resolved", async () => {
  const h = await createUnreadHarness("dm", true);
  const root = message(h.viewer, "dm", "Root", 10);
  const parent = message(h.alice, "dm", "Parent", 11, [
    ["e", root.id, "", "reply"],
  ]);
  const visible1 = message(h.alice, "dm", "Visible 1", 12, [
    ["e", root.id, "", "reply"],
  ]);
  const orphan = message(h.alice, "dm", "Orphan", 13, [
    ["e", root.id, "", "root"],
    ["e", parent.id, "", "reply"],
  ]);
  const visible2 = message(h.alice, "dm", "Visible 2", 14, [
    ["e", root.id, "", "reply"],
  ]);
  const outsideUnread = message(h.alice, "dm", "Outside thread", 20);
  h.incoming([root, visible1, orphan, visible2, outsideUnread]);
  h.mountRows([
    { id: root.id, top: 0, bottom: 50 },
    { id: visible1.id, top: 60, bottom: 110 },
    { id: visible2.id, top: 120, bottom: 170 },
  ]);

  const props = {
    session: h.session,
    channelId: "dm",
    rootId: root.id,
    scroller: { current: h.list },
    settled: { current: true },
    latestMessageId: visible2.id,
    protectHiddenOrphans: true,
    settledOrphanIds: [] as readonly string[],
  };
  const view = renderHook(useReading, { initialProps: props });

  await vi.advanceTimersByTimeAsync(1000);
  // DM channel frontier MUST NOT advance while hidden orphans are waiting.
  expect(h.journal()?.state.frontiers.dm).toBeUndefined();
  expect(h.unread.attention("dm", orphan.id).unread).toBe(true);
  expect(h.unread.attention("dm", outsideUnread.id).unread).toBe(true);

  // Parent arrives and protection lifts: DM reads through the thread, stopping before outsideUnread.
  h.incoming([parent]);
  h.mountRows([
    { id: root.id, top: 0, bottom: 50 },
    { id: parent.id, top: 55, bottom: 90 },
    { id: orphan.id, top: 95, bottom: 130 },
    { id: visible1.id, top: 135, bottom: 170 },
    { id: visible2.id, top: 175, bottom: 210 },
  ]);
  view.rerender({ ...props, protectHiddenOrphans: false });
  await Promise.resolve();
  vi.advanceTimersToNextFrame();
  await vi.advanceTimersByTimeAsync(300);

  expect(h.journal()?.state.frontiers.dm).toBe(outsideUnread.created_at - 1);
  expect(h.unread.attention("dm", orphan.id).unread).toBe(false);
  expect(h.unread.attention("dm", outsideUnread.id).unread).toBe(true);
});

it("sweeps settled hidden orphans newer than the latest visible reply without sweeping unseen connected replies", async () => {
  const h = await createUnreadHarness("room", false);
  const root = message(h.viewer, "room", "Root", 10);
  const earlier = message(h.alice, "room", "Earlier", 12, [
    ["e", root.id, "", "reply"],
  ]);
  const visibleLatest = message(h.alice, "room", "Latest visible", 15, [
    ["e", root.id, "", "reply"],
  ]);
  const missingParentId = "a".repeat(64);
  const settledOrphan = message(h.alice, "room", "Settled orphan", 20, [
    ["e", root.id, "", "root"],
    ["e", missingParentId, "", "reply"],
  ]);
  // Unseen connected reply between visibleLatest and settledOrphan: must stay unread.
  const unseenReply = message(h.alice, "room", "Unseen live reply", 18, [
    ["e", root.id, "", "reply"],
  ]);
  h.incoming([root, earlier, visibleLatest, unseenReply, settledOrphan]);
  // Only visibleLatest is in viewport (earlier is scrolled above).
  h.mountRows([
    { id: earlier.id, top: -200, bottom: -150 },
    { id: visibleLatest.id, top: 100, bottom: 150 },
  ]);

  const props = {
    session: h.session,
    channelId: "room",
    rootId: root.id,
    scroller: { current: h.list },
    settled: { current: true },
    latestMessageId: visibleLatest.id,
    protectHiddenOrphans: false,
    settledOrphanIds: [settledOrphan.id],
  };
  const view = renderHook(useReading, { initialProps: props });
  await vi.advanceTimersByTimeAsync(300);

  // unseenReply (18) still blocked thread catch-up, keeping unseenReply and earlier unread,
  // while visibleLatest and settledOrphan were marked read individually.
  expect(h.journal()?.state.frontiers[`thread:${root.id}`]).toBeUndefined();
  expect(h.unread.attention("room", visibleLatest.id).unread).toBe(false);
  expect(h.unread.attention("room", settledOrphan.id).unread).toBe(false);
  expect(h.unread.attention("room", unseenReply.id).unread).toBe(true);

  // Once unseenReply is the visible bottom and dwelled on, catch-up advances through 18
  // despite settledOrphan (20), clearing the entire thread's unread count to 0.
  h.mountRows([
    { id: earlier.id, top: -200, bottom: -150 },
    { id: visibleLatest.id, top: 100, bottom: 150 },
    { id: unseenReply.id, top: 160, bottom: 210 },
  ]);
  view.rerender({ ...props, latestMessageId: unseenReply.id });
  h.list.dispatchEvent(new Event("reading-positioned"));
  await Promise.resolve();
  vi.advanceTimersToNextFrame();
  await vi.advanceTimersByTimeAsync(300);

  expect(h.journal()?.state.frontiers[`thread:${root.id}`]).toBe(18);
  expect(
    h.unread.snapshot({ kind: "thread", channelId: "room", rootId: root.id })
      .observedCount,
  ).toBe(0);
});

it("sweeps settled hidden orphans when a thread has no visible replies left and only its root is shown", async () => {
  const h = await createUnreadHarness("room", false);
  const root = message(h.viewer, "room", "Root", 10);
  const settledOrphan = message(
    h.alice,
    "room",
    "Orphan under deleted parent",
    20,
    [
      ["e", root.id, "", "root"],
      ["e", "b".repeat(64), "", "reply"],
    ],
  );
  h.incoming([root, settledOrphan]);
  h.mountRows([{ id: root.id, top: 0, bottom: 80 }]);

  expect(
    h.unread.snapshot({ kind: "thread", channelId: "room", rootId: root.id })
      .observedCount,
  ).toBe(1);

  renderHook(useReading, {
    initialProps: {
      session: h.session,
      channelId: "room",
      rootId: root.id,
      scroller: { current: h.list },
      settled: { current: true },
      latestMessageId: undefined,
      protectHiddenOrphans: false,
      settledOrphanIds: [settledOrphan.id],
    },
  });

  await vi.advanceTimersByTimeAsync(300);
  expect(h.unread.attention("room", settledOrphan.id).unread).toBe(false);
  expect(
    h.unread.snapshot({ kind: "thread", channelId: "room", rootId: root.id })
      .observedCount,
  ).toBe(0);
});

it("preserves DM read cutoffs when sweeping settled hidden orphans beside an earlier unread message outside the thread", async () => {
  const h = await createUnreadHarness("dm", true);
  const root = message(h.viewer, "dm", "Root", 10);
  const outsideUnread = message(h.alice, "dm", "Outside message", 15);
  const settledOrphan = message(h.alice, "dm", "Settled orphan", 20, [
    ["e", root.id, "", "root"],
    ["e", "c".repeat(64), "", "reply"],
  ]);
  h.incoming([root, outsideUnread, settledOrphan]);
  h.mountRows([{ id: root.id, top: 0, bottom: 80 }]);

  renderHook(useReading, {
    initialProps: {
      session: h.session,
      channelId: "dm",
      rootId: root.id,
      scroller: { current: h.list },
      settled: { current: true },
      latestMessageId: undefined,
      protectHiddenOrphans: false,
      settledOrphanIds: [settledOrphan.id],
    },
  });

  await vi.advanceTimersByTimeAsync(300);
  // DM read cutoff stops one second before outsideUnread (15), never skipping it.
  expect(h.journal()?.state.frontiers.dm).toBe(outsideUnread.created_at - 1);
  expect(h.unread.attention("dm", outsideUnread.id).unread).toBe(true);
});
