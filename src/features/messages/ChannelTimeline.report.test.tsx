// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, type ReactElement, type ReactNode } from "react";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createRelaySession } from "../relay/session";
import type { LiveCallbacks } from "../relay/live";
import type { RelayEvent } from "../relay/events";
import {
  keypair,
  message,
  roster,
  completeHeads,
  flush,
  scriptedTransport,
  signed,
} from "../relay/testing";
import { ThreadPanel } from "./ThreadPanel";
import { ChannelTimeline } from "./ChannelTimeline";
import { ReportMessageProvider } from "./ReportMessageDialog";

// Virtualizer boundary: render only "visible" indices plus `keepMounted`,
// as Virtua does for rows scrolled out of its buffer. Layout is browser-tested.
const view = vi.hoisted(() => ({
  visible: undefined as ReadonlySet<number> | undefined,
}));
vi.mock("virtua", async () => {
  const { Children, forwardRef, useImperativeHandle } = await import("react");
  return {
    Virtualizer: forwardRef(function Virtualizer(
      {
        children,
        data = [],
        keepMounted = [],
      }: {
        children: ReactNode | ((row: unknown, index: number) => ReactNode);
        data?: readonly unknown[];
        keepMounted?: readonly number[];
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        cache: undefined,
        findItemIndex: () => 0,
        getItemOffset: () => 0,
        scrollOffset: 0,
        scrollSize: 0,
        viewportSize: 0,
        scrollTo() {},
        scrollToIndex() {},
      }));
      return (
        <ol>
          {Children.toArray(
            typeof children === "function" ? data.map(children) : children,
          ).map((child, index) =>
            !view.visible ||
            view.visible.has(index) ||
            keepMounted.includes(index) ? (
              <li key={(child as ReactElement).key}>{child}</li>
            ) : null,
          )}
        </ol>
      );
    }),
  };
});

const viewer = keypair(),
  other = keypair(),
  relay = keypair();
const owners: { dispose(): void }[] = [];
beforeEach(() => {
  view.visible = undefined;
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function mount(
  initial: RelayEvent[],
  threadRoot?: string,
) {
  let live: LiveCallbacks | undefined;
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, {
    scope: "https://relay.example",
  });
  const owner = createRelaySession(
    {
      ...wire.transport,
      ...(threadRoot ? { query: async () => initial } : {}),
      writer: {
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.ensure("c");
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), ...initial]);
  completeHeads(wire, relay, initial);
  await flush();
  const tree = () => (
    <StrictMode>
      <ToastProvider>
        <ReportMessageProvider>
        {threadRoot ? (
          <ThreadPanel
            session={owner.session}
            scope="viewer"
            channelName="C"
            channelId="c"
            messageId={threadRoot}
            onOpenLink={() => false}
          />
        ) : (
          <ChannelTimeline
            channelId="c"
            scope="viewer"
            queries={owner.session}
            window={owner.session.channels.window("c")}
            onOpenLink={() => false}
          />
        )}
        </ReportMessageProvider>
      </ToastProvider>
    </StrictMode>
  );
  render(tree());
}

async function menuItems(row: HTMLElement, open: "more" | "context") {
  const user = userEvent.setup();
  if (open === "more")
    await user.click(
      within(row).getByRole("button", { name: "More message actions" }),
    );
  else fireEvent.contextMenu(row);
  const menu = await screen.findByRole("menu");
  const names = within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent?.trim());
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return names;
}

it.each([
  ["timeline", "more"],
  ["timeline", "context"],
  ["thread", "more"],
  ["thread", "context"],
] as const)(
  "offers Report on a peer's message but not the viewer's own in the %s %s menu",
  async (host, open) => {
    const root = message(viewer, "c", "Root", 1);
    const reply = (author: typeof viewer, content: string, at: number) =>
      message(
        author,
        "c",
        content,
        at,
        host === "thread"
          ? [
              ["e", root.id, "", "root"],
              ["e", root.id, "", "reply"],
            ]
          : [],
      );
    const own = reply(viewer, "Mine", 2);
    const peer = reply(other, "Theirs", 3);
    await mount(
      [root, own, peer],
      host === "thread" ? root.id : undefined,
    );
    const row = (id: string) =>
      waitFor(() => {
        const found = document.querySelector<HTMLElement>(
          `[data-message-id="${id}"]`,
        );
        if (!found) throw new Error(`Missing row ${id}`);
        return found;
      });
    const ownItems = await menuItems(await row(own.id), open);
    expect(ownItems).toContain("Copy message");
    expect(ownItems).not.toContain("Report");
    expect(await menuItems(await row(peer.id), open)).toContain("Report");
    expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull();
  },
);

