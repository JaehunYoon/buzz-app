import type { ChannelMessage } from "../../relay/contracts";

export type ThreadItemShape = Readonly<{
  row: ChannelMessage;
  continuation: boolean;
  stackNext: boolean;
  day: boolean;
  unread: boolean;
  summary: boolean;
  depth: number;
  /** Folded activity or relayed run replacing the ordinary message. */
  history: readonly ChannelMessage[] | undefined;
  openHistory: boolean;
  /** Lifted disclosure expansion state (agents / relayed / details row). */
  disclosureExpanded?: boolean | undefined;
  children: readonly ThreadItemShape[];
}>;

const LINK_PREVIEW_MAX_CARDS = 3;
const LINK_PREVIEW_CARD_HEIGHT = 72;
const URL_PATTERN = /https?:\/\/[^\s<>()]+/gi;

function fnv1a(source: string): number {
  let value = 2166136261;
  for (let i = 0; i < source.length; i++) {
    value = Math.imul(value ^ source.charCodeAt(i), 16777619);
  }
  return value >>> 0;
}

function scanRow(row: ChannelMessage) {
  const snippet = row.content.slice(0, 2048);
  const lines = snippet.split("\n").map((source) => ({
    source,
    text: source
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\*\*|~~|`/g, ""),
  }));

  // Count distinct HTTP(S) URLs outside fenced code blocks for link preview estimates.
  const urls = new Set<string>();
  let inCodeFence = false;
  for (const { source } of lines) {
    if (/^\s*(?:`{3,}|~{3,})/.test(source)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    for (const match of source.matchAll(URL_PATTERN)) {
      const url = match[0];
      if (url) urls.add(url);
    }
  }
  const attachmentUrls = new Set(row.attachments.map((a) => a.url));
  let previewUrlCount = 0;
  for (const url of urls) {
    if (!attachmentUrls.has(url)) previewUrlCount++;
  }

  return {
    lines,
    tail: Math.max(0, row.content.length - 2048),
    previewUrlCount,
    revision: fnv1a(
      JSON.stringify([
        row.id,
        row.editId,
        row.content,
        row.emoji,
        row.reactions,
        row.attachments,
        row.forward,
        row.delivery,
        row.diff,
        row.audience,
        row.notice,
        row.pluginRequest,
        row.mentionLabels,
        row.relayedFrom,
        row.membership,
        row.huddle,
      ]),
    ),
    // Presentations with async sizing or row-local toggles that aren't in `sig`.
    volatile: !!(
      row.huddle ||
      /^\s*(?:`{3,}|~{3,})mermaid\b/im.test(row.content) ||
      row.forward ||
      row.diff ||
      row.pluginRequest ||
      previewUrlCount > 0 ||
      row.attachments.some(
        (attachment) =>
          attachment.kind === "file" ||
          ((attachment.kind === "image" || attachment.kind === "video") &&
            !attachment.dimensions),
      )
    ),
    width: -1,
    mediaReview: false,
    body: 0,
  };
}

const scanned = new WeakMap<ChannelMessage, ReturnType<typeof scanRow>>();

function rowFacts(row: ChannelMessage) {
  let entry = scanned.get(row);
  if (!entry) {
    entry = scanRow(row);
    scanned.set(row, entry);
  }
  return entry;
}

function estimateBodyHeight(
  row: ChannelMessage,
  width: number,
  mediaReview: boolean,
): number {
  const entry = rowFacts(row);
  if (entry.width === width && entry.mediaReview === mediaReview) {
    return entry.body;
  }

  const columns = Math.max(1, (width - 32) / 6.84);
  let height = 0;
  let inCode = false;
  let codeLines = 0;

  for (const { source, text } of entry.lines) {
    if (/^\s*(?:`{3,}|~{3,})/.test(source)) {
      if (inCode) height += Math.min(16.5, codeLines) * 16;
      else height += 26;
      inCode = !inCode;
      codeLines = 0;
    } else if (inCode) {
      codeLines += Math.max(1, Math.ceil(source.length / columns));
    } else if (!text.trim()) {
      height += 10;
    } else if (/^\s*\|/.test(text)) {
      height += /^[\s|:-]+$/.test(text) ? 0 : 29;
    } else {
      height += Math.ceil(text.length / columns) * 21.5;
    }
  }
  if (inCode) height += Math.min(16.5, codeLines) * 16;

  height = Math.max(21.5, height + Math.ceil(entry.tail / columns) * 21.5);

  // Cards rendered inline within the message body.
  if (row.forward) height += 80;
  if (row.diff) height += 92;
  if (row.huddle) height += 56;
  if (row.pluginRequest) height += 96;

  // Link previews (capped at FOLD_AFTER cards).
  if (entry.previewUrlCount > 0) {
    height +=
      Math.min(entry.previewUrlCount, LINK_PREVIEW_MAX_CARDS) *
      LINK_PREVIEW_CARD_HEIGHT;
  }

  // Attachments: audio/voice notes, files, and image/video galleries.
  for (let i = 0; i < row.attachments.length; ) {
    const first = row.attachments[i];
    const start = i++;
    if (!first) continue;
    if (first.kind === "audio") {
      height += first.voiceNote ? 56 : 48;
      continue;
    }
    if (first.kind === "file") {
      height += 48;
      continue;
    }
    while (i < row.attachments.length) {
      const next = row.attachments[i]?.kind;
      if (next !== "image" && next !== "video") break;
      if (!mediaReview && (next !== "image" || first.kind !== "image")) break;
      i++;
    }
    const count = i - start;
    if (count >= 4) {
      const tile = (Math.min(width, 360) - 16) / 2;
      height += Math.ceil((mediaReview ? 4 : count) / 2) * (tile + 8);
    } else {
      for (const attachment of row.attachments.slice(start, i)) {
        const dim = attachment.dimensions;
        const ratio = dim && dim.height > 0 ? dim.width / dim.height : 16 / 9;
        height +=
          8 + Math.min(352, Math.min(width, 512) / Math.max(0.01, ratio));
      }
    }
  }

  // Reactions pill bar wrapping across width.
  if (row.reactions.length > 0) {
    height +=
      28 *
      Math.ceil(row.reactions.length / Math.max(1, Math.floor(width / 48)));
  }

  entry.width = width;
  entry.mediaReview = mediaReview;
  entry.body = height;
  return height;
}

/**
 * Pure per-item height estimator accounting for text wrapping at `listWidth`,
 * attachments, cards, link previews, lifted row disclosures, folded/expanded
 * activity/relayed runs, expanded `ReplyBranch` subtrees, reactions, and
 * attached day / "New messages" dividers.
 */
export function estimateThreadItemHeight(
  item: ThreadItemShape,
  listWidth: number,
  mediaReview = false,
): number {
  const effectiveWidth = listWidth > 0 ? listWidth : 480;
  const contentWidth = Math.max(48, effectiveWidth - item.depth * 80 - 108);
  const chrome = item.continuation ? 20 : 52;
  let height: number;

  if (item.history) {
    height = 28;
    if (item.openHistory) {
      for (const entry of item.history) {
        height += estimateBodyHeight(entry, contentWidth, mediaReview) + 20;
      }
    }
  } else if (item.row.audience === "details" && !item.disclosureExpanded) {
    // Collapsed details message shows only its brief + "Show more" toggle.
    const fullBody = estimateBodyHeight(item.row, contentWidth, mediaReview);
    height = Math.min(fullBody, 76) + chrome + 24;
  } else if (item.row.relayedFrom?.verified && !item.disclosureExpanded) {
    height = 36 + (item.continuation ? 0 : 12);
  } else if (item.row.audience === "agents" && !item.disclosureExpanded) {
    height = 32;
  } else {
    height = estimateBodyHeight(item.row, contentWidth, mediaReview) + chrome;
  }

  if (item.stackNext) height -= 2;
  if (item.day) height += 52;
  if (item.unread) height += 24;
  if (item.summary && !item.children.length) height += 32;

  for (const child of item.children) {
    height += estimateThreadItemHeight(child, listWidth, mediaReview);
  }

  return Math.max(1, height);
}

/**
 * Content/layout signature for a top-level item. Changes to any field invalidate
 * only that item's cached height (never the entire thread).
 */
export function computeOwnerSig(
  item: ThreadItemShape,
  chrome: readonly unknown[],
  childSigs: readonly number[],
): number {
  return fnv1a(
    JSON.stringify([
      rowFacts(item.row).revision,
      item.continuation,
      item.stackNext,
      item.day,
      item.unread,
      item.summary,
      item.depth,
      item.openHistory,
      !!item.disclosureExpanded,
      item.history?.map((entry) => rowFacts(entry).revision),
      childSigs,
      chrome,
    ]),
  );
}

/** Whether an item's height can change asynchronously outside its signature. */
export function volatileThreadItem(item: ThreadItemShape): boolean {
  if (item.history) return true;
  const facts = rowFacts(item.row);
  // If disclosure state wasn't explicitly lifted/passed, treat disclosable rows as volatile.
  const unliftedDisclosure =
    item.disclosureExpanded === undefined &&
    (item.row.relayedFrom?.verified ||
      item.row.audience === "agents" ||
      item.row.audience === "details");
  return !!(facts.volatile || unliftedDisclosure);
}
