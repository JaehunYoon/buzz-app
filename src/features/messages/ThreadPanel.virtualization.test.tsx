// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimMedia, releaseMedia } from "../../shared/audio-playback";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createAgentLibrary } from "../agents/library";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { ThreadSnapshot } from "../relay/threads";
import { useMessageEditScope } from "./MessageEditScope";
import { selectNewestMessage } from "./message-selection";
import { ThreadPanel } from "./ThreadPanel";

const emptyTyping: never[] = [];
const emptyProfiles = new Map();
const emptyPinned: never[] = [];

vi.mock("./TypingIndicator", () => ({
  TypingIndicator: () => null,
  useLiveConversationAgents: () => [],
}));

vi.mock("./use-reading", () => ({
  Reading: () => null,
  readingPositioned: () => {},
}));

vi.mock("../relay/react", () => {
  const profiles = new Map();
  return { useProfileGeneration: () => 0, useRowProfiles: () => profiles };
});

// Keep MessageRow, MessageListOverlay, row disclosures, MessageSelection, and
// ThreadVirtualList completely real; only replace MessageComposer with a minimal
// editable input wired into the real MessageEditScope.
vi.mock("./MessageComposer", () => ({
  MessageComposer: () => {
    const scope = useMessageEditScope();
    return (
      <section aria-label="Composer">
        <textarea
          aria-label="Reply"
          ref={(node) => {
            if (scope) scope.input.current = node;
          }}
        />
      </section>
    );
  },
}));

const VIEWPORT_HEIGHT = 600;
const LIST_WIDTH = 520;
const HEADER_HEIGHT = 120;
const ITEM_HEIGHT = 80;

type PaneGeometry = {
  scrollTop: number;
};

const paneGeometry = new WeakMap<HTMLElement, PaneGeometry>();

function listHeight(pane: HTMLElement): number {
  const list = pane.querySelector<HTMLElement>("ol[data-total-top-level]");
  return Number.parseFloat(list?.style.height ?? "") || 0;
}

function paneScrollHeight(pane: HTMLElement): number {
  return HEADER_HEIGHT + listHeight(pane);
}

function installVirtualLayoutMocks() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );

  const clientHeightDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  const clientWidthDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  const scrollHeightDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollHeight",
  );
  const scrollTopDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollTop",
  );
  const origScrollTo = HTMLElement.prototype.scrollTo;

  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-message-scroller")) return VIEWPORT_HEIGHT;
      return clientHeightDesc?.get?.call(this) ?? 0;
    },
  );

  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      if (
        this.hasAttribute("data-message-scroller") ||
        this.hasAttribute("data-total-top-level")
      ) {
        return LIST_WIDTH;
      }
      return clientWidthDesc?.get?.call(this) ?? 0;
    },
  );

  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-message-scroller")) {
        return paneScrollHeight(this);
      }
      return scrollHeightDesc?.get?.call(this) ?? 0;
    },
  );

  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-message-scroller")) {
        return scrollTopDesc?.get?.call(this) ?? 0;
      }
      const state = paneGeometry.get(this) ?? { scrollTop: 0 };
      const max = Math.max(0, paneScrollHeight(this) - VIEWPORT_HEIGHT);
      state.scrollTop = Math.max(0, Math.min(state.scrollTop, max));
      paneGeometry.set(this, state);
      return state.scrollTop;
    },
    set(this: HTMLElement, value: number) {
      if (!this.hasAttribute("data-message-scroller")) {
        scrollTopDesc?.set?.call(this, value);
        return;
      }
      const state = paneGeometry.get(this) ?? { scrollTop: 0 };
      const max = Math.max(0, paneScrollHeight(this) - VIEWPORT_HEIGHT);
      state.scrollTop = Math.max(0, Math.min(value, max));
      paneGeometry.set(this, state);
    },
  });

  HTMLElement.prototype.scrollTo = vi.fn(function (
    this: HTMLElement,
    options?: ScrollToOptions | number,
    y?: number,
  ) {
    if (typeof options === "number") {
      if (typeof y === "number") this.scrollTop = y;
      return;
    }
    if (options?.top !== undefined && options.behavior !== "smooth") {
      this.scrollTop = options.top;
    }
  });

  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-message-scroller")) {
        return new DOMRect(0, 0, LIST_WIDTH, VIEWPORT_HEIGHT);
      }
      const pane = this.closest<HTMLElement>("[data-message-scroller]");
      if (!pane) return new DOMRect(0, 0, 0, 0);
      const scrollTop = pane.scrollTop;
      if (this.hasAttribute("data-total-top-level")) {
        return new DOMRect(
          0,
          HEADER_HEIGHT - scrollTop,
          LIST_WIDTH,
          listHeight(pane),
        );
      }
      const owner = this.closest<HTMLElement>("li[data-owner]");
      if (owner) {
        const topOffset = Number.parseFloat(owner.style.top) || 0;
        return new DOMRect(
          0,
          HEADER_HEIGHT + topOffset - scrollTop,
          LIST_WIDTH,
          ITEM_HEIGHT,
        );
      }
      if (this.closest("[data-thread-root]")) {
        return new DOMRect(0, -scrollTop, LIST_WIDTH, HEADER_HEIGHT);
      }
      return new DOMRect(0, 0, LIST_WIDTH, 24);
    },
  );

  return () => {
    if (scrollTopDesc) {
      Object.defineProperty(HTMLElement.prototype, "scrollTop", scrollTopDesc);
    }
    HTMLElement.prototype.scrollTo = origScrollTo;
  };
}

let restoreLayout: (() => void) | undefined;

afterEach(() => {
  cleanup();
  restoreLayout?.();
  restoreLayout = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const authorA = "a".repeat(64);
const viewerKey = "b".repeat(64);

function makeMessage(
  id: string,
  overrides: Partial<ChannelMessage> = {},
): ChannelMessage {
  return {
    id,
    channelId: "channel-1",
    authorId: authorA,
    content: `Message ${id}`,
    createdAt: 100,
    createdAtMs: 100_000,
    mentions: [],
    attachments: [],
    reactions: [],
    participants: [],
    replyCount: 0,
    ...overrides,
  };
}

function makeReplies(rootId: string, count: number): ChannelMessage[] {
  return Array.from({ length: count }, (_, index) =>
    makeMessage(`reply-${index}`, {
      content: `Reply body ${index}`,
      createdAt: 200 + index,
      createdAtMs: (200 + index) * 1000,
      threadRootId: rootId,
      replyParentId: rootId,
    }),
  );
}

function createThreadHarness(options: {
  root?: ChannelMessage | undefined;
  replies: ChannelMessage[];
  snapshotPatch?: Partial<ThreadSnapshot>;
}) {
  const root =
    "root" in options
      ? options.root
      : makeMessage("root-id", { content: "Root message", createdAt: 100 });
  let snapshot: ThreadSnapshot = {
    root,
    replies: options.replies,
    status: "ready",
    error: undefined,
    canLoadMore: false,
    limited: false,
    direction: "older",
    ...options.snapshotPatch,
  };
  const listeners = new Set<() => void>();
  const loadMore = vi.fn(async () => {});
  const refresh = vi.fn(async () => {});
  const report = vi.fn(async () => {});

  const makeView = () => ({
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    loadMore,
    dispose: vi.fn(),
  });

  const session = {
    scope: "test-scope",
    viewer: viewerKey,
    thread: vi.fn(() => makeView()),
    channels: {
      subscribe: () => () => {},
      snapshot: () => [],
      pins: {
        subscribe: () => () => {},
        snapshot: () => emptyPinned,
      },
      preferences: {
        subscribe: () => () => {},
        snapshot: () => ({}),
      },
    },
    profiles: {
      ensure: async () => {},
      subscribe: () => () => {},
      snapshot: () => emptyProfiles,
    },
    typing: { subscribe: () => () => {}, snapshot: () => emptyTyping },
    agentChoices: createAgentLibrary(undefined).queries,
    messages: {
      retry: vi.fn(),
      report,
    },
    media: () => undefined,
    unread: {
      subscribe: () => () => {},
      subscribeSync: () => () => {},
      following: () => false,
      snapshot: () => undefined,
      attention: () => ({ unread: false }),
      threadReadThrough: () => -1,
    },
  } as unknown as RelaySession;

  const update = (patch: Partial<ThreadSnapshot>) => {
    act(() => {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    });
  };

  const scrollPane = (pane: HTMLElement, nextTop: number) => {
    act(() => {
      pane.scrollTop = nextTop;
      fireEvent.scroll(pane);
    });
  };

  return {
    root,
    session,
    loadMore,
    refresh,
    report,
    update,
    scrollPane,
  };
}

describe("ThreadPanel virtualization contracts", () => {
  it("mounts only a bounded window on a large thread, exposes truthful ARIA, and keeps older-page errors above the reply list", () => {
    restoreLayout = installVirtualLayoutMocks();
    const replies = makeReplies("root-id", 160);
    const h = createThreadHarness({
      replies,
      snapshotPatch: { canLoadMore: true },
    });

    render(
      <ToastProvider>
        <ThreadPanel
          session={h.session}
          scope="test-scope"
          channelName="General"
          channelId="channel-1"
          messageId="root-id"
          close={() => {}}
          onOpenLink={() => false}
        />
      </ToastProvider>,
    );

    const pane = screen.getByRole("region", { name: "Thread messages" });
    const list = within(pane).getByRole("list");

    // Starts following the bottom: bounded DOM, newest mounted, oldest unmounted.
    const bottomItems = list.querySelectorAll<HTMLElement>(":scope > li");
    expect(bottomItems.length).toBeGreaterThan(0);
    expect(bottomItems.length).toBeLessThan(45);
    expect(pane.querySelector('[data-message-id="reply-159"]')).not.toBeNull();
    expect(pane.querySelector('[data-message-id="reply-0"]')).toBeNull();

    // Every virtualized top-level item reports aria-setsize="-1" and omits aria-posinset.
    for (const item of bottomItems) {
      expect(item).toHaveAttribute("aria-setsize", "-1");
      expect(item).not.toHaveAttribute("aria-posinset");
    }

    // Scroll to the top: window swaps to oldest replies while staying bounded.
    h.scrollPane(pane, 0);
    const topItems = list.querySelectorAll<HTMLElement>(":scope > li");
    expect(topItems.length).toBeGreaterThan(0);
    expect(topItems.length).toBeLessThan(45);
    expect(pane.querySelector('[data-message-id="reply-0"]')).not.toBeNull();
    expect(pane.querySelector('[data-message-id="reply-159"]')).toBeNull();

    // Older-page error sits above <ol>, keeping <ol> strictly 1:1 with top-level replies.
    h.update({ status: "error", readKind: "older", error: "network offline" });
    const alert = within(pane).getByRole("alert");
    expect(alert).toHaveTextContent("network offline");
    expect(list.contains(alert)).toBe(false);
    expect(
      alert.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    for (const child of Array.from(list.children)) {
      expect(child.tagName).toBe("LI");
      expect(child.querySelector("[data-message-id]")).not.toBeNull();
    }
  });

  it("keeps a lifted Report dialog open when its originating reply scrolls offscreen and isolates sibling ThreadPanels", async () => {
    restoreLayout = installVirtualLayoutMocks();
    const user = userEvent.setup();
    const replies = makeReplies("root-id", 120);
    const h1 = createThreadHarness({ replies });
    const h2 = createThreadHarness({ replies });

    render(
      <ToastProvider>
        <div data-testid="panel-1">
          <ThreadPanel
            session={h1.session}
            scope="test-scope"
            channelName="General"
            channelId="channel-1"
            messageId="root-id"
            close={() => {}}
            onOpenLink={() => false}
          />
        </div>
        <div data-testid="panel-2">
          <ThreadPanel
            session={h2.session}
            scope="test-scope"
            channelName="General"
            channelId="channel-1"
            messageId="root-id"
            close={() => {}}
            onOpenLink={() => false}
          />
        </div>
      </ToastProvider>,
    );

    const panel1 = screen.getByTestId("panel-1");
    const panel2 = screen.getByTestId("panel-2");
    const pane1 = within(panel1).getByRole("region", {
      name: "Thread messages",
    });
    const pane2 = within(panel2).getByRole("region", {
      name: "Thread messages",
    });

    const targetRow = pane1.querySelector<HTMLElement>(
      '[data-message-id="reply-119"]',
    );
    expect(targetRow).not.toBeNull();

    // Open Report dialog from Panel 1's reply-119.
    await user.click(
      within(targetRow as HTMLElement).getByRole("button", {
        name: "More message actions",
      }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Report" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeVisible();
    // Only one dialog opens; Panel 2 remains unaffected and still has its own rows.
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(pane2.querySelector('[data-message-id="reply-119"]')).not.toBeNull();

    // Scroll Panel 1 all the way to the top so reply-119 unmounts.
    h1.scrollPane(pane1, 0);
    expect(pane1.querySelector('[data-message-id="reply-119"]')).toBeNull();

    // Lifted dialog stays open across row eviction.
    expect(screen.getByRole("dialog")).toBe(dialog);

    // Closing while the trigger row is offscreen returns focus cleanly to Panel 1's scroller.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(pane1));
  });

  it("preserves lifted row disclosure expansion across offscreen unmount and remount", () => {
    restoreLayout = installVirtualLayoutMocks();
    const replies = makeReplies("root-id", 120);
    replies[118] = makeMessage("reply-118", {
      content: "Expanded relayed detail body",
      createdAt: 318,
      createdAtMs: 318_000,
      threadRootId: "root-id",
      replyParentId: "root-id",
      relayedFrom: { agent: "helper", verified: true },
    });
    const h = createThreadHarness({ replies });

    render(
      <ToastProvider>
        <ThreadPanel
          session={h.session}
          scope="test-scope"
          channelName="General"
          channelId="channel-1"
          messageId="root-id"
          close={() => {}}
          onOpenLink={() => false}
        />
      </ToastProvider>,
    );

    const pane = screen.getByRole("region", { name: "Thread messages" });
    const rowBefore = pane.querySelector<HTMLElement>(
      '[data-message-id="reply-118"]',
    );
    expect(rowBefore).not.toBeNull();

    const expandButton = within(rowBefore as HTMLElement).getByRole("button", {
      expanded: false,
    });
    fireEvent.click(expandButton);
    expect(
      within(rowBefore as HTMLElement).getByRole("button", { expanded: true }),
    ).toBeVisible();

    // Scroll to the top so reply-118 completely unmounts from the DOM.
    h.scrollPane(pane, 0);
    expect(pane.querySelector('[data-message-id="reply-118"]')).toBeNull();

    // Scroll back to the bottom so reply-118 remounts with its expanded state preserved.
    h.scrollPane(pane, pane.scrollHeight);
    const rowAfter = pane.querySelector<HTMLElement>(
      '[data-message-id="reply-118"]',
    );
    expect(rowAfter).not.toBeNull();
    expect(
      within(rowAfter as HTMLElement).getByRole("button", { expanded: true }),
    ).toBeVisible();
  });

  it("keeps the single active media owner mounted offscreen and releases it immediately on stop", () => {
    restoreLayout = installVirtualLayoutMocks();
    const replies = makeReplies("root-id", 120);
    const h = createThreadHarness({ replies });

    render(
      <ToastProvider>
        <ThreadPanel
          session={h.session}
          scope="test-scope"
          channelName="General"
          channelId="channel-1"
          messageId="root-id"
          close={() => {}}
          onOpenLink={() => false}
        />
      </ToastProvider>,
    );

    const pane = screen.getByRole("region", { name: "Thread messages" });
    expect(pane.querySelector('[data-message-id="reply-118"]')).not.toBeNull();
    expect(pane.querySelector('[data-message-id="reply-117"]')).not.toBeNull();

    const audio = document.createElement("audio");
    act(() => {
      claimMedia(audio, () => {}, { messageId: "reply-118" });
    });

    try {
      // Scrolling to the top unmounts neighbors but keeps the active media row mounted.
      h.scrollPane(pane, 0);
      expect(
        pane.querySelector('[data-message-id="reply-118"]'),
      ).not.toBeNull();
      expect(pane.querySelector('[data-message-id="reply-117"]')).toBeNull();

      // Releasing playback immediately unmounts the offscreen row.
      act(() => {
        releaseMedia(audio);
      });
      expect(pane.querySelector('[data-message-id="reply-118"]')).toBeNull();
    } finally {
      releaseMedia(audio);
    }
  });

  it("keeps a single focused reply mounted offscreen and unmounts it immediately on blur", () => {
    restoreLayout = installVirtualLayoutMocks();
    const replies = makeReplies("root-id", 120);
    const h = createThreadHarness({ replies });

    render(
      <ToastProvider>
        <ThreadPanel
          session={h.session}
          scope="test-scope"
          channelName="General"
          channelId="channel-1"
          messageId="root-id"
          close={() => {}}
          onOpenLink={() => false}
        />
      </ToastProvider>,
    );

    const pane = screen.getByRole("region", { name: "Thread messages" });
    const focusedRow = pane.querySelector<HTMLElement>(
      '[data-message-id="reply-118"]',
    );
    expect(focusedRow).not.toBeNull();
    const trigger = within(focusedRow as HTMLElement).getByRole("button", {
      name: "More message actions",
    });
    act(() => {
      trigger.focus();
    });
    expect(trigger).toHaveFocus();

    // Scrolling to the top keeps only the focused row mounted offscreen.
    h.scrollPane(pane, 0);
    expect(pane.querySelector('[data-message-id="reply-118"]')).not.toBeNull();
    expect(pane.querySelector('[data-message-id="reply-117"]')).toBeNull();

    // Moving focus away immediately releases the offscreen row.
    act(() => {
      pane.focus();
    });
    expect(pane.querySelector('[data-message-id="reply-118"]')).toBeNull();
  });

  it("shows root plus loading feedback when initial replies are waiting orphans, then attaches them when their parent arrives", () => {
    vi.useFakeTimers();
    try {
      restoreLayout = installVirtualLayoutMocks();
      const orphan = makeMessage("orphan-child", {
        content: "Waiting nested reply",
        createdAt: 210,
        createdAtMs: 210_000,
        threadRootId: "root-id",
        replyParentId: "missing-parent",
      });
      const parent = makeMessage("missing-parent", {
        content: "Loaded parent reply",
        createdAt: 205,
        createdAtMs: 205_000,
        threadRootId: "root-id",
        replyParentId: "root-id",
      });

      const h = createThreadHarness({
        replies: [orphan],
        snapshotPatch: { seeking: true, canLoadMore: true },
      });

      render(
        <ToastProvider>
          <ThreadPanel
            session={h.session}
            scope="test-scope"
            channelName="General"
            channelId="channel-1"
            messageId="root-id"
            close={() => {}}
            onOpenLink={() => false}
          />
        </ToastProvider>,
      );

      // Root is visible, orphan stays hidden, and delayed loading feedback appears.
      expect(screen.getByText("Root message")).toBeVisible();
      expect(screen.queryByText("Waiting nested reply")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByText("Loading replies…")).toBeVisible();

      // Settling without the parent keeps the orphan hidden and clears loading.
      h.update({ seeking: undefined, canLoadMore: false });
      expect(screen.queryByText("Waiting nested reply")).toBeNull();
      expect(screen.queryByText("Loading replies…")).toBeNull();

      // Once the parent arrives, it mounts at top level and its branch holds the child.
      h.update({ replies: [parent, orphan] });
      expect(screen.getByText("Loaded parent reply")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "View 1 reply" }));
      expect(screen.getByText("Waiting nested reply")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("mounts and focuses offscreen replies on ArrowUp from empty composer and logical keyboard stepping", () => {
    restoreLayout = installVirtualLayoutMocks();
    const replies = makeReplies("root-id", 120);
    const h = createThreadHarness({ replies });

    render(
      <ToastProvider>
        <ThreadPanel
          session={h.session}
          scope="test-scope"
          channelName="General"
          channelId="channel-1"
          messageId="root-id"
          close={() => {}}
          onOpenLink={() => false}
        />
      </ToastProvider>,
    );

    const pane = screen.getByRole("region", { name: "Thread messages" });

    // Scroll to the top so the newest replies are unmounted.
    h.scrollPane(pane, 0);
    expect(pane.querySelector('[data-message-id="reply-119"]')).toBeNull();
    expect(pane.querySelector('[data-message-id="reply-118"]')).toBeNull();

    // Selecting the newest message (empty-composer ArrowUp path) mounts and focuses reply-119.
    act(() => {
      expect(selectNewestMessage(pane)).toBe(true);
    });
    const newestRow = pane.querySelector<HTMLElement>(
      '[data-message-id="reply-119"]',
    );
    expect(newestRow).not.toBeNull();
    expect(newestRow?.contains(document.activeElement)).toBe(true);

    // ArrowUp steps logically to reply-118.
    act(() => {
      fireEvent.keyDown(document.activeElement as HTMLElement, {
        key: "ArrowUp",
      });
    });
    const prevRow = pane.querySelector<HTMLElement>(
      '[data-message-id="reply-118"]',
    );
    expect(prevRow).not.toBeNull();
    expect(prevRow?.contains(document.activeElement)).toBe(true);

    // Scroll far away so reply-117 unmounts while reply-118 stays focused, then step ArrowUp.
    h.scrollPane(pane, 0);
    expect(pane.querySelector('[data-message-id="reply-117"]')).toBeNull();
    act(() => {
      fireEvent.keyDown(document.activeElement as HTMLElement, {
        key: "ArrowUp",
      });
    });
    const mountedPrev = pane.querySelector<HTMLElement>(
      '[data-message-id="reply-117"]',
    );
    expect(mountedPrev).not.toBeNull();
    expect(mountedPrev?.contains(document.activeElement)).toBe(true);

    // ArrowDown steps back forward to reply-118.
    act(() => {
      fireEvent.keyDown(document.activeElement as HTMLElement, {
        key: "ArrowDown",
      });
    });
    expect(
      pane
        .querySelector('[data-message-id="reply-118"]')
        ?.contains(document.activeElement),
    ).toBe(true);
  });

  it("reveals a tall auto-opened details message from its top even when reopening hits a cached height", () => {
    restoreLayout = installVirtualLayoutMocks();
    const tallDetailsHeight = 900;
    const rectSpy = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    const baseImpl = rectSpy.getMockImplementation();
    rectSpy.mockImplementation(function (this: HTMLElement) {
      const owner = this.closest<HTMLElement>("li[data-owner]");
      if (owner?.dataset.owner === "details-reply") {
        const pane = this.closest<HTMLElement>("[data-message-scroller]");
        const scrollTop = pane?.scrollTop ?? 0;
        const topOffset = Number.parseFloat(owner.style.top) || 0;
        return new DOMRect(
          0,
          HEADER_HEIGHT + topOffset - scrollTop,
          LIST_WIDTH,
          tallDetailsHeight,
        );
      }
      return baseImpl ? baseImpl.call(this) : new DOMRect(0, 0, 0, 0);
    });

    const agentKey = "c".repeat(64);
    const replies = [
      ...makeReplies("root-id", 10),
      makeMessage("details-reply", {
        authorId: agentKey,
        agentEnvelope: true,
        audience: "details",
        content: "Summary heading\n\nDetailed report body.",
        createdAt: 500,
        createdAtMs: 500_000,
        threadRootId: "root-id",
        replyParentId: "root-id",
      }),
    ];
    const h = createThreadHarness({ replies });
    Object.assign(h.session.profiles, {
      owner: (pubkey: string) => (pubkey === agentKey ? viewerKey : undefined),
    });

    const first = render(
      <ToastProvider>
        <ThreadPanel
          session={h.session}
          scope="test-scope"
          channelName="General"
          channelId="channel-1"
          messageId="root-id"
          close={() => {}}
          onOpenLink={() => false}
        />
      </ToastProvider>,
    );
    const firstPane = screen.getByRole("region", { name: "Thread messages" });
    const firstRow = firstPane.querySelector<HTMLElement>(
      '[data-message-id="details-reply"]',
    );
    expect(firstRow).not.toBeNull();
    expect(firstRow?.getBoundingClientRect().top).toBe(0);
    // Unmount saves the settled 900px height in the shared reopen cache.
    first.unmount();

    // Reopen the same thread: cached height matches measured height exactly.
    render(
      <ToastProvider>
        <ThreadPanel
          session={h.session}
          scope="test-scope"
          channelName="General"
          channelId="channel-1"
          messageId="root-id"
          close={() => {}}
          onOpenLink={() => false}
        />
      </ToastProvider>,
    );
    const reopenedPane = screen.getByRole("region", {
      name: "Thread messages",
    });
    const reopenedRow = reopenedPane.querySelector<HTMLElement>(
      '[data-message-id="details-reply"]',
    );
    expect(reopenedRow).not.toBeNull();
    expect(reopenedRow?.getBoundingClientRect().top).toBe(0);
    expect(reopenedPane.scrollTop).toBeLessThan(
      reopenedPane.scrollHeight - VIEWPORT_HEIGHT,
    );
  });
});
