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
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { Contribution } from "../../plugins/contributions";
import { ConversationPresentation } from "../conversation/ConversationPresentation";
import type {
  ConversationExtensions,
  MessageAction,
} from "../conversation/contracts";
import type { ChannelMessage } from "../relay/contracts";
import type { RelayEvent } from "../relay/events";
import type { LiveCallbacks } from "../relay/live";
import { createRelaySession, type RelaySession } from "../relay/session";
import {
  completeHeads,
  flush,
  keypair,
  message,
  roster,
  scriptedTransport,
  signed,
} from "../relay/testing";
import {
  MessageListOverlayProvider,
  MessageListOverlaySlot,
  resolveOverlayFinalFocus,
  useIsMessageReporting,
} from "./MessageListOverlay";
import { MessageRow } from "./MessageRow";

const viewer = keypair();
const other = keypair();
const relay = keypair();
const owners: { dispose(): void }[] = [];

const empty: never[] = [];
const none = { snapshot: () => empty, subscribe: () => () => {} };

function rect(top: number, bottom: number, left = 0, right = 400): DOMRect {
  return {
    top,
    bottom,
    left,
    right,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function createActionRegistry(initial: readonly Contribution<MessageAction>[]) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    reader: {
      snapshot: () => current,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    set(next: readonly Contribution<MessageAction>[]) {
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

async function createSessionWithRows(
  initialEvents: readonly RelayEvent[],
  publish: (event: RelayEvent) => Promise<void> = async () => {},
) {
  let live: LiveCallbacks | undefined;
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession(
    {
      ...wire.transport,
      media: (url) => `/api/relay/media?url=${encodeURIComponent(url)}`,
      writer: { sign: async (template) => signed(viewer, template), publish },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.ensure("c");
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), ...initialEvents]);
  completeHeads(wire, relay, [...initialEvents]);
  await flush();
  return {
    session: owner.session,
    rows: () => owner.session.channels.window("c").rows,
  };
}

afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("resolves overlay final focus to visible in-viewport trigger, else scroller, else false", () => {
  const scroller = document.createElement("section");
  scroller.tabIndex = 0;
  const trigger = document.createElement("button");
  scroller.append(trigger);
  document.body.append(scroller);

  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(100, 500));
  const triggerRect = vi
    .spyOn(trigger, "getBoundingClientRect")
    .mockReturnValue(rect(200, 232));

  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(trigger);

  // Scrolled above the viewport (overscan) must fall back to scroller without jolt-scrolling.
  triggerRect.mockReturnValue(rect(20, 60));
  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(scroller);

  // Disabled or hidden/inert triggers fall back to scroller.
  triggerRect.mockReturnValue(rect(200, 232));
  trigger.disabled = true;
  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(scroller);
  trigger.disabled = false;

  trigger.hidden = true;
  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(scroller);
  trigger.hidden = false;

  trigger.style.visibility = "hidden";
  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(scroller);
  trigger.style.visibility = "";

  // Disconnected trigger falls back to scroller.
  trigger.remove();
  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(scroller);

  // Unavailable scroller returns false.
  scroller.hidden = true;
  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(false);
  scroller.hidden = false;
  scroller.remove();
  expect(resolveOverlayFinalFocus(trigger, scroller)).toBe(false);
  expect(resolveOverlayFinalFocus(null, undefined)).toBe(false);
});

it("hosts a plugin MessageAction dialog in the list slot across row unmount, live edits, and retirement", async () => {
  const user = userEvent.setup();
  const baseEvent = message(other, "c", "Initial text", 1);
  const firstSession = await createSessionWithRows([baseEvent]);
  const secondSession = await createSessionWithRows([baseEvent]);
  const onOpenLink = vi.fn(() => true);
  const canOpenLink = vi.fn((target: string) => target.startsWith("plugin:"));

  const makeAction = (label: string): Contribution<MessageAction> => ({
    key: "test-plugin:remind",
    pluginId: "test-plugin",
    revision: "1",
    id: "remind",
    title: "Remind me",
    matches: () => true,
    component: ({ message: row, close, open, canOpen }) => (
      <Dialog
        open
        title={`${label}: ${row.content}`}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        actions={
          <button type="button" onClick={close}>
            Done
          </button>
        }
      >
        <p data-testid="live-content">{row.content}</p>
        <button
          type="button"
          disabled={!canOpen("plugin:test-plugin/card")}
          onClick={() => open("plugin:test-plugin/card")}
        >
          Open target
        </button>
      </Dialog>
    ),
  });

  const registry = createActionRegistry([makeAction("Reminder")]);
  const extensions: ConversationExtensions = {
    tools: none,
    inline: none,
    actions: registry.reader,
  };

  function Harness({
    rows,
    session,
    mounted,
  }: {
    rows: readonly ChannelMessage[];
    session: RelaySession;
    mounted: boolean;
  }) {
    const scroller = useRef<HTMLElement>(null);
    return (
      <ToastProvider>
        <MessageListOverlayProvider
          scroller={scroller}
          rows={rows}
          session={session}
          extensions={extensions}
          onOpenLink={onOpenLink}
          canOpenLink={canOpenLink}
        >
          <section
            ref={scroller}
            tabIndex={-1}
            aria-label="Test list"
            data-message-scroller
          >
            {mounted && rows[0] && (
              <MessageRow
                row={rows[0]}
                session={session}
                extensions={extensions}
                profile={undefined}
                media={() => undefined}
                onOpenLink={onOpenLink}
                canOpenLink={canOpenLink}
                day={false}
                retry={undefined}
              />
            )}
          </section>
          <MessageListOverlaySlot />
        </MessageListOverlayProvider>
      </ToastProvider>
    );
  }

  const initialRows = firstSession.rows();
  const view = render(
    <Harness rows={initialRows} session={firstSession.session} mounted />,
  );

  // Open the plugin action from the row menu.
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Remind me" }));
  await screen.findByRole("dialog", { name: "Reminder: Initial text" });

  // Evicting the originating row keeps the lifted dialog open.
  view.rerender(
    <Harness
      rows={initialRows}
      session={firstSession.session}
      mounted={false}
    />,
  );
  expect(screen.queryByText("Initial text", { selector: "p" })).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "More message actions" }),
  ).toBeNull();
  expect(screen.getByTestId("live-content")).toHaveTextContent("Initial text");

  // Updating the message in rows updates the live row prop without remounting.
  const editedRows = initialRows.map((row) => ({
    ...row,
    content: "Edited text",
  }));
  view.rerender(
    <Harness
      rows={editedRows}
      session={firstSession.session}
      mounted={false}
    />,
  );
  expect(screen.getByTestId("live-content")).toHaveTextContent("Edited text");

  // The lifted dialog receives a working TargetOpener bound to this list.
  await user.click(screen.getByRole("button", { name: "Open target" }));
  expect(onOpenLink).toHaveBeenCalledWith("plugin:test-plugin/card", {
    rootId: baseEvent.id,
  });

  // Closing while the trigger row is evicted moves focus to the scroller.
  await user.click(screen.getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const scroller = screen.getByRole("region", { name: "Test list" });
  await waitFor(() => expect(document.activeElement).toBe(scroller));

  // Reopen, then replace the contribution with a new instance sharing the same key -> retires.
  view.rerender(
    <Harness rows={editedRows} session={firstSession.session} mounted />,
  );
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Remind me" }));
  await screen.findByRole("dialog", { name: "Reminder: Edited text" });
  act(() => registry.set([makeAction("Reloaded")]));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Reopen, then delete the row from rows -> retires and recovers focus to scroller.
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Remind me" }));
  await screen.findByRole("dialog", { name: "Reloaded: Edited text" });
  view.rerender(
    <Harness rows={[]} session={firstSession.session} mounted={false} />,
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(scroller));

  // Reopen, then swap the session -> retires.
  view.rerender(
    <Harness rows={editedRows} session={firstSession.session} mounted />,
  );
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Remind me" }));
  await screen.findByRole("dialog", { name: "Reloaded: Edited text" });
  view.rerender(
    <Harness rows={editedRows} session={secondSession.session} mounted />,
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("preserves user focus moved elsewhere when a plugin MessageAction dialog closes", async () => {
  const user = userEvent.setup();
  const baseEvent = message(other, "c", "Focus respect", 1);
  const { session, rows } = await createSessionWithRows([baseEvent]);
  const outside = document.createElement("button");
  outside.textContent = "Outside control";
  document.body.append(outside);

  let closeAction!: () => void;
  const registry = createActionRegistry([
    {
      key: "test-plugin:focus-check",
      pluginId: "test-plugin",
      revision: "1",
      id: "focus-check",
      title: "Open helper",
      matches: () => true,
      component: ({ close }) => {
        closeAction = close;
        return (
          <Dialog
            open
            title="Helper"
            onOpenChange={(next) => {
              if (!next) close();
            }}
          >
            <p>Body</p>
          </Dialog>
        );
      },
    },
  ]);
  const extensions: ConversationExtensions = {
    tools: none,
    inline: none,
    actions: registry.reader,
  };

  function Harness() {
    const scroller = useRef<HTMLElement>(null);
    const listRows = rows();
    return (
      <ToastProvider>
        <MessageListOverlayProvider
          scroller={scroller}
          rows={listRows}
          session={session}
          extensions={extensions}
          onOpenLink={() => false}
        >
          <section ref={scroller} tabIndex={-1} aria-label="Focus list">
            {listRows[0] && (
              <MessageRow
                row={listRows[0]}
                session={session}
                extensions={extensions}
                profile={undefined}
                media={() => undefined}
                onOpenLink={() => false}
                day={false}
                retry={undefined}
              />
            )}
          </section>
          <MessageListOverlaySlot />
        </MessageListOverlayProvider>
      </ToastProvider>
    );
  }

  render(<Harness />);
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "Open helper" }),
  );
  await screen.findByRole("dialog", { name: "Helper" });

  // If focus already moved to an external control before close, do not pull it back.
  outside.focus();
  act(() => closeAction());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await act(async () => {});
  expect(document.activeElement).toBe(outside);
});

it("keeps lifted fallback video MediaViewer alive across row unmount and closes when inactive", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const user = userEvent.setup();
  const videoEvent = message(other, "c", "Watch this", 1, [
    ["imeta", "url https://relay.test/media/clip.mp4", "m video/mp4"],
  ]);
  const { session, rows } = await createSessionWithRows([videoEvent]);
  const media = (url: string) =>
    `/api/relay/primary/media?url=${encodeURIComponent(url)}`;

  function Harness({ mounted, active }: { mounted: boolean; active: boolean }) {
    const scroller = useRef<HTMLElement>(null);
    const listRows = rows();
    return (
      <ConversationPresentation value={active}>
        <ToastProvider>
          <MessageListOverlayProvider
            scroller={scroller}
            rows={listRows}
            session={session}
            onOpenLink={() => false}
          >
            <section ref={scroller} tabIndex={-1} aria-label="Video list">
              {mounted && listRows[0] && (
                <MessageRow
                  row={listRows[0]}
                  session={session}
                  profile={undefined}
                  media={media}
                  onOpenLink={() => false}
                  day={false}
                  retry={undefined}
                />
              )}
            </section>
            <MessageListOverlaySlot />
          </MessageListOverlayProvider>
        </ToastProvider>
      </ConversationPresentation>
    );
  }

  const view = render(<Harness mounted active />);
  await user.click(
    screen.getByRole("button", { name: "Open video fullscreen" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Video attachment",
  });

  // Unmounting the row leaves the fullscreen video modal intact.
  view.rerender(<Harness mounted={false} active />);
  expect(
    screen.queryByRole("button", { name: "Open video fullscreen" }),
  ).toBeNull();
  expect(dialog.isConnected).toBe(true);

  // Closing while the row is evicted focuses the scroller.
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "Video attachment" })).toBeNull();
  const scroller = screen.getByRole("region", { name: "Video list" });
  await waitFor(() => expect(document.activeElement).toBe(scroller));

  // Reopen, then hide the conversation tab -> closes the fallback viewer.
  view.rerender(<Harness mounted active />);
  await user.click(
    screen.getByRole("button", { name: "Open video fullscreen" }),
  );
  await screen.findByRole("dialog", { name: "Video attachment" });
  view.rerender(<Harness mounted active={false} />);
  expect(screen.queryByRole("dialog", { name: "Video attachment" })).toBeNull();
});

it("isolates sibling MessageListOverlayProvider instances that share the same root message ID", async () => {
  const user = userEvent.setup();
  const sharedRoot = message(other, "c", "Shared root message", 1);
  const { session, rows } = await createSessionWithRows([sharedRoot]);

  function ReportingStatus({
    label,
    messageId,
  }: {
    label: string;
    messageId: string;
  }) {
    const reporting = useIsMessageReporting(messageId);
    return <span data-testid={label}>{reporting ? "reporting" : "idle"}</span>;
  }

  function ListSurface({ name, statusId }: { name: string; statusId: string }) {
    const scroller = useRef<HTMLElement>(null);
    const [mounted, setMounted] = useState(true);
    const listRows = rows();
    return (
      <div data-testid={name}>
        <MessageListOverlayProvider
          scroller={scroller}
          rows={listRows}
          session={session}
          onOpenLink={() => false}
        >
          <ReportingStatus label={statusId} messageId={sharedRoot.id} />
          <button type="button" onClick={() => setMounted((v) => !v)}>
            Toggle {name}
          </button>
          <section ref={scroller} tabIndex={-1} aria-label={name}>
            {mounted && listRows[0] && (
              <MessageRow
                row={listRows[0]}
                session={session}
                profile={undefined}
                media={() => undefined}
                onOpenLink={() => false}
                day={false}
                retry={undefined}
              />
            )}
          </section>
          <MessageListOverlaySlot />
        </MessageListOverlayProvider>
      </div>
    );
  }

  render(
    <ToastProvider>
      <ListSurface name="Channel list" statusId="channel-status" />
      <ListSurface name="Thread list" statusId="thread-status" />
    </ToastProvider>,
  );

  const channelList = screen.getByTestId("Channel list");
  await user.click(
    within(channelList).getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  await screen.findByRole("dialog", { name: "Report message" });

  // Only the channel list reports this root ID; the thread sheet stays idle.
  expect(screen.getByTestId("channel-status")).toHaveTextContent("reporting");
  expect(screen.getByTestId("thread-status")).toHaveTextContent("idle");

  // Evicting the row in the channel list keeps the channel's report open
  // without affecting the thread list.
  fireEvent.click(
    screen.getByRole("button", { name: "Toggle Channel list", hidden: true }),
  );
  expect(screen.getByRole("dialog", { name: "Report message" })).toBeVisible();
  expect(screen.getByTestId("channel-status")).toHaveTextContent("reporting");
  expect(screen.getByTestId("thread-status")).toHaveTextContent("idle");
});

it("defers a lifted report confirmation toast while inactive and delivers it once when visible", async () => {
  const user = userEvent.setup();
  let settle!: () => void;
  const publish = vi.fn(
    () => new Promise<void>((resolve) => (settle = resolve)),
  );
  const reportEvent = message(other, "c", "Hidden tab report", 1);
  const { session, rows } = await createSessionWithRows([reportEvent], publish);

  function Harness({ active, mounted }: { active: boolean; mounted: boolean }) {
    const scroller = useRef<HTMLElement>(null);
    const listRows = rows();
    return (
      <ConversationPresentation value={active}>
        <ToastProvider>
          <MessageListOverlayProvider
            scroller={scroller}
            rows={listRows}
            session={session}
            onOpenLink={() => false}
          >
            <section
              ref={scroller}
              tabIndex={-1}
              aria-label="Report list"
              hidden={!active}
              inert={!active}
            >
              {mounted && listRows[0] && (
                <MessageRow
                  row={listRows[0]}
                  session={session}
                  profile={undefined}
                  media={() => undefined}
                  onOpenLink={() => false}
                  day={false}
                  retry={undefined}
                />
              )}
            </section>
            <MessageListOverlaySlot />
          </MessageListOverlayProvider>
        </ToastProvider>
      </ConversationPresentation>
    );
  }

  const view = render(<Harness active mounted />);
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  await user.click(await screen.findByRole("radio", { name: "Spam" }));
  await user.click(screen.getByRole("button", { name: "Submit report" }));
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());

  // Unmount the originating row and hide the tab while submission is in flight.
  view.rerender(<Harness active={false} mounted={false} />);
  expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull();
  await act(async () => settle());
  expect(
    screen.queryByText("Report submitted to community moderators"),
  ).toBeNull();

  // Returning to the tab delivers the confirmation toast once without reopening the dialog.
  view.rerender(<Harness active mounted={false} />);
  expect(
    await screen.findByText("Report submitted to community moderators"),
  ).toBeTruthy();
  expect(
    screen.getAllByText("Report submitted to community moderators"),
  ).toHaveLength(1);
  expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull();
});

it("closes a plugin MessageAction Dialog directly to the scroller without focusing an overscan trigger", async () => {
  const user = userEvent.setup();
  const baseEvent = message(other, "c", "Overscan trigger test", 1);
  const { session, rows } = await createSessionWithRows([baseEvent]);

  const registry = createActionRegistry([
    {
      key: "test-plugin:overscan",
      pluginId: "test-plugin",
      revision: "1",
      id: "overscan",
      title: "Inspect",
      matches: () => true,
      component: ({ close }) => (
        <Dialog
          open
          title="Inspect message"
          onOpenChange={(next) => {
            if (!next) close();
          }}
        >
          <p>Details</p>
        </Dialog>
      ),
    },
  ]);
  const extensions: ConversationExtensions = {
    tools: none,
    inline: none,
    actions: registry.reader,
  };

  function Harness() {
    const scroller = useRef<HTMLElement>(null);
    const listRows = rows();
    return (
      <ToastProvider>
        <MessageListOverlayProvider
          scroller={scroller}
          rows={listRows}
          session={session}
          extensions={extensions}
          onOpenLink={() => false}
        >
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Matches the scrollable message list region. */}
          <section ref={scroller} tabIndex={0} aria-label="Overscan list">
            {listRows[0] && (
              <MessageRow
                row={listRows[0]}
                session={session}
                extensions={extensions}
                profile={undefined}
                media={() => undefined}
                onOpenLink={() => false}
                day={false}
                retry={undefined}
              />
            )}
          </section>
          <MessageListOverlaySlot />
        </MessageListOverlayProvider>
      </ToastProvider>
    );
  }

  render(<Harness />);
  const scroller = screen.getByRole("region", { name: "Overscan list" });
  const trigger = screen.getByRole("button", { name: "More message actions" });
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(100, 500));
  const triggerRect = vi
    .spyOn(trigger, "getBoundingClientRect")
    .mockReturnValue(rect(200, 232));

  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Inspect" }));
  await screen.findByRole("dialog", { name: "Inspect message" });

  // Scroll the originating row into overscan (connected, outside viewport).
  triggerRect.mockReturnValue(rect(-120, -88));
  const triggerFocus = vi.spyOn(trigger, "focus");

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(scroller));
  expect(triggerFocus).not.toHaveBeenCalled();
});
