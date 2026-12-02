import { expect, it } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import type { ThreadSnapshot } from "../relay/threads";
import { replyTree, threadVisibilityState } from "./reply-tree";

function row(
  id: string,
  replyParentId?: string,
  extra: Partial<ChannelMessage> = {},
): ChannelMessage {
  return {
    id,
    replyParentId,
    channelId: "c",
    authorId: "author",
    content: id,
    createdAt: 1,
    mentions: [],
    attachments: [],
    reactions: [],
    participants: [],
    replyCount: 0,
    ...extra,
  };
}

function snapshot(
  replies: readonly ChannelMessage[],
  patch: Partial<ThreadSnapshot> = {},
): ThreadSnapshot {
  return {
    status: "ready",
    root: row("root"),
    replies,
    error: undefined,
    canLoadMore: false,
    limited: false,
    ...patch,
  };
}

it("groups by signed ancestry, preserving sibling order even when a child arrives first", () => {
  const child = row("child", "parent"),
    parent = row("parent", "root"),
    sibling = row("sibling", "root");
  const tree = replyTree([child, parent, sibling], "root");
  expect(tree.children.get(undefined)).toEqual([parent, sibling]);
  expect(tree.children.get("parent")).toEqual([child]);
  expect(tree.visible).toEqual([child, parent, sibling]);
  expect([...tree.visibleIds]).toEqual(["child", "parent", "sibling"]);
  expect(tree.orphans).toEqual([]);
  expect(tree.orphanIds.size).toBe(0);
  expect(tree.ancestors("child")).toEqual(["parent"]);
});

it("hides replies with missing parents and their descendants until ancestry arrives", () => {
  const child = row("child", "missing");
  const grandchild = row("grandchild", "child");
  const top = row("top", "root");

  const hidden = replyTree([top, child, grandchild], "root");
  expect(hidden.children.get(undefined)).toEqual([top]);
  expect(hidden.children.get("missing")).toBeUndefined();
  expect(hidden.children.get("child")).toBeUndefined();
  expect(hidden.visible).toEqual([top]);
  expect([...hidden.visibleIds]).toEqual(["top"]);
  expect(hidden.orphans).toEqual([child, grandchild]);
  expect([...hidden.orphanIds]).toEqual(["child", "grandchild"]);
  expect(hidden.ancestors("child")).toEqual([]);
  expect(hidden.ancestors("grandchild")).toEqual([]);

  const connected = replyTree(
    [top, child, grandchild, row("missing", "parent"), row("parent", "root")],
    "root",
  );
  expect(connected.orphans).toEqual([]);
  expect(connected.orphanIds.size).toBe(0);
  expect(connected.children.get(undefined)?.map(({ id }) => id)).toEqual([
    "top",
    "parent",
  ]);
  expect(connected.children.get("parent")?.map(({ id }) => id)).toEqual([
    "child",
    "grandchild",
    "missing",
  ]);
  expect(connected.ancestors("child")).toEqual(["parent"]);
  expect(connected.ancestors("grandchild")).toEqual(["parent"]);
});

it("keeps branches one level deep, in history order", () => {
  const branch = row("branch", "root"),
    first = row("first", "branch"),
    deep = row("deep", "first"),
    second = row("second", "branch");
  const tree = replyTree([branch, first, deep, second], "root");
  expect(tree.children.get(undefined)).toEqual([branch]);
  expect(tree.children.get("branch")).toEqual([first, deep, second]);
  expect(tree.children.get("first")).toBeUndefined();
  expect(tree.ancestors("deep")).toEqual(["branch"]);
});

it("hides self references, cycles, and chains entering cycles without promoting or recursing", () => {
  const rows = [row("a", "b"), row("b", "a"), row("c", "a"), row("d", "d")];
  const tree = replyTree(rows, "root");
  expect(tree.children.get(undefined)).toBeUndefined();
  expect(tree.visible).toEqual([]);
  expect(tree.visibleIds.size).toBe(0);
  expect(tree.orphans).toEqual(rows);
  expect([...tree.orphanIds]).toEqual(["a", "b", "c", "d"]);
  expect(tree.ancestors("a")).toEqual([]);
});

it("connects direct replies to their canonical thread root when rootId is omitted while hiding nested orphans", () => {
  const direct = row("direct", "root", { threadRootId: "root" });
  const nested = row("nested", "direct", { threadRootId: "root" });
  const orphan = row("orphan", "missing", { threadRootId: "root" });
  const untagged = row("untagged", "missing");
  const tree = replyTree([direct, nested, orphan, untagged]);
  expect(tree.children.get(undefined)).toEqual([direct]);
  expect(tree.children.get("direct")).toEqual([nested]);
  expect(tree.visible).toEqual([direct, nested]);
  expect(tree.orphans).toEqual([orphan, untagged]);
});

it("shows automatic failure captions beside their request without a nested branch", () => {
  const request = row("request", "root");
  const notice: ChannelMessage = {
    ...row("failure", request.id),
    notice: "execution-failure",
  };
  const tree = replyTree([request, notice], "root");
  expect(tree.children.get(undefined)).toEqual([request, notice]);
  expect(tree.children.get(request.id)).toBeUndefined();
  expect(tree.orphans).toEqual([]);
  expect(notice.replyParentId).toBe(request.id);
});

it("keeps failure captions at their request's displayed level inside a branch", () => {
  const branch = row("branch", "root");
  const request = row("request", branch.id);
  const notice: ChannelMessage = {
    ...row("failure", request.id),
    notice: "execution-failure",
  };
  const reply = row("normal-reply", notice.id);
  const tree = replyTree([branch, request, notice, reply], "root");
  expect(tree.children.get(undefined)).toEqual([branch]);
  expect(tree.children.get(branch.id)).toEqual([request, notice, reply]);
  expect(tree.ancestors(notice.id)).toEqual([branch.id]);
});

it("preserves replies to a lifted failure notice", () => {
  const request = row("request", "root");
  const notice: ChannelMessage = {
    ...row("failure", request.id),
    notice: "execution-failure",
  };
  const reply = row("normal-reply", notice.id);
  const tree = replyTree([request, notice, reply], "root");
  expect(tree.children.get(undefined)).toEqual([request, notice]);
  expect(tree.children.get(notice.id)).toEqual([reply]);
});

it("lifts captions beside loaded requests without ancestry and hides orphan notices", () => {
  const request = row("request");
  const notice: ChannelMessage = {
    ...row("failure", request.id),
    notice: "execution-failure",
  };
  const connected = replyTree([request, notice], "root");
  expect(connected.children.get(undefined)).toEqual([request, notice]);
  expect(connected.orphans).toEqual([]);

  const hidden = replyTree([notice], "root");
  expect(hidden.children.get(undefined)).toBeUndefined();
  expect(hidden.orphans).toEqual([notice]);
  expect([...hidden.orphanIds]).toEqual([notice.id]);

  // A failure notice whose request is itself an orphan stays hidden too.
  const orphanRequest = row("request", "missing");
  const cascaded = replyTree([orphanRequest, notice], "root");
  expect(cascaded.visible).toEqual([]);
  expect(cascaded.orphans).toEqual([orphanRequest, notice]);
});

it("preserves normal nesting for edited failure messages and messages with attachments", () => {
  const request = row("request", "root");
  const edited: ChannelMessage = {
    ...row("edited", request.id),
    notice: "execution-failure",
    edited: true,
  };
  const attachment: ChannelMessage = {
    ...row("attachment", request.id),
    notice: "execution-failure",
    attachments: [
      {
        url: "https://example.com/image.png",
        kind: "image",
        mime: "image/png",
      },
    ],
  };
  const tree = replyTree([request, edited, attachment], "root");
  expect(tree.children.get(request.id)).toEqual([edited, attachment]);
});

it("classifies waiting, errored, and settled orphan visibility states", () => {
  const visible = row("visible", "root");
  const orphan = row("orphan", "missing");
  const onlyOrphan = replyTree([orphan], "root");
  const mixed = replyTree([visible, orphan], "root");
  const clean = replyTree([visible], "root");

  expect(
    threadVisibilityState(snapshot([visible], { seeking: true }), clean),
  ).toEqual({
    waitingForOrphans: false,
    hasWaitingOrphans: false,
    settledOrphanIds: [],
  });

  // Only hidden orphans while seeking -> render root + loading state, protect unread.
  expect(
    threadVisibilityState(
      snapshot([orphan], {
        canLoadMore: true,
        direction: "older",
        seeking: true,
      }),
      onlyOrphan,
    ),
  ).toEqual({
    waitingForOrphans: true,
    hasWaitingOrphans: true,
    settledOrphanIds: [],
  });

  // Visible replies + waiting orphan while seeking -> not waitingForOrphans, still protects unread.
  expect(
    threadVisibilityState(
      snapshot([visible, orphan], {
        canLoadMore: true,
        direction: "older",
        seeking: true,
      }),
      mixed,
    ),
  ).toEqual({
    waitingForOrphans: false,
    hasWaitingOrphans: true,
    settledOrphanIds: [],
  });

  // Recovering / loading / resumed keep waiting orphans protected and unsettled.
  for (const patch of [
    { status: "loading" as const, readKind: "older" as const },
    { status: "idle" as const },
    { recovering: true as const, seeking: true as const },
    { resumed: true as const },
  ]) {
    expect(
      threadVisibilityState(snapshot([orphan], patch), onlyOrphan),
    ).toEqual({
      waitingForOrphans: true,
      hasWaitingOrphans: true,
      settledOrphanIds: [],
    });
  }

  // Terminal read error protects unread state without masquerading as loading.
  expect(
    threadVisibilityState(
      snapshot([orphan], {
        status: "error",
        error: "Network error",
        canLoadMore: true,
        seeking: true,
      }),
      onlyOrphan,
    ),
  ).toEqual({
    waitingForOrphans: false,
    hasWaitingOrphans: true,
    settledOrphanIds: [],
  });

  // Settled states: history exhausted, history capped, or parent deleted in older mode (seeking cleared).
  for (const patch of [
    { canLoadMore: false, limited: false, seeking: undefined },
    { canLoadMore: false, limited: true, seeking: undefined },
    {
      direction: "older" as const,
      canLoadMore: true,
      limited: false,
      seeking: undefined,
    },
  ]) {
    expect(
      threadVisibilityState(snapshot([visible, orphan], patch), mixed),
    ).toEqual({
      waitingForOrphans: false,
      hasWaitingOrphans: false,
      settledOrphanIds: ["orphan"],
    });
  }
});
