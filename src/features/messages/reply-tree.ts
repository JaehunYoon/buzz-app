import type { ChannelMessage } from "../relay/contracts";
import type { ThreadSnapshot } from "../relay/threads";

export type ReplyTree = Readonly<{
  /** Strictly connected replies only; NO orphan promotion to top level! */
  children: Map<string | undefined, ChannelMessage[]>;
  parents: Map<string, string>;
  visible: readonly ChannelMessage[];
  visibleIds: ReadonlySet<string>;
  orphans: readonly ChannelMessage[];
  orphanIds: ReadonlySet<string>;
  ancestors(id: string): string[];
}>;

export type ThreadVisibilityState = Readonly<{
  /** True when no connected replies exist yet, hidden orphans exist, and view is still seeking parents. */
  waitingForOrphans: boolean;
  /** True when hidden orphans exist and search has not settled (seeking / recovering / loading / error). */
  hasWaitingOrphans: boolean;
  /** Hidden orphan IDs once search has settled (parent deleted or history exhausted/capped). */
  settledOrphanIds: readonly string[];
}>;

/**
 * Strictly connected reply forest for display, never a claim that all parents
 * were loaded. Branches are one level deep: a reply to a nested reply joins its
 * branch in order, so continuing a conversation never drifts further in.
 * Replies whose ancestor chain cannot reach a top-level reply (missing parent
 * or cycle) stay hidden in `orphans` instead of promoting to the top level.
 */
export function replyTree(
  rows: readonly ChannelMessage[],
  rootId?: string,
): ReplyTree {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const parentOf = (row: ChannelMessage | undefined) => {
    const parent = row?.replyParentId;
    // Automatic failures are captions on their request's displayed level.
    // Keep signed ancestry intact for links, replies, and request attribution.
    if (
      row?.notice === "execution-failure" &&
      !row.edited &&
      !row.attachments.length
    ) {
      const request = byId.get(parent ?? "");
      return request ? request.replyParentId : parent;
    }
    return parent;
  };
  const isTopLevelParent = (row: ChannelMessage, parent: string | undefined) =>
    !parent ||
    (rootId !== undefined
      ? parent === rootId
      : row.threadRootId !== undefined && parent === row.threadRootId);

  // undefined = genuine depth-0 reply, string = depth-0 branch ancestor id, null = hidden orphan.
  const resolution = new Map<string, string | null | undefined>();
  const resolve = (row: ChannelMessage): string | null | undefined => {
    if (resolution.has(row.id)) return resolution.get(row.id);
    const immediate = parentOf(row);
    if (immediate !== row.id && isTopLevelParent(row, immediate)) {
      resolution.set(row.id, undefined);
      return undefined;
    }
    const path: string[] = [row.id];
    const seen = new Set<string>([row.id]);
    let cursor = immediate;
    while (cursor) {
      if (resolution.has(cursor)) {
        const cached = resolution.get(cursor);
        const branch =
          cached === null ? null : cached === undefined ? cursor : cached;
        for (const id of path) resolution.set(id, branch);
        return branch;
      }
      if (seen.has(cursor)) {
        for (const id of path) resolution.set(id, null);
        return null;
      }
      const ancestor = byId.get(cursor);
      if (!ancestor) {
        for (const id of path) resolution.set(id, null);
        return null;
      }
      const next = parentOf(ancestor);
      if (next !== ancestor.id && isTopLevelParent(ancestor, next)) {
        resolution.set(ancestor.id, undefined);
        for (const id of path) resolution.set(id, ancestor.id);
        return ancestor.id;
      }
      seen.add(cursor);
      path.push(cursor);
      cursor = next;
    }
    for (const id of path) resolution.set(id, null);
    return null;
  };

  const parents = new Map<string, string>();
  const children = new Map<string | undefined, ChannelMessage[]>();
  const visible: ChannelMessage[] = [];
  const visibleIds = new Set<string>();
  const orphans: ChannelMessage[] = [];
  const orphanIds = new Set<string>();
  for (const row of rows) {
    const parent = resolve(row);
    if (parent === null) {
      orphans.push(row);
      orphanIds.add(row.id);
      continue;
    }
    visible.push(row);
    visibleIds.add(row.id);
    if (parent) parents.set(row.id, parent);
    const siblings = children.get(parent) ?? [];
    siblings.push(row);
    children.set(parent, siblings);
  }
  return {
    children,
    parents,
    visible,
    visibleIds,
    orphans,
    orphanIds,
    ancestors(id: string) {
      const result: string[] = [];
      let parent = parents.get(id);
      while (parent) {
        result.push(parent);
        parent = parents.get(parent);
      }
      return result;
    },
  };
}

/**
 * Classifies hidden orphans against the thread view's loading, parent-seeking,
 * recovery, and error state.
 */
export function threadVisibilityState(
  snapshot: ThreadSnapshot,
  tree: ReplyTree,
): ThreadVisibilityState {
  if (!tree.orphans.length) {
    return {
      waitingForOrphans: false,
      hasWaitingOrphans: false,
      settledOrphanIds: [],
    };
  }
  const hasError = snapshot.status === "error" || Boolean(snapshot.error);
  const activelySeeking =
    Boolean(snapshot.recovering) ||
    (!hasError &&
      (Boolean(snapshot.seeking) ||
        Boolean(snapshot.resumed) ||
        snapshot.status === "idle" ||
        snapshot.status === "loading"));
  const unsettled = hasError || activelySeeking;
  return {
    waitingForOrphans: tree.visible.length === 0 && activelySeeking,
    hasWaitingOrphans: unsettled,
    settledOrphanIds: unsettled ? [] : tree.orphans.map((row) => row.id),
  };
}
