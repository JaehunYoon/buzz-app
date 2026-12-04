// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createRelaySession } from "../../features/relay/session";
import type { RelayData } from "../../features/relay/service";
import { foldMessages } from "../../features/relay/fold";
import { createHuddles } from "../../features/huddle/service";
import { HuddleCard, huddleTarget } from "./HuddleCard";

afterEach(cleanup);
it.each([-3601, 86400, -60, -30, -1, 0])(
  "preserves View and prevents joining expired, future, ended, or archived starts (%s)",
  async (offset) => {
    const parent = "00000000-0000-4000-8000-000000000001";
    const room = "00000000-0000-4000-8000-000000000002";
    const viewer = "ab".repeat(32);
    const store = createRelaySession(null);
    let status: "loading" | "error" = "loading";
    let notify = () => {};
    const dispose = vi.fn();
    const session = {
      ...store.session,
      channels: {
        ...store.session.channels,
        list: () => ({
          status: "ready" as const,
          channels: [
            {
              id: parent,
              name: "Parent",
              ...(offset === 0 ? { archived: true as const } : {}),
            },
          ],
        }),
      },
      observe: () => ({
        snapshot: () => ({ status, events: [] }),
        subscribe: (listener: () => void) => {
          notify = listener;
          return () => {
            notify = () => {};
          };
        },
        refresh: async () => {
          status = "error";
          notify();
        },
        dispose,
      }),
    };
    const snapshot = {
      status: "ready" as const,
      generation: 1,
      scope: "expired-card",
      viewer,
      session,
    };
    const relay: RelayData = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      retry() {},
      tryAgain() {},
      disconnect() {},
      async clearCache() {},
    };
    const huddles = createHuddles(
      relay,
      {
        available: false,
        open: async () => {},
        close: async () => {},
        touch: async () => {},
        send: async () => {},
      },
      async () => {
        throw new Error("No call expected");
      },
    );
    const [message] = foldMessages(parent, viewer, [
      {
        id: "1".repeat(64),
        pubkey: viewer,
        kind: offset === -60 ? 9 : 48100,
        created_at: Math.floor(Date.now() / 1000) + offset,
        tags: [
          ["h", parent],
          ...(offset === -60 ? [["buzz:huddle-card", room]] : []),
        ],
        content: JSON.stringify({ ephemeral_channel_id: room }),
      },
      ...(offset === -30 || offset === -60
        ? [
            {
              id: "2".repeat(64),
              pubkey: viewer,
              kind: 48103,
              created_at: Math.floor(Date.now() / 1000) - 10,
              tags: [["h", parent]],
              content: JSON.stringify({ ephemeral_channel_id: room }),
            },
          ]
        : []),
    ]);
    assert.exists(message);
    const open = vi.fn(() => true);
    const view = render(
      <HuddleCard
        message={message}
        relay={relay}
        huddles={huddles}
        open={open}
        showWindow={async () => {}}
      />,
    );
    if (offset === -1) {
      const policy = {
        mode: "origin" as const,
        destination: { channelId: parent },
      };
      const verify = vi
        .spyOn(huddles, "joinTranscription")
        .mockResolvedValue(policy);
      const join = vi.spyOn(huddles, "join").mockResolvedValue();
      fireEvent.click(await screen.findByRole("button", { name: "Join" }));
      expect(
        await screen.findByRole("alertdialog", { name: "Join Huddle?" }),
      ).toBeTruthy();
      expect(
        screen.getByText(
          /speech-to-text provider.*original conversation in Parent/,
        ),
      ).toBeTruthy();
      expect(join).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: "Join without transcription" }),
      );
      expect(join).toHaveBeenLastCalledWith(
        expect.objectContaining({ channelId: parent }),
        room,
        undefined,
      );
      fireEvent.click(screen.getByRole("button", { name: "Join" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Join with transcription" }),
      );
      expect(join).toHaveBeenLastCalledWith(
        expect.objectContaining({ channelId: parent }),
        room,
        policy,
      );
      expect(verify).toHaveBeenCalledTimes(2);
    } else if (offset === 0) {
      const join = screen.getByRole("button", {
        name: "Join",
      }) as HTMLButtonElement;
      expect(join.disabled).toBe(true);
    } else {
      fireEvent.click(await screen.findByRole("button", { name: "View chat" }));
      expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
      expect(open).toHaveBeenCalledWith(huddleTarget(parent, room));
    }
    view.unmount();
    expect(dispose).toHaveBeenCalledOnce();
    huddles.dispose();
    store.dispose();
  },
);
