import type { ChannelMessage } from "../../relay/contracts";
import { rowProfileIds } from "../../relay/membership";
import { compareMessages } from "../../relay/message-order";
import { relayedRuns, type RelayedRun } from "../activity-groups";
import {
  activityPresentation,
  type ActivityPresentation,
} from "../activity-presentation";
import {
  continuesMessageGroup,
  publicMessageNeighbor,
} from "../message-grouping";
import type { replyTree } from "../reply-tree";
import {
  computeOwnerSig,
  volatileThreadItem,
  type ThreadItemShape,
} from "./height-estimator";

export type ThreadReplyItem = Omit<ThreadItemShape, "children"> &
  Readonly<{
    id: string;
    unreadCount: number;
    sig: number;
    volatile: boolean;
    group: ActivityPresentation | RelayedRun | undefined;
    presentation: ReturnType<typeof activityPresentation>;
    requestRows: ReadonlyMap<string, ChannelMessage>;
    children: readonly ThreadReplyItem[];
  }>;

export type ThreadReplyProjection = Readonly<{
  items: readonly ThreadReplyItem[];
  /** Maps any loaded reply ID (top-level, nested, or folded) to its top-level owner ID. */
  ownerOf: ReadonlyMap<string, string>;
  /** Logical display order of selectable messages (root + visible replies). */
  displayed: readonly string[];
  /** Newest selectable visible message ID. */
  newest: string | undefined;
}>;

export type ProjectThreadReplyItemsOptions = Readonly<{
  root: ChannelMessage | undefined;
  tree: ReturnType<typeof replyTree>;
  /** All loaded messages in the thread (root + replies) for cross-level request claims. */
  loadedRows: readonly ChannelMessage[];
  ownerLabels: ReadonlyMap<string, string>;
  activity: Parameters<typeof activityPresentation>[1];
  agents: Parameters<typeof activityPresentation>[2];
  expandedBranches: ReadonlySet<string>;
  expandedActivity: ReadonlySet<string>;
  /** Optional lifted row-disclosure set (expanded Agents/Relayed/Details message IDs). */
  expandedDisclosures?: ReadonlySet<string> | undefined;
  unreadBoundary: string | null | undefined;
  liveNeighbor: string | undefined;
  name: (id: string) => string;
  unread: (id: string) => boolean;
}>;

/**
 * Projects the full thread display order once so grouping, chronological
 * top-level day dividers, and height signatures never depend on which rows are
 * currently mounted.
 */
export function projectThreadReplyItems(
  options: ProjectThreadReplyItemsOptions,
): ThreadReplyProjection {
  const { root, tree, expandedBranches, unreadBoundary, expandedDisclosures } =
    options;
  const ownerOf = new Map<string, string>();
  const displayed: string[] = [];
  let newest: ChannelMessage | undefined;

  function recordSelectable(row: ChannelMessage) {
    if (row.membership) return;
    displayed.push(row.id);
    if (!newest || compareMessages(row, newest) > 0) newest = row;
  }

  if (root) recordSelectable(root);

  let previousTopLevelDay =
    root !== undefined
      ? new Date(root.createdAt * 1000).toDateString()
      : undefined;

  function projectLevel(
    parent?: string,
    owner?: string,
    depth = 0,
  ): ThreadReplyItem[] {
    const siblings = tree.children.get(parent) ?? [];
    const requestRows = new Map(siblings.map((row) => [row.id, row]));
    if (!parent && root) requestRows.set(root.id, root);

    const presentation = activityPresentation(
      siblings,
      options.activity,
      options.agents,
      parent ?? root?.id,
      (failure) => !tree.children.get(failure.id)?.length,
      options.loadedRows,
    );
    const groups = [
      ...presentation.groups,
      ...relayedRuns(siblings, unreadBoundary ?? undefined),
    ].filter((group) => group.ids.every((id) => !tree.children.has(id)));
    const grouped = new Map(
      groups.flatMap((group) => group.ids.map((id) => [id, group] as const)),
    );

    const items: ThreadReplyItem[] = [];
    let previousSibling: ChannelMessage | undefined =
      depth === 0 ? root : undefined;

    for (let index = 0; index < siblings.length; index++) {
      const row = siblings[index];
      if (!row) continue;
      const group = grouped.get(row.id);
      const topLevelOwner = owner ?? group?.ids[0] ?? row.id;
      ownerOf.set(row.id, topLevelOwner);
      if (group && group.ids[0] !== row.id) continue;

      const history =
        group && ("relayed" in group ? group.relayed : group.history);
      const before =
        row.audience === "agents"
          ? previousSibling
          : publicMessageNeighbor(siblings, index, -1);
      const next =
        row.audience === "agents"
          ? siblings[index + 1]
          : publicMessageNeighbor(siblings, index, 1);
      const continuation =
        !!previousSibling &&
        previousSibling !== root &&
        continuesMessageGroup(before, row);

      // Top-level DayDividers only (strictly chronological index-1 comparison
      // seeded by root, immune to branch expand/collapse).
      let startsDay = false;
      if (depth === 0) {
        const day = new Date(row.createdAt * 1000).toDateString();
        startsDay = day !== previousTopLevelDay;
        previousTopLevelDay = day;
      }

      const replies = tree.children.get(row.id);
      previousSibling = replies?.length ? undefined : row;

      const openHistory = !!group?.ids.some((id) =>
        options.expandedActivity.has(id),
      );
      const disclosureExpanded = expandedDisclosures
        ? expandedDisclosures.has(row.id)
        : undefined;

      if (!group) recordSelectable(row);
      else if (openHistory) {
        for (const entry of history ?? []) recordSelectable(entry);
      }

      const children =
        replies && expandedBranches.has(row.id)
          ? projectLevel(row.id, topLevelOwner, depth + 1)
          : [];

      const shape: ThreadItemShape = {
        row,
        depth,
        continuation,
        day: startsDay,
        children,
        history,
        openHistory,
        disclosureExpanded,
        summary: !!replies?.length,
        unread:
          !parent &&
          (row.id === unreadBoundary ||
            !!group?.ids.includes(unreadBoundary ?? "")),
        stackNext:
          presentation.bubbleAnchors.has(row.id) ||
          options.liveNeighbor === row.id ||
          (!!next && !replies?.length && continuesMessageGroup(row, next)),
      };

      const names = new Set((history ?? [row]).flatMap(rowProfileIds));
      for (const reply of replies ?? []) names.add(reply.authorId);
      const unreadCount =
        replies?.filter((reply) => options.unread(reply.id)).length ?? 0;
      const activity = presentation.byRow.get(row.id);
      for (const agent of presentation.representedAgents.get(row.id) ?? []) {
        names.add(agent);
      }
      const request = presentation.replyRequests.get(row.id);
      const stoppedRequest = request ? requestRows.get(request) : undefined;

      const sig = computeOwnerSig(
        shape,
        [
          replies?.length,
          unreadCount,
          activity,
          presentation.repliedAgents.get(row.id),
          stoppedRequest,
          !continuation && options.ownerLabels.get(row.authorId),
          ...[...names].map(options.name),
        ],
        children.map((child) => child.sig),
      );

      items.push({
        ...shape,
        id: row.id,
        unreadCount,
        sig,
        volatile:
          !!activity ||
          volatileThreadItem(shape) ||
          children.some((child) => child.volatile),
        group,
        requestRows,
        presentation,
        children,
      });
    }
    return items;
  }

  const items = projectLevel();
  // Ensure collapsed nested replies also resolve to their owning top-level reply.
  for (const [child, parent] of tree.parents) {
    if (!ownerOf.has(child)) {
      ownerOf.set(child, ownerOf.get(parent) ?? parent);
    }
  }
  return { items, ownerOf, displayed, newest: newest?.id };
}
