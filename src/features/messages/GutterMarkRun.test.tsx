// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
import { createRelaySession } from "../relay/session";
import type { ChannelMessage } from "../relay/contracts";
import type { GutterMark } from "../conversation/contracts";
import type { Contribution } from "../../plugins/contributions";
import { SubtaskIcon } from "../../shared/design-system/icons";
import { GutterMarkRun } from "./GutterMarkRun";

stubAvatarBrowserApis();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const row: ChannelMessage = {
  id: "title",
  channelId: "channel",
  authorId: "author",
  content: "Plan the launch",
  threadTitle: true,
  createdAt: 1792152000,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 3,
};

it("keeps the matching mark stable across reactivation and falls back after refusal or disablement", async () => {
  // jsdom does not expose the native top-layer popover visually.
  const showPopover = HTMLElement.prototype.showPopover;
  HTMLElement.prototype.showPopover = function () {
    this.style.display = "block";
  };
  const owner = createRelaySession(null);
  const listeners = new Set<() => void>();
  const losingOpen = vi.fn(() => true);
  const open = vi.fn(() => true),
    fallback = vi.fn(),
    toggle = vi.fn();
  const mark = (
    id: string,
    value: Partial<GutterMark> = {},
  ): Contribution<GutterMark> => ({
    id,
    key: `example/${id}`,
    pluginId: "example",
    revision: "one",
    title: "Task",
    matches: () => true,
    badge: SubtaskIcon,
    preview: ({ message }) => <p>Extra details for {message.content}</p>,
    open,
    ...value,
  });
  const winner = mark("alpha");
  let entries: readonly Contribution<GutterMark>[] = [
    mark("broken", {
      matches() {
        throw new Error("broken matcher");
      },
    }),
    mark("zeta", {
      open: losingOpen,
      title: "Other kind",
      preview: () => <p>Wrong preview</p>,
    }),
    winner,
  ];
  const registry = {
    snapshot: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  try {
    const view = (rows: readonly ChannelMessage[] = [row]) => (
      <ol>
        <li>
          <GutterMarkRun
            rows={rows}
            session={owner.session}
            profiles={new Map([["author", { name: "Avery" }]])}
            agentPubkeys={new Set()}
            viewer="viewer"
            expanded={false}
            onToggle={toggle}
            onOpenThread={fallback}
            renderHistory={() => null}
            gutterMarks={registry}
          />
        </li>
      </ol>
    );
    const result = render(view());
    const button = screen.getByRole("button", {
      name: "Avery Task: Plan the launch",
    });
    const user = userEvent.setup();
    await user.hover(button);
    expect(
      await screen.findByText("Extra details for Plan the launch"),
    ).toBeVisible();
    expect(screen.queryByText("Wrong preview")).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "Open thread: Plan the launch" }),
    );
    expect(fallback).toHaveBeenCalledWith(row.id, row.id);
    fallback.mockClear();
    fireEvent.click(button, { metaKey: true });
    expect(open).toHaveBeenCalledWith(row);
    expect(losingOpen).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    act(() => {
      entries = entries.slice(0, 2);
      for (const listener of listeners) listener();
    });
    expect(
      screen.getByRole("button", { name: "Avery Other kind: Plan the launch" }),
    ).toBeVisible();
    act(() => {
      entries = [...entries, winner];
      for (const listener of listeners) listener();
    });
    expect(button).toHaveAccessibleName("Avery Task: Plan the launch");
    fireEvent.click(button, { metaKey: true });
    expect(losingOpen).not.toHaveBeenCalled();
    open.mockReturnValue(false);
    fireEvent.click(button, { ctrlKey: true });
    expect(fallback).toHaveBeenCalledWith(row.id, row.id);
    fallback.mockClear();
    open.mockImplementation(() => {
      throw new Error("unavailable destination");
    });
    fireEvent.click(button, { metaKey: true });
    expect(fallback).toHaveBeenCalledWith(row.id, row.id);
    open.mockClear();
    fallback.mockClear();
    result.rerender(view([row, { ...row, id: "another" }]));
    fireEvent.click(screen.getByRole("button", { name: "2 updates" }), {
      metaKey: true,
    });
    expect(toggle).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    result.rerender(view());
    act(() => {
      entries = [];
      for (const listener of listeners) listener();
    });
    const standard = screen.getByRole("button", {
      name: "Avery thread: Plan the launch",
    });
    fireEvent.click(standard, { metaKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledWith(row.id, row.id);
  } finally {
    owner.dispose();
    HTMLElement.prototype.showPopover = showPopover;
  }
});
