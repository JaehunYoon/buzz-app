// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { readyAgentChoices } from "../../features/agents/test-fakes";
import type { MessageComposerProps } from "../../features/messages/MessageComposer";
import type { Navigation } from "../../features/navigation/controller";
import type { RelaySession } from "../../features/relay/session";
import { askWorkspaceId } from "../../features/solo/ask-workspace";
import { registerAskSidePane } from "../../features/solo/ask-side-pane";
import type { SoloDraft } from "../../features/solo/SoloDraft";
import { AgentAsk } from "./AgentAsk";

vi.mock("../../features/solo/SoloDraft", () => ({
  SoloDraft: ({ compact, onStarted }: ComponentProps<typeof SoloDraft>) => (
    <>
      <textarea
        aria-label={`Message ${compact?.recipient.name}`}
        defaultValue={sessionStorage.getItem(compact?.draftKey ?? "") ?? ""}
        onChange={(event) =>
          sessionStorage.setItem(compact?.draftKey ?? "", event.target.value)
        }
      />
      {compact?.promptAccessory}
      {compact?.promptStatus}
      <button type="button" onClick={() => onStarted("new-chat")}>
        Start Ask chat
      </button>
    </>
  ),
}));

vi.mock("../../features/messages/MessageComposer", () => ({
  MessageComposer: ({ label }: MessageComposerProps) => (
    <textarea aria-label={label} />
  ),
}));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

it("switches between recent chats and agents in the same panel", async () => {
  const first = { pubkey: "a".repeat(64), name: "First agent" };
  const second = { pubkey: "b".repeat(64), name: "Second agent" };
  const choices = readyAgentChoices([first, second]);
  const list = {
    status: "ready",
    channels: [
      {
        id: "first-chat",
        name: "First chat",
        channelType: "solo",
        private: true,
      },
      {
        id: "second-chat",
        name: "Second chat",
        channelType: "solo",
        private: true,
      },
      {
        id: "archived-chat",
        name: "Archived chat",
        channelType: "solo",
        private: true,
        archived: true,
      },
    ],
  };
  const assign = vi.fn().mockResolvedValue(undefined);
  const preferences = {
    status: "ready",
    data: {
      sections: [{ id: "workspace", name: "Project workspace" }],
      assignments: {
        "first-chat": askWorkspaceId(first.pubkey),
        "second-chat": askWorkspaceId(second.pubkey),
        "archived-chat": askWorkspaceId(first.pubkey),
      },
    },
  };
  const history = {
    status: "ready",
    rows: [
      {
        id: "hello",
        channelId: "second-chat",
        authorId: second.pubkey,
        content: "Hello from the session",
        attachments: [],
        mentions: [],
      },
    ],
    hasMore: false,
  };
  const profiles = new Map();
  const subscribe = () => () => {};
  const ensure = async () => {};
  const typing = [{ pubkey: second.pubkey, channelId: "second-chat" }];
  let rosterState: "pending" | "verified" = "verified";
  const rosterListeners = new Set<() => void>();
  const session = {
    live: {
      subscribe(listener: () => void) {
        rosterListeners.add(listener);
        return () => rosterListeners.delete(listener);
      },
      snapshot: () => ({ roster: { state: rosterState } }),
    },
    scope: "wss://ask-inline-agent-picker.test:viewer",
    typing: { subscribe, snapshot: () => typing },
    agentChoices: {
      subscribe,
      snapshot: () => choices,
      retain: subscribe,
      ensure,
    },
    channels: {
      subscribeList: subscribe,
      list: () => list,
      ensureList: () => {},
      ensure: () => {},
      subscribeWindow: subscribe,
      window: () => history,
    },
    media: () => undefined,
    profiles: { subscribe, snapshot: () => profiles, ensure },
    sidebarPreferences: {
      subscribe,
      snapshot: () => preferences,
      ensure,
      writable: true,
      assign,
    },
  } as unknown as RelaySession;
  const navigation = { open: vi.fn() } as unknown as Navigation;
  const user = userEvent.setup();
  render(<AgentAsk session={session} navigation={navigation} />);
  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  expect(screen.getByRole("button", { name: "First chat" })).toBeVisible();
  const firstChat = list.channels.shift();
  await act(async () => {
    rosterState = "pending";
    for (const listener of rosterListeners) listener();
  });
  expect(screen.getByRole("status")).toHaveTextContent("Loading recent chats…");
  expect(screen.queryByRole("button", { name: "First chat" })).toBeNull();
  if (firstChat) list.channels.unshift(firstChat);
  await act(async () => {
    rosterState = "verified";
    for (const listener of rosterListeners) listener();
  });
  expect(screen.queryByText("Loading recent chats…")).toBeNull();
  expect(screen.getByRole("button", { name: "First chat" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Archived chat" })).toBeNull();

  await user.type(
    screen.getByRole("textbox", { name: "Message First agent" }),
    "Keep this draft",
  );

  const picker = screen.getByRole("button", {
    name: "Choose agent. Selected: First agent",
  });
  await user.click(picker);
  expect(screen.queryByRole("button", { name: "First chat" })).toBeNull();
  expect(screen.getByRole("button", { name: "First agent" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");

  expect(screen.queryByRole("region", { name: "Your agents" })).toBeNull();
  expect(
    screen.getByRole("textbox", { name: "Message Second agent" }),
  ).toHaveValue("Keep this draft");
  await user.click(screen.getByRole("button", { name: "Second chat" }));
  const panel = screen.getByRole("dialog", { name: "Ask an agent" });
  expect(panel).toHaveAttribute("aria-modal", "true");
  expect(panel.querySelector("[data-conversation-activity]")).toBeVisible();
  expect(screen.getByText("Hello from the session")).toBeVisible();
  expect(
    screen.getByRole("textbox", { name: "Message Second agent" }),
  ).toBeVisible();
  expect(navigation.open).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "Back to Ask" }));
  expect(panel).not.toHaveAttribute("aria-modal");
  expect(screen.getByRole("button", { name: "Second chat" })).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Second chat" }));
  await user.click(screen.getByRole("button", { name: "Chat actions" }));
  expect(navigation.open).not.toHaveBeenCalled();
  expect(
    await screen.findByRole("menuitem", { name: "Copy link" }),
  ).toBeVisible();
  const move = screen.getByRole("menuitem", { name: "Move to workspace" });
  move.focus();
  await user.keyboard("{ArrowRight}");

  await user.click(screen.getByRole("menuitem", { name: "Project workspace" }));
  expect(assign).toHaveBeenCalledWith("second-chat", "workspace");
  expect(navigation.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "conversation", channelId: "second-chat" }),
  );
  expect(screen.queryByRole("button", { name: "Chat actions" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  await user.click(screen.getByRole("button", { name: "Start Ask chat" }));
  expect(screen.getByRole("dialog", { name: "Ask an agent" })).toHaveAttribute(
    "aria-modal",
    "true",
  );
  expect(screen.getByRole("button", { name: "Back to Ask" })).toBeVisible();
  expect(navigation.open).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole("button", { name: "Back to Ask" }));
  await user.click(screen.getByRole("button", { name: "Second chat" }));

  await user.click(screen.getByRole("button", { name: "Chat actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Copy link" }));
  expect(await navigator.clipboard.readText()).toBe(
    "buzz://channel/second-chat",
  );
  await user.click(screen.getByRole("button", { name: "Chat actions" }));
  await screen.findByRole("menuitem", { name: "Copy link" });
  const sideAction = screen.queryByRole("menuitem", {
    name: "Open chat in side panel",
  });
  expect(sideAction).toBeNull();

  const open = vi.fn(() => true);
  let unregister: (() => void) | undefined;
  act(() => {
    unregister = registerAskSidePane(session, {
      canOpen: (channelId) => channelId === "second-chat",
      open,
    });
  });
  await user.click(
    await screen.findByRole("menuitem", { name: "Open chat in side panel" }),
  );
  expect(open).toHaveBeenCalledExactlyOnceWith("second-chat");
  expect(navigation.open).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog", { name: "Ask an agent" })).toBeNull();
  act(() => unregister?.());
});
