import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { ChannelMessage } from "../../relay/contracts";
import { replyTree } from "../reply-tree";
import {
  PrefixSumTree,
  VirtualListLayout,
  computeMountedIndices,
  type LayoutItem,
} from "./geometry";
import { ThreadHeightCache } from "./height-cache";
import {
  computeOwnerSig,
  estimateThreadItemHeight,
  volatileThreadItem,
  type ThreadItemShape,
} from "./height-estimator";
import { projectThreadReplyItems } from "./reply-items";

const makeItem = (
  id: string,
  estimate = 30.5,
  sig = 0,
  volatile = false,
): LayoutItem => ({ id, estimate, sig, volatile });

const baseRow: ChannelMessage = {
  id: "row",
  authorId: "author-1",
  channelId: "chan-1",
  createdAt: 1_700_000_000,
  content: "hello world",
  attachments: [],
  reactions: [],
  mentions: [],
  participants: [],
  replyCount: 0,
};

const baseShape = (
  overrides: Partial<ThreadItemShape> = {},
): ThreadItemShape => ({
  row: baseRow,
  continuation: false,
  stackNext: false,
  day: false,
  unread: false,
  summary: false,
  depth: 0,
  history: undefined,
  openHistory: false,
  children: [],
  ...overrides,
});

describe("Layer 1 — PrefixSumTree & VirtualListLayout", () => {
  it("matches a linear prefix and range oracle through mixed prepends, mid-list insertions, deletions, reorders, and subpixel measurements", () => {
    let seed = 90219;
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };

    const layout = new VirtualListLayout();
    const rows = Array.from({ length: 50 }, (_, i) => makeItem(String(i)));
    const removed: string[] = [];
    const measured = new Map<string, number>();
    let serial = rows.length;

    for (let step = 0; step < 550; step++) {
      const index = next(rows.length);
      switch (step % 7) {
        case 0:
          rows.unshift(makeItem(String(serial++)));
          break;
        case 1:
          rows.splice(index, 0, makeItem(String(serial++)));
          break;
        case 2: {
          const [gone] = rows.splice(index, 1);
          assert.ok(gone);
          removed.push(gone.id);
          measured.delete(gone.id);
          break;
        }
        case 3: {
          const key = removed.pop();
          assert.ok(key);
          rows.splice(index, 0, makeItem(key));
          break;
        }
        case 4:
          rows.splice(next(rows.length), 0, ...rows.splice(index, 1));
          break;
        default: {
          const row = rows[index];
          assert.ok(row);
          const id = row.id;
          const height =
            step % 7 === 5
              ? next(15000) / 64
              : (measured.get(id) ?? 30.5) + 0.125;
          measured.set(id, height);
          layout.measure(id, height);
        }
      }

      layout.update(490, rows);

      let total = 0;
      const boxes = rows.map((row) => {
        const start = total;
        total += measured.get(row.id) ?? row.estimate;
        return { start, end: total };
      });
      expect(layout.total).toBeCloseTo(total, 9);

      const box = boxes[index];
      assert.ok(box);
      const boundary = box.start;
      for (const [lo, hi] of [
        [boundary - 0.01, boundary],
        [boundary, boundary + 1],
        [-50, 0],
        [total, total + 1],
        [boundary, boundary],
        [next(total + 100) - 50, total / 2],
      ] as const) {
        const expected = boxes.flatMap((candidate, i) =>
          hi > lo && candidate.start < hi && candidate.end > lo ? [i] : [],
        );
        expect(
          computeMountedIndices(
            layout.getRangeForOffsets(lo, hi),
            [],
            rows.length,
          ),
        ).toEqual(expected);
      }
    }
  });

  it("handles zero-height items and zero cumulative float drift in PrefixSumTree", () => {
    const tree = new PrefixSumTree();
    tree.reset([10, 0, 0, 20, 0]);
    expect(tree.total).toBe(30);
    expect(tree.prefixSum(0)).toBe(0);
    expect(tree.prefixSum(1)).toBe(10);
    expect(tree.prefixSum(3)).toBe(10);
    expect(tree.prefixSum(4)).toBe(30);
    expect(tree.findFirstEndingAfter(10)).toBe(3);
    expect(tree.findFirstStartingAtOrAfter(10)).toBe(1);
    expect(tree.findFirstEndingAfter(0)).toBe(0);
    expect(tree.findFirstStartingAtOrAfter(30)).toBe(4);

    // Repeated subpixel updates should never drift from direct summation.
    for (let i = 0; i < 200; i++) {
      tree.set(0, 0.1 * ((i % 7) + 1));
    }
    tree.set(0, 10);
    expect(tree.total).toBe(30);
  });

  it("scales cleanly to 10,000+ replies with O(log N) updates and range lookups", () => {
    const count = 10_000;
    const layout = new VirtualListLayout();
    const items = Array.from({ length: count }, (_, i) =>
      makeItem(`m-${i}`, 40 + (i % 5) * 10),
    );
    layout.update(520, items);

    const initialTotal = layout.total;
    expect(layout.count).toBe(count);

    // Update 1,000 rows near the front (worst case for linear prefix arrays).
    let expectedDelta = 0;
    for (let i = 0; i < 1000; i++) {
      const nextHeight = 120 + (i % 13);
      expectedDelta += nextHeight - (40 + (i % 5) * 10);
      layout.measure(`m-${i}`, nextHeight);
    }

    expect(layout.total).toBe(initialTotal + expectedDelta);

    // Verify exact prefix-sum & offset range near the end of the 10,000-item list.
    const targetIndex = 8_500;
    const targetStart = layout.start(targetIndex);
    const targetEnd = layout.end(targetIndex);
    expect(targetEnd - targetStart).toBe(40 + (targetIndex % 5) * 10);

    const range = layout.getRangeForOffsets(targetStart, targetStart + 600);
    expect(range.start).toBe(targetIndex);
    expect(range.end).toBeGreaterThan(targetIndex);
    expect(layout.start(range.end - 1)).toBeLessThan(targetStart + 600);
    expect(layout.start(range.end)).toBeGreaterThanOrEqual(targetStart + 600);
  });

  it("preserves measured heights by stable reply.id across prepends and mid-list insertions", () => {
    const layout = new VirtualListLayout();
    const initial = [
      makeItem("r1", 40),
      makeItem("r2", 40),
      makeItem("r3", 40),
    ];
    layout.update(500, initial);
    layout.measure("r1", 110);
    layout.measure("r2", 220);
    layout.measure("r3", 75);

    // Prepend an older page and insert a new reply mid-list.
    layout.update(500, [
      makeItem("older-1", 50),
      makeItem("older-2", 50),
      makeItem("r1", 40),
      makeItem("mid-1", 60),
      makeItem("r2", 40),
      makeItem("r3", 40),
    ]);

    expect(layout.heightOf("r1")).toBe(110);
    expect(layout.heightOf("r2")).toBe(220);
    expect(layout.heightOf("r3")).toBe(75);
    expect(layout.start(layout.indexOf("r2") ?? -1)).toBe(50 + 50 + 110 + 60);
    expect(layout.total).toBe(50 + 50 + 110 + 60 + 220 + 75);
  });

  it("invalidates height cache strictly per item on signature or disclosure changes, never per thread", () => {
    const cache = new ThreadHeightCache();
    const session = {};
    const store = cache.forThread(session, "thread-1");
    const layout = new VirtualListLayout(() => store);

    layout.update(500, [
      makeItem("a", 40, 1),
      makeItem("b", 40, 1),
      makeItem("c", 40, 1),
    ]);
    layout.measure("a", 120);
    layout.measure("b", 150);
    layout.measure("c", 180);
    layout.saveSettledWidth();

    // Changing only `b`'s signature invalidates only `b`; `a` and `c` keep measured heights.
    layout.update(500, [
      makeItem("a", 40, 1),
      makeItem("b", 95, 2),
      makeItem("c", 40, 1),
    ]);
    expect(layout.heightOf("a")).toBe(120);
    expect(layout.heightOf("b")).toBe(95);
    expect(layout.heightOf("c")).toBe(180);

    // Explicit per-item invalidation clears only `a` from live layout and cache.
    layout.invalidate("a");
    expect(layout.heightOf("a")).toBe(40);
    expect(layout.heightOf("c")).toBe(180);
    expect(store.read(500)?.has("a")).toBe(false);
    expect(store.read(500)?.get("c")?.height).toBe(180);

    // Reopening the thread reuses `c`'s cached height while `a` and `b` use estimates.
    const reopened = new VirtualListLayout(() => store);
    reopened.update(500, [
      makeItem("a", 40, 1),
      makeItem("b", 95, 2),
      makeItem("c", 40, 1),
    ]);
    expect(reopened.heightOf("a")).toBe(40);
    expect(reopened.heightOf("b")).toBe(95);
    expect(reopened.heightOf("c")).toBe(180);
  });

  it("retains a mounted row's last height on signature change without persisting stale height", () => {
    const cache = new ThreadHeightCache().forThread({}, "thread-live");
    const layout = new VirtualListLayout(() => cache);

    layout.update(500, [makeItem("a", 40, 1)]);
    layout.measure("a", 130);
    layout.saveSettledWidth();

    // While `a` is mounted, keep 130px until ResizeObserver measures the updated DOM.
    layout.update(500, [makeItem("a", 90, 2)], { mountedIds: new Set(["a"]) });
    expect(layout.heightOf("a")).toBe(130);
    expect(layout.isMeasured("a")).toBe(false);

    // Stale measurement must NOT overwrite cache under sig 2.
    layout.saveSettledWidth();
    expect(cache.read(500)?.get("a")?.sig).toBe(1);

    // Once ResizeObserver delivers the new height, it becomes settled for sig 2.
    layout.measure("a", 145);
    layout.saveSettledWidth();
    expect(cache.read(500)?.get("a")).toEqual({ height: 145, sig: 2 });
  });

  it("preserves a mounted item's current height on invalidate({ preserveHeight: true }) while clearing its cache entry", () => {
    const cache = new ThreadHeightCache().forThread({}, "thread-preserve");
    const layout = new VirtualListLayout(() => cache);

    layout.update(500, [makeItem("a", 40, 1), makeItem("b", 40, 1)]);
    layout.measure("a", 180);
    layout.measure("b", 90);
    layout.saveSettledWidth();

    expect(layout.invalidate("a", { preserveHeight: true })).toBe(true);
    expect(layout.heightOf("a")).toBe(180);
    expect(layout.total).toBe(270);
    expect(layout.isMeasured("a")).toBe(false);
    expect(cache.read(500)?.has("a")).toBe(false);
    expect(cache.read(500)?.get("b")?.height).toBe(90);

    // Unremeasured invalidated height must not be re-persisted to cache.
    layout.saveSettledWidth();
    expect(cache.read(500)?.has("a")).toBe(false);

    // Once ResizeObserver delivers a real change, it updates height and cache.
    layout.measure("a", 240);
    layout.saveSettledWidth();
    expect(layout.heightOf("a")).toBe(240);
    expect(layout.total).toBe(330);
    expect(cache.read(500)?.get("a")).toEqual({ height: 240, sig: 1 });
  });

  it("scopes cache by width bucket and rendering environment and bounds total persisted entries", () => {
    const cache = new ThreadHeightCache({ widthBucketPx: 1 });
    const session = {};

    // Width bucket and envKey isolation.
    const open = () =>
      new VirtualListLayout((env) => cache.forThread(session, "t-env", env));
    const layout = open();
    layout.update(500.2, [makeItem("x", 40, 1)], { envKey: "normal" });
    layout.measure("x", 95);
    layout.saveSettledWidth();

    // Within same 1px bucket (500.4 -> 500) reuses cached measurement.
    const sameBucket = open();
    sameBucket.update(500.4, [makeItem("x", 40, 1)], { envKey: "normal" });
    expect(sameBucket.heightOf("x")).toBe(95);

    // Different width bucket (502) misses and uses estimate.
    sameBucket.update(502, [makeItem("x", 40, 1)], { envKey: "normal" });
    expect(sameBucket.heightOf("x")).toBe(40);

    // Different envKey at same width misses and keeps separate bucket.
    sameBucket.update(500, [makeItem("x", 30, 1)], { envKey: "compact" });
    expect(sameBucket.heightOf("x")).toBe(30);
    sameBucket.measure("x", 62);
    sameBucket.saveSettledWidth();

    const reopened = open();
    reopened.update(500, [makeItem("x", 40, 1)], { envKey: "normal" });
    expect(reopened.heightOf("x")).toBe(95);
    reopened.update(500, [makeItem("x", 30, 1)], { envKey: "compact" });
    expect(reopened.heightOf("x")).toBe(62);

    // Global session bounds: max 8 threads, max 2 widths/thread, max 2048 total seeds.
    const bounded = new ThreadHeightCache();
    const s2 = {};
    const bulk = Array.from({ length: 1050 }, (_, i) => makeItem(String(i)));
    for (let t = 0; t < 9; t++) {
      const l = new VirtualListLayout(() => bounded.forThread(s2, `t-${t}`));
      for (const width of [420, 490, 580]) {
        l.update(width, bulk);
        for (const item of bulk) l.measure(item.id, 24);
        l.saveSettledWidth();
      }
    }
    let total = 0;
    for (let t = 0; t < 9; t++) {
      const store = bounded.forThread(s2, `t-${t}`);
      expect(store.read(420)).toBeUndefined();
      for (const width of [490, 580]) {
        const size = store.read(width)?.size ?? 0;
        expect(size).toBeLessThanOrEqual(1000);
        if (t === 0) expect(store.read(width)).toBeUndefined();
        total += size;
      }
    }
    expect(total).toBe(2048);
    expect(bounded.forThread({}, "t-8").read(580)).toBeUndefined();
  });

  it("forgets deleted rows across widths and prevents stale layouts from re-persisting them", () => {
    const cache = new ThreadHeightCache().forThread({}, "thread-del");
    const layoutA = new VirtualListLayout(() => cache);
    const layoutB = new VirtualListLayout(() => cache);

    layoutA.update(500, [makeItem("keep", 40), makeItem("gone", 40)]);
    layoutA.measure("keep", 70);
    layoutA.measure("gone", 90);
    layoutA.saveSettledWidth();

    layoutB.update(500, [makeItem("keep", 40), makeItem("gone", 40)]);

    // `layoutA` observes deletion of `gone`.
    layoutA.update(500, [makeItem("keep", 40)]);
    expect(cache.read(500)?.has("gone")).toBe(false);
    expect(cache.read(500)?.get("keep")?.height).toBe(70);

    // Stale `layoutB` measuring `gone` cannot resurrect it in cache.
    layoutB.measure("gone", 111);
    layoutB.saveSettledWidth();
    expect(cache.read(500)?.has("gone")).toBe(false);
  });
});

describe("Layer 1 — Pure Height Estimator & Top-Level Projection", () => {
  it("estimates text wrapping, dividers, attachments, cards, link previews, disclosures, and expanded branches", () => {
    const plain = baseShape();
    const longProse = baseShape({
      row: { ...baseRow, content: "word ".repeat(80) },
    });

    // Narrower viewport wraps taller than wider viewport.
    expect(estimateThreadItemHeight(longProse, 320)).toBeGreaterThan(
      estimateThreadItemHeight(longProse, 680),
    );

    // Attached DayDivider and "New messages" divider add height.
    expect(
      estimateThreadItemHeight(baseShape({ day: true }), 580),
    ).toBeGreaterThan(estimateThreadItemHeight(plain, 580));
    expect(
      estimateThreadItemHeight(baseShape({ unread: true }), 580),
    ).toBeGreaterThan(estimateThreadItemHeight(plain, 580));

    // Expanded branch omits collapsed summary pill and includes children.
    const child = baseShape({ depth: 1 });
    const expanded = baseShape({ children: [child] });
    expect(estimateThreadItemHeight({ ...expanded, summary: true }, 580)).toBe(
      estimateThreadItemHeight(expanded, 580),
    );
    expect(estimateThreadItemHeight(expanded, 580)).toBeGreaterThan(
      estimateThreadItemHeight(baseShape({ summary: true }), 580),
    );

    // Lifted row disclosures grow when expanded.
    const longDetailsRow: ChannelMessage = {
      ...baseRow,
      audience: "details",
      content: "line\n".repeat(30),
    };
    expect(
      estimateThreadItemHeight(
        baseShape({ row: longDetailsRow, disclosureExpanded: true }),
        580,
      ),
    ).toBeGreaterThan(
      estimateThreadItemHeight(
        baseShape({ row: longDetailsRow, disclosureExpanded: false }),
        580,
      ),
    );

    // Signature changes when disclosureExpanded toggles.
    expect(
      computeOwnerSig(
        baseShape({ row: longDetailsRow, disclosureExpanded: false }),
        [],
        [],
      ),
    ).not.toBe(
      computeOwnerSig(
        baseShape({ row: longDetailsRow, disclosureExpanded: true }),
        [],
        [],
      ),
    );

    // Galleries, voice notes, cards, and link previews add height.
    const gallery = (count: number) =>
      baseShape({
        row: {
          ...baseRow,
          attachments: Array.from({ length: count }, (_, i) => ({
            url: `https://example.test/img-${i}.png`,
            kind: "image" as const,
            dimensions: { width: 800, height: 80 },
          })),
        },
      });
    expect(estimateThreadItemHeight(gallery(5), 580)).toBe(
      estimateThreadItemHeight(gallery(6), 580),
    );
    expect(estimateThreadItemHeight(gallery(5), 580)).toBeGreaterThan(
      estimateThreadItemHeight(gallery(4), 580),
    );
    expect(estimateThreadItemHeight(gallery(6), 580, true)).toBe(
      estimateThreadItemHeight(gallery(4), 580, false),
    );

    const voiceNote = baseShape({
      row: {
        ...baseRow,
        attachments: [
          {
            url: "https://example.test/voice.ogg",
            kind: "audio",
            voiceNote: true,
          },
        ],
      },
    });
    expect(estimateThreadItemHeight(voiceNote, 580)).toBeGreaterThan(
      estimateThreadItemHeight(plain, 580),
    );

    const withLink = baseShape({
      row: { ...baseRow, content: "See https://example.test/spec for details" },
    });
    expect(estimateThreadItemHeight(withLink, 580)).toBeGreaterThan(
      estimateThreadItemHeight(plain, 580),
    );
    expect(volatileThreadItem(withLink)).toBe(true);
    expect(volatileThreadItem(plain)).toBe(false);
  });

  it("projects top-level-only chronological DayDividers, logical display order, and ownerOf", () => {
    const day1 = Date.UTC(2026, 0, 10, 10, 0, 0) / 1000;
    const day2 = Date.UTC(2026, 0, 11, 10, 0, 0) / 1000;
    const root: ChannelMessage = { ...baseRow, id: "root", createdAt: day1 };
    const top1: ChannelMessage = {
      ...baseRow,
      id: "top-1",
      threadRootId: "root",
      createdAt: day1 + 60,
    };
    const nested: ChannelMessage = {
      ...baseRow,
      id: "nested-1",
      threadRootId: "root",
      replyParentId: "top-1",
      createdAt: day2,
    };
    const top2: ChannelMessage = {
      ...baseRow,
      id: "top-2",
      threadRootId: "root",
      createdAt: day1 + 120,
    };
    const top3: ChannelMessage = {
      ...baseRow,
      id: "top-3",
      threadRootId: "root",
      createdAt: day2 + 60,
    };

    const replies = [top1, nested, top2, top3];
    const tree = replyTree(replies, root.id);

    const project = (
      expandedBranches: ReadonlySet<string>,
      expandedDisclosures?: ReadonlySet<string>,
    ) =>
      projectThreadReplyItems({
        root,
        tree,
        loadedRows: [root, ...replies],
        ownerLabels: new Map(),
        activity: undefined,
        agents: new Set(),
        expandedBranches,
        expandedActivity: new Set(),
        expandedDisclosures,
        unreadBoundary: null,
        liveNeighbor: undefined,
        name: (id) => id,
        unread: () => false,
      });

    const collapsed = project(new Set());
    const expanded = project(new Set(["top-1"]));

    // Top-level DayDividers never depend on nested branch dates or expansion state.
    expect(collapsed.items.map((item) => [item.id, item.day])).toEqual([
      ["top-1", false],
      ["top-2", false],
      ["top-3", true],
    ]);
    expect(expanded.items.map((item) => [item.id, item.day])).toEqual([
      ["top-1", false],
      ["top-2", false],
      ["top-3", true],
    ]);
    expect(expanded.items[0]?.children[0]?.day).toBe(false);

    // Logical display order includes nested replies only when branch is expanded.
    expect(collapsed.displayed).toEqual(["root", "top-1", "top-2", "top-3"]);
    expect(expanded.displayed).toEqual([
      "root",
      "top-1",
      "nested-1",
      "top-2",
      "top-3",
    ]);

    // ownerOf resolves both collapsed and expanded nested replies to their top-level owner.
    expect(collapsed.ownerOf.get("nested-1")).toBe("top-1");
    expect(expanded.ownerOf.get("nested-1")).toBe("top-1");

    // Disclosure set updates only the toggled item's signature.
    const withDisclosure = project(new Set(), new Set(["top-2"]));
    expect(withDisclosure.items[0]?.sig).toBe(collapsed.items[0]?.sig);
    expect(withDisclosure.items[1]?.sig).not.toBe(collapsed.items[1]?.sig);
    expect(withDisclosure.items[2]?.sig).toBe(collapsed.items[2]?.sig);
  });
});
