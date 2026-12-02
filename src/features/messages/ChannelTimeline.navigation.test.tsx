// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  StrictMode,
  type ComponentType,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createRelaySession } from "../relay/session";
import type { ChannelMessage, ChannelWindow } from "../relay/contracts";
import { keypair, scriptedTransport } from "../relay/testing";
import { ChannelTimeline } from "./ChannelTimeline";
import { MessageEditScope, useMessageEditScope } from "./MessageEditScope";
import { selectedMessage, selectNewestMessage } from "./message-selection";
import { lastEditableMessage } from "./useMessageEdit";

// Virtualizer boundary: renders only indices inside the simulated viewport
// plus `keepMounted`, and scrolls asynchronously on `scrollToIndex` so logical
// navigation exercises real async mounting through ChannelTimeline.
const virtualView = vi.hoisted(() => ({
  setVisible: undefined as
    | ((next: ReadonlySet<number> | undefined) => void)
    | undefined,
  mountedIndices: undefined as ReadonlySet<number> | undefined,
}));

vi.mock("virtua", async () => {
  const { Children, forwardRef, useEffect, useImperativeHandle, useState } =
    await import("react");
  return {
    Virtualizer: forwardRef(function Virtualizer(
      {
        children,
        data = [],
        keepMounted = [],
        item: Item = "li",
      }: {
        children: ReactNode | ((row: unknown, index: number) => ReactNode);
        data?: readonly unknown[];
        keepMounted?: readonly number[];
        item?:
          | "li"
          | ComponentType<{
              style: CSSProperties;
              index: number;
              children: ReactNode;
            }>;
      },
      ref,
    ) {
      const [visible, setVisible] = useState<ReadonlySet<number> | undefined>(
        () => virtualView.mountedIndices,
      );
      useEffect(() => {
        virtualView.setVisible = (next) => {
          virtualView.mountedIndices = next;
          setVisible(next);
        };
        return () => {
          virtualView.setVisible = undefined;
        };
      }, []);
      useImperativeHandle(
        ref,
        () => ({
          cache: undefined,
          findItemIndex: () => 0,
          getItemOffset: () => 0,
          getItemSize: () => 60,
          scrollOffset: 0,
          scrollSize: data.length * 60,
          viewportSize: 600,
          scrollTo() {},
          scrollToIndex(index: number) {
            // Only narrow the mounted slice when the test is simulating a
            // virtualized viewport; initial bottom-landing leaves all mounted.
            if (virtualView.mountedIndices === undefined) return;
            queueMicrotask(() => {
              const next = new Set([index]);
              virtualView.mountedIndices = next;
              setVisible(next);
            });
          },
        }),
        [data.length],
      );
      const rendered = Children.toArray(
        typeof children === "function" ? data.map(children) : children,
      );
      return (
        <ol>
          {rendered.map((child, index) => {
            if (visible && !visible.has(index) && !keepMounted.includes(index))
              return null;
            const key = (child as ReactElement).key ?? index;
            if (typeof Item === "string") {
              return <li key={key}>{child}</li>;
            }
            return (
              <Item key={key} style={{}} index={index}>
                {child}
              </Item>
            );
          })}
        </ol>
      );
    }),
  };
});

const viewer = keypair();
const other = keypair();
const agent = keypair();
const relay = keypair();
const owners: { dispose(): void }[] = [];

beforeEach(() => {
  virtualView.setVisible = undefined;
  virtualView.mountedIndices = undefined;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function row(
  id: string,
  content: string,
  createdAt: number,
  extra: Partial<ChannelMessage> = {},
): ChannelMessage {
  return {
    id,
    channelId: "c",
    authorId: other.pubkey,
    content,
    createdAt,
    mentions: [],
    participants: [],
    attachments: [],
    reactions: [],
    replyCount: 0,
    ...extra,
  };
}

function ComposerHarness({
  rows,
  session,
  onEdit,
}: {
  rows: readonly ChannelMessage[];
  session: ReturnType<typeof createRelaySession>["session"];
  onEdit: (target: ChannelMessage) => void;
}) {
  const editScope = useMessageEditScope();
  if (editScope) editScope.current = onEdit;
  return (
    <textarea
      aria-label="Message composer"
      ref={(input) => {
        if (editScope) editScope.input.current = input;
      }}
      onKeyDown={(event) => {
        if (
          event.key === "ArrowUp" &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.defaultPrevented &&
          event.currentTarget.value === ""
        ) {
          if (selectNewestMessage(editScope?.list.current)) {
            event.preventDefault();
            return;
          }
          const editable = lastEditableMessage(session, rows);
          if (editable) {
            event.preventDefault();
            onEdit(editable);
          }
        }
      }}
    />
  );
}

async function mountTimeline(rows: readonly ChannelMessage[]) {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession(wire.transport, {
    outboxStorage: { load: () => [], save() {} },
  });
  owners.push(owner);
  const onEdit = vi.fn();
  const window: ChannelWindow = {
    channelId: "c",
    status: "ready",
    freshness: "verified",
    rows,
    hasMore: false,
    loadingOlder: false,
    error: undefined,
  };
  const view = render(
    <StrictMode>
      <ToastProvider>
        <MessageEditScope>
          <ChannelTimeline
            channelId="c"
            scope="viewer"
            viewer={viewer.pubkey}
            queries={owner.session}
            window={window}
            onOpenLink={() => false}
          />
          <ComposerHarness
            rows={rows}
            session={owner.session}
            onEdit={onEdit}
          />
        </MessageEditScope>
      </ToastProvider>
    </StrictMode>,
  );
  // Let ChannelTimeline's opening positioning frame settle before simulating scroll.
  await act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
  const scroller = screen.getByRole("region", {
    name: "Channel message history",
  });
  const composer = screen.getByLabelText("Message composer");
  const setMountedIndices = (indices: readonly number[]) => {
    act(() => {
      virtualView.setVisible?.(new Set(indices));
    });
  };
  const focusMessageBox = (id: string) => {
    const box = scroller.querySelector<HTMLElement>(
      `[data-message-id="${id}"] > [data-layout]`,
    );
    if (!box) throw new Error(`Expected mounted message box for ${id}`);
    box.tabIndex = -1;
    box.focus();
  };
  return {
    view,
    scroller,
    composer,
    onEdit,
    setMountedIndices,
    focusMessageBox,
  };
}

it("mounts and focuses the newest logical channel message on empty-composer ArrowUp when scrolled far up without falling through to edit", async () => {
  const m1 = row("m1", "My earlier message", 100, { authorId: viewer.pubkey });
  const m2 = row("m2", "Second", 200);
  const m3 = row("m3", "Third", 300);
  const m4 = row("m4", "Fourth", 400);
  const m5 = row("m5", "Newest message", 500);
  const { scroller, composer, onEdit, setMountedIndices } = await mountTimeline(
    [m1, m2, m3, m4, m5],
  );

  expect(scroller).toHaveAttribute("data-message-scroller");
  const items = scroller.querySelectorAll("ol > li");
  expect(items.length).toBeGreaterThan(0);
  for (const item of items) {
    expect(item).toHaveAttribute("aria-setsize", "-1");
    expect(item).not.toHaveAttribute("aria-posinset");
  }

  // Simulate scrolling far above the bottom: only m1 is mounted; m5 is offscreen.
  setMountedIndices([0]);
  expect(scroller.querySelector('[data-message-id="m5"]')).toBeNull();

  composer.focus();
  fireEvent.keyDown(composer, { key: "ArrowUp" });

  // Returning true synchronously prevents falling through to edit m1.
  expect(onEdit).not.toHaveBeenCalled();

  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m5"));
  expect(onEdit).not.toHaveBeenCalled();
  expect(
    document.activeElement?.closest<HTMLElement>("[data-message-id]")?.dataset
      .messageId,
  ).toBe("m5");

  // ArrowDown past the newest message returns focus to the composer.
  fireEvent.keyDown(scroller, { key: "ArrowDown" });
  expect(document.activeElement).toBe(composer);
});

it("steps cleanly in logical display order across offscreen rows without teleporting to a mounted DOM neighbor, skipping membership notices and folded activity", async () => {
  const m1 = row("m1", "First", 100);
  const m2 = row("m2", "Second", 200);
  const joined = row("joined", "", 250, {
    membership: {
      type: "member_joined",
      actor: viewer.pubkey,
      target: other.pubkey,
    },
  });
  const m3 = row("m3", "Third", 300);
  const folded = row("a1", "Background agent step", 350, {
    authorId: agent.pubkey,
    audience: "agents",
  });
  const m4 = row("m4", "Fourth", 400);
  const m5 = row("m5", "Fifth", 500);

  const { scroller, composer, setMountedIndices, focusMessageBox } =
    await mountTimeline([m1, m2, joined, m3, folded, m4, m5]);

  // Mount only m1 (index 0) and m4 (index 5): m2, m3, and m5 are unmounted.
  setMountedIndices([0, 5]);
  expect(scroller.querySelector('[data-message-id="m1"]')).not.toBeNull();
  expect(scroller.querySelector('[data-message-id="m3"]')).toBeNull();
  expect(scroller.querySelector('[data-message-id="m4"]')).not.toBeNull();
  expect(scroller.querySelector('[data-message-id="m5"]')).toBeNull();

  focusMessageBox("m4");
  expect(selectedMessage()?.row.id).toBe("m4");

  // ArrowUp from m4 skips folded activity and mounts m3 instead of teleporting to DOM neighbor m1.
  fireEvent.keyDown(scroller, { key: "ArrowUp" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m3"));

  // ArrowUp from m3 skips the membership notice and mounts m2.
  fireEvent.keyDown(scroller, { key: "ArrowUp" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m2"));

  // ArrowUp from m2 mounts m1; ArrowUp at oldest stays native without moving focus.
  fireEvent.keyDown(scroller, { key: "ArrowUp" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m1"));
  const atOldest = new KeyboardEvent("keydown", {
    key: "ArrowUp",
    bubbles: true,
    cancelable: true,
  });
  scroller.dispatchEvent(atOldest);
  expect(atOldest.defaultPrevented).toBe(false);
  expect(selectedMessage()?.row.id).toBe("m1");

  // ArrowDown steps forward across unmounted gaps all the way to m5, then back to composer.
  fireEvent.keyDown(scroller, { key: "ArrowDown" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m2"));
  fireEvent.keyDown(scroller, { key: "ArrowDown" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m3"));
  fireEvent.keyDown(scroller, { key: "ArrowDown" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m4"));
  fireEvent.keyDown(scroller, { key: "ArrowDown" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m5"));
  fireEvent.keyDown(scroller, { key: "ArrowDown" });
  expect(document.activeElement).toBe(composer);
});

it("mounts and steps through offscreen expanded activity messages via their disclosure owner, and selects the newest visible message when trailing activity is folded", async () => {
  const user = userEvent.setup();
  const m1 = row("m1", "Prompt", 100, { authorId: viewer.pubkey });
  const a1 = row("a1", "Step one", 200, {
    authorId: agent.pubkey,
    audience: "agents",
  });
  const a2 = row("a2", "Step two", 210, {
    authorId: agent.pubkey,
    audience: "agents",
  });
  const m2 = row("m2", "Final answer", 300);

  const { scroller, onEdit, setMountedIndices, focusMessageBox } =
    await mountTimeline([m1, a1, a2, m2]);

  // Expand the activity group while visible, then scroll it offscreen leaving only m2 mounted.
  const disclosure = screen.getByRole("button", {
    name: /^Show activity history:/,
  });
  await user.click(disclosure);
  expect(scroller.querySelector('[data-message-id="a2"]')).not.toBeNull();

  // Move focus to m2 before scrolling the expanded group offscreen so the
  // disclosure button is no longer focus-pinned in keptIndices.
  focusMessageBox("m2");
  expect(selectedMessage()?.row.id).toBe("m2");
  setMountedIndices([3]);
  expect(scroller.querySelector('[data-message-id="a2"]')).toBeNull();

  // ArrowUp mounts the expanded group via its owner index (a1) and focuses a2, then steps to a1 and m1.
  fireEvent.keyDown(scroller, { key: "ArrowUp" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("a2"));
  fireEvent.keyDown(scroller, { key: "ArrowUp" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("a1"));
  fireEvent.keyDown(scroller, { key: "ArrowUp" });
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m1"));

  // Also verify trailing folded activity never blocks empty-composer ArrowUp from reaching the newest visible message.
  cleanup();
  const trailing = await mountTimeline([m1, a1, a2]);
  trailing.setMountedIndices([2]);
  expect(trailing.scroller.querySelector('[data-message-id="m1"]')).toBeNull();
  trailing.composer.focus();
  fireEvent.keyDown(trailing.composer, { key: "ArrowUp" });
  expect(trailing.onEdit).not.toHaveBeenCalled();
  expect(onEdit).not.toHaveBeenCalled();
  await waitFor(() => expect(selectedMessage()?.row.id).toBe("m1"));
});
