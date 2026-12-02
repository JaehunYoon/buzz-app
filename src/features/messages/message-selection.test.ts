// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { KeyboardEvent } from "react";
import type { ChannelMessage } from "../relay/contracts";
import {
  activeMessageList,
  moveMessageSelection,
  reactionTrigger,
  registerMessageList,
  replyTrigger,
  selectedMessage,
  selectNewestMessage,
  type MessageList,
  type MessageListNavigation,
} from "./message-selection";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
});

const message = (id: string) => ({ id }) as ChannelMessage;

function fixture(ids = ["one", "two", "three"], newest = ids.at(-1)) {
  const list = document.createElement("section");
  list.innerHTML = ids
    .map(
      (id) =>
        `<div data-message-id="${id}"><div data-layout="timeline"><span>${id}</span>` +
        `<div role="group"><span data-reaction-tool><button aria-haspopup="dialog">React</button></span></div>` +
        "</div></div>",
    )
    .join("");
  const composer = document.createElement("textarea");
  document.body.append(list, composer);
  const controller: MessageList = {
    row: (id) => (ids.includes(id) ? message(id) : undefined),
    newest: () => newest,
    canEdit: (row) => row.id !== "one",
    edit: vi.fn(),
    canDelete: () => false,
    remove: vi.fn(),
    canMarkUnread: () => false,
    markUnread: vi.fn(),
    composer: () => composer,
    canQuote: () => false,
    quote: vi.fn(),
  };
  cleanups.push(registerMessageList(list, controller));
  const box = (id: string) =>
    list.querySelector<HTMLElement>(
      `[data-message-id="${id}"] > [data-layout]`,
    );
  return { list, composer, controller, box };
}

function key(list: HTMLElement, name: string, modifiers = {}) {
  const event = {
    key: name,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...modifiers,
    defaultPrevented: false,
    currentTarget: list,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  moveMessageSelection(event as unknown as KeyboardEvent<HTMLElement>);
  return event.defaultPrevented;
}

it("selects the newest message's box and reports it as selected", () => {
  const { list, box, controller } = fixture();
  expect(selectNewestMessage(list)).toBe(true);
  expect(document.activeElement).toBe(box("three"));
  expect(selectedMessage()).toMatchObject({
    row: { id: "three" },
    list: controller,
  });
  expect(selectNewestMessage(document.createElement("section"))).toBe(false);
});

it("selects the newest message by id when tree order puts an older sibling last", () => {
  // An expanded branch renders its newer reply above a later, older sibling.
  const { list, box } = fixture(
    ["root", "newer-reply", "older-sibling"],
    "newer-reply",
  );
  expect(selectNewestMessage(list)).toBe(true);
  expect(document.activeElement).toBe(box("newer-reply"));
});

it("treats only the message itself as selected, not a control inside it", () => {
  const { list } = fixture();
  selectNewestMessage(list);
  list.querySelector<HTMLButtonElement>("button")?.focus();
  expect(selectedMessage()).toBeUndefined();
});

it("moves with Up and Down and returns to the composer past the newest", () => {
  const { list, box, composer } = fixture();
  selectNewestMessage(list);
  expect(key(list, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(box("two"));
  expect(key(list, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(box("one"));
  // The oldest rendered row leaves Up native so older history can load.
  expect(key(list, "ArrowUp")).toBe(false);
  expect(document.activeElement).toBe(box("one"));
  expect(key(list, "ArrowDown")).toBe(true);
  expect(key(list, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(box("three"));
  expect(key(list, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(composer);
});

it("returns to the composer on Escape and ignores modified or unselected keys", () => {
  const { list, box, composer } = fixture();
  selectNewestMessage(list);
  expect(key(list, "ArrowUp", { altKey: true })).toBe(false);
  expect(key(list, "ArrowUp", { shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(box("three"));
  expect(key(list, "Escape")).toBe(true);
  expect(document.activeElement).toBe(composer);
  expect(key(list, "ArrowUp")).toBe(false);
});

it("finds the selected message's reaction trigger, preferring its action bar", () => {
  const { list, box } = fixture(["one"]);
  const row = list.querySelector<HTMLElement>("[data-message-id]");
  if (!row) throw new Error("Expected row");
  const inline = document.createElement("span");
  inline.dataset.reactionTool = "";
  inline.innerHTML = '<button aria-haspopup="dialog">Inline</button>';
  box("one")?.prepend(inline);
  expect(reactionTrigger(row)?.textContent).toBe("React");
  for (const button of row.querySelectorAll("button")) button.disabled = true;
  expect(reactionTrigger(row)).toBeUndefined();
});

it("prefers the list in the focused pane", () => {
  const first = fixture(["a"]);
  const pane = document.createElement("div");
  const second = fixture(["b"]);
  pane.append(second.list, second.composer);
  document.body.append(pane);
  second.composer.focus();
  expect(activeMessageList()).toBe(second.list);
  first.composer.focus();
  expect(activeMessageList()).toBe(first.list);
});

it("skips rows it can't act on: membership notices, collapsed and folded rows", () => {
  const { list, box, composer } = fixture();
  const extra = (id: string, wrap?: "hidden" | "inert") => {
    const row = document.createElement("div");
    row.dataset.messageId = id;
    row.innerHTML = '<div data-layout="timeline"></div>';
    const holder = document.createElement("div");
    if (wrap) holder.setAttribute(wrap, "");
    holder.append(row);
    return holder;
  };
  // "joined" has no row() entry, like a membership notice.
  box("two")?.parentElement?.after(extra("joined"));
  list.append(extra("collapsed", "hidden"), extra("folded", "inert"));
  selectNewestMessage(list);
  expect(document.activeElement).toBe(box("three"));
  expect(key(list, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(box("two"));
  expect(key(list, "ArrowDown")).toBe(true);
  expect(key(list, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(composer);
});

it("leaves keys native while the newest message is scrolled out of the window", () => {
  const { list, box } = fixture(["one", "two"], "unmounted");
  expect(selectNewestMessage(list)).toBe(false);
  box("two")?.setAttribute("tabindex", "-1");
  box("two")?.focus();
  expect(key(list, "ArrowDown")).toBe(false);
  expect(document.activeElement).toBe(box("two"));
});

function createRow(id: string) {
  const row = document.createElement("div");
  row.dataset.messageId = id;
  row.innerHTML =
    `<div data-layout="timeline"><span>${id}</span>` +
    `<div role="group">` +
    `<span data-reaction-tool><button aria-haspopup="dialog">React</button></span>` +
    `<button aria-label="Reply">Reply</button>` +
    `</div></div>`;
  return row;
}

function virtualFixture({
  displayed,
  mountedIds = [],
  newest,
  selectableIds = displayed,
  mount,
  scrollNearest,
}: {
  displayed: readonly string[];
  mountedIds?: readonly string[];
  newest?: string | undefined;
  selectableIds?: readonly string[];
  mount?: MessageListNavigation["mount"];
  scrollNearest?: (row: HTMLElement) => void;
}) {
  const list = document.createElement("section");
  const rows = new Map<string, HTMLElement>();
  const ensureMounted = (id: string) => {
    const existing = rows.get(id);
    if (existing?.isConnected) return existing;
    const row = createRow(id);
    rows.set(id, row);
    list.append(row);
    return row;
  };
  for (const id of mountedIds) ensureMounted(id);
  const composer = document.createElement("textarea");
  document.body.append(list, composer);
  const controller: MessageList = {
    row: (id) => (selectableIds.includes(id) ? message(id) : undefined),
    newest: () => newest ?? displayed.at(-1),
    canEdit: () => false,
    edit: vi.fn(),
    canDelete: () => false,
    remove: vi.fn(),
    canMarkUnread: () => false,
    markUnread: vi.fn(),
    composer: () => composer,
    canQuote: () => false,
    quote: vi.fn(),
    navigation: {
      displayed,
      newest,
      mount: mount ?? ((id) => ensureMounted(id)),
    },
    scrollNearest,
  };
  cleanups.push(registerMessageList(list, controller));
  const box = (id: string) =>
    list.querySelector<HTMLElement>(
      `[data-message-id="${id}"] > [data-layout]`,
    );
  return { list, composer, controller, box, ensureMounted };
}

it("steps in logical display order rather than mounted DOM order and returns to composer past the end", () => {
  // Mounted DOM is intentionally out of order and missing middle rows (virtualized).
  const scrollNearest = vi.fn();
  const { list, composer, box } = virtualFixture({
    displayed: ["m1", "m2", "joined", "m3", "m4"],
    mountedIds: ["m4", "m1"],
    selectableIds: ["m1", "m2", "m3", "m4"],
    scrollNearest,
  });

  // Empty-composer Up selects the logical newest and uses scrollNearest.
  composer.focus();
  expect(selectNewestMessage(list)).toBe(true);
  expect(document.activeElement).toBe(box("m4"));
  expect(scrollNearest).toHaveBeenLastCalledWith(box("m4")?.parentElement);

  // Up steps to unmounted logical neighbor m3, then skips membership notice to m2, then m1.
  expect(key(list, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(box("m3"));
  expect(key(list, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(box("m2"));
  expect(key(list, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(box("m1"));
  // Up at oldest logical item stays native so older history can load.
  expect(key(list, "ArrowUp")).toBe(false);
  expect(document.activeElement).toBe(box("m1"));

  // Down steps forward through logical order and returns focus to composer past m4.
  expect(key(list, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(box("m2"));
  expect(key(list, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(box("m3"));
  expect(key(list, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(box("m4"));
  expect(key(list, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(composer);
});

it("selectNewestMessage returns true synchronously for async offscreen mounts and keeps message triggers usable", async () => {
  let resolveMount!: (row: HTMLElement | null) => void;
  const scrollNearest = vi.fn();
  const h = virtualFixture({
    displayed: ["m1", "newer-branch", "older-sibling"],
    mountedIds: ["m1"],
    newest: "newer-branch",
    scrollNearest,
    mount: () =>
      new Promise<HTMLElement | null>((resolve) => {
        resolveMount = resolve;
      }),
  });
  h.composer.focus();
  // Returns true synchronously so empty-composer ArrowUp never falls through to edit.
  expect(selectNewestMessage(h.list)).toBe(true);
  expect(document.activeElement).toBe(h.composer);

  const mounted = h.ensureMounted("newer-branch");
  resolveMount(mounted);
  await Promise.resolve();

  expect(document.activeElement).toBe(h.box("newer-branch"));
  expect(scrollNearest).toHaveBeenCalledExactlyOnceWith(mounted);
  const selected = selectedMessage();
  expect(selected?.row.id).toBe("newer-branch");
  expect(selected && reactionTrigger(selected.element)).toBeTruthy();
  expect(selected && replyTrigger(selected.element)).toBeTruthy();
});

it("ignores stale async mounts when focus moves elsewhere, Escape is pressed, or rapid stepping supersedes them", async () => {
  const resolvers = new Map<string, (row: HTMLElement | null) => void>();
  const h = virtualFixture({
    displayed: ["m1", "m2", "m3", "m4"],
    mountedIds: ["m4"],
    mount: (id) =>
      new Promise<HTMLElement | null>((resolve) => {
        resolvers.set(id, resolve);
      }),
  });
  const other = document.createElement("button");
  document.body.append(other);

  // 1. Focus moves away while async mount is pending -> stale mount must not steal focus.
  h.composer.focus();
  expect(selectNewestMessage(h.list)).toBe(true);
  other.focus();
  resolvers.get("m4")?.(h.ensureMounted("m4"));
  await Promise.resolve();
  expect(document.activeElement).toBe(other);

  // 2. Rapid ArrowUp steps advance logically from m4 -> m3 -> m2; stale m3 completion is ignored.
  h.box("m4")?.setAttribute("tabindex", "-1");
  h.box("m4")?.focus();
  expect(key(h.list, "ArrowUp")).toBe(true);
  expect(key(h.list, "ArrowUp")).toBe(true);
  resolvers.get("m3")?.(h.ensureMounted("m3"));
  await Promise.resolve();
  expect(document.activeElement).toBe(h.box("m4"));
  resolvers.get("m2")?.(h.ensureMounted("m2"));
  await Promise.resolve();
  expect(document.activeElement).toBe(h.box("m2"));

  // 3. Escape cancels an in-flight async mount.
  expect(key(h.list, "ArrowUp")).toBe(true);
  expect(key(h.list, "Escape")).toBe(true);
  expect(document.activeElement).toBe(h.composer);
  resolvers.get("m1")?.(h.ensureMounted("m1"));
  await Promise.resolve();
  expect(document.activeElement).toBe(h.composer);
});

it("still focuses an async target when scrolling unmounts the previously focused row", async () => {
  let resolveMount!: (row: HTMLElement | null) => void;
  const h = virtualFixture({
    displayed: ["m1", "m2"],
    mountedIds: ["m2"],
    mount: () =>
      new Promise<HTMLElement | null>((resolve) => {
        resolveMount = resolve;
      }),
  });
  const m2Row = h.box("m2")?.parentElement;
  h.box("m2")?.setAttribute("tabindex", "-1");
  h.box("m2")?.focus();
  expect(key(h.list, "ArrowUp")).toBe(true);
  // Virtualizer evicts m2 while scrolling to m1, dropping activeElement to body.
  m2Row?.remove();
  expect(document.activeElement).toBe(document.body);
  resolveMount(h.ensureMounted("m1"));
  await Promise.resolve();
  expect(document.activeElement).toBe(h.box("m1"));
});

it("returns false from selectNewestMessage when logical navigation has no selectable target", () => {
  const h = virtualFixture({ displayed: [], mountedIds: [] });
  expect(selectNewestMessage(h.list)).toBe(false);
});
