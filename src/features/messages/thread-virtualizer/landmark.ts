import { contentSelector } from "../useFloatingActionBar";

export { contentSelector };

export type ReadingPlace = {
  id: string;
  top: number;
  owner?: true;
};

export type Landmark = ReadingPlace & {
  line: boolean;
  reply?: true;
  messagePlace?: ReadingPlace;
};

/** Nearest top-level virtual owner `<li>` element containing `node`. */
export function ownerElement(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : node?.parentElement;
  return element?.closest<HTMLElement>("[data-owner]") ?? null;
}

export function landmarkOffset(
  pane: HTMLElement,
  row: HTMLElement,
  line: boolean,
): number {
  const content = line ? row : (row.querySelector(contentSelector) ?? row);
  return content.getBoundingClientRect().top - pane.getBoundingClientRect().top;
}

export function scrollCover(pane: HTMLElement, row: HTMLElement): number {
  return (
    (Number.parseFloat(getComputedStyle(pane).scrollPaddingTop) || 0) +
    (Number.parseFloat(getComputedStyle(row).scrollMarginTop) || 0)
  );
}

export function messageElement(
  pane: HTMLElement,
  id: string,
): HTMLElement | undefined {
  for (const row of pane.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (row.dataset.messageId === id && !row.closest("[hidden]")) return row;
  }
  return undefined;
}

export function findLandmark(
  pane: HTMLElement,
  anchor: Landmark,
): HTMLElement | null | undefined {
  if (anchor.line) {
    return pane.querySelector<HTMLElement>("[data-new-messages-boundary]");
  }
  return messageElement(pane, anchor.id);
}

export function intersectsViewport(
  pane: HTMLElement,
  row: HTMLElement,
): boolean {
  const port = pane.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  return box.bottom > port.top && box.top < port.bottom;
}

function firstReadingRow(
  pane: HTMLElement,
  preferReply = false,
): HTMLElement | undefined {
  const viewport = pane.getBoundingClientRect();
  let firstVisible: HTMLElement | undefined;

  for (const row of pane.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const box = row.getBoundingClientRect();
    if (box.bottom <= viewport.top || row.closest("[hidden]")) continue;
    if (box.top >= viewport.bottom) continue;
    firstVisible ??= row;
    // Prefer a virtualized reply over a partially scrolled root header, or
    // when preserving a reply anchor at scrollTop 0 across deletion/prepend.
    if ((!preferReply && !pane.scrollTop) || row.closest("[data-owner]")) {
      return row;
    }
  }

  if (firstVisible) return firstVisible;

  for (const node of pane.querySelectorAll<HTMLElement>("[data-owner]")) {
    const rect = node.getBoundingClientRect();
    if (
      rect.bottom > viewport.top &&
      rect.top < viewport.bottom &&
      !node.closest("[hidden]")
    ) {
      return node;
    }
  }
  return undefined;
}

/**
 * Captures a measured-only reading landmark from the currently visible DOM.
 */
export function captureLandmark(
  pane: HTMLElement,
  preferred?: HTMLElement,
  line = false,
  preferReply = false,
): Landmark | undefined {
  const row = preferred ?? firstReadingRow(pane, preferReply);
  if (!row || row.closest("[hidden]")) return undefined;
  const owner = row.closest<HTMLElement>("[data-owner]");
  const id = line
    ? owner?.dataset.owner
    : (row.dataset.messageId ?? row.dataset.owner);
  if (!id) return undefined;

  if (!line && row === owner) {
    return {
      id,
      top: landmarkOffset(pane, row, true),
      line: false,
      owner: true,
      reply: true,
    };
  }

  const anchor: Landmark = {
    id,
    top: landmarkOffset(pane, row, line),
    line,
    ...(owner && { reply: true }),
  };

  if (line && owner) {
    // Visit persistence restores a real message rather than a transient divider.
    for (const node of owner.querySelectorAll<HTMLElement>(
      "[data-message-id]",
    )) {
      if (!node.closest("[hidden]") && node.dataset.messageId) {
        anchor.messagePlace = {
          id: node.dataset.messageId,
          top: landmarkOffset(pane, node, false),
        };
        break;
      }
    }
  }
  return anchor;
}
