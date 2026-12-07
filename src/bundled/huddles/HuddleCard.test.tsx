// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createRelaySession } from "../../features/relay/session";
import type { RelayData } from "../../features/relay/service";
import { foldMessages } from "../../features/relay/fold";
import { keypair, signed } from "../../features/relay/testing";
import { createHuddles } from "../../features/huddle/service";
import { HuddleCard, huddleTarget } from "./HuddleCard";

afterEach(cleanup);
it.each([-3601, 86400, -91, -90, -60, -30, -1, 0])(
  "preserves View and prevents joining expired, future, orphaned, ended, or archived starts (%s)",
  async (offset) => {
    const parent = "00000000-0000-4000-8000-000000000001";
    const room = "00000000-0000-4000-8000-000000000002";
    const viewerKey = keypair();
    const viewer = viewerKey.pubkey;
    const store = createRelaySession(null);
    const createdAt = Math.floor(Date.now() / 1000) + offset;
    const cardId = "1".repeat(64);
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
      readRemote: async () =>
        offset === -91
          ? [
              signed(viewerKey, {
                kind: 48100,
                created_at: createdAt,
                tags: [["h", parent]],
                content: JSON.stringify({
                  ephemeral_channel_id: room,
                  card_id: cardId,
                }),
              }),
            ]
          : [],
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
    const threaded = offset === -91 || offset === -90 || offset === -60;
    const [message] = foldMessages(parent, viewer, [
      {
        id: cardId,
        pubkey: viewer,
        kind: threaded ? 9 : 48100,
        created_at: createdAt,
        tags: [
          ["h", parent],
          ...(threaded ? [["buzz:huddle-card", room]] : []),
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
        defaultOn: true,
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
      const toggle = screen.getByRole("switch", {
        name: "Transcribe my audio",
      });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(toggle);
      expect(join).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Join Huddle" }));
      expect(join).toHaveBeenLastCalledWith(
        expect.objectContaining({ channelId: parent }),
        room,
        undefined,
      );
      const offPolicy = { ...policy, defaultOn: false };
      verify.mockResolvedValue(offPolicy);
      fireEvent.click(screen.getByRole("button", { name: "Join" }));
      const offToggle = await screen.findByRole("switch", {
        name: "Transcribe my audio",
      });
      expect(offToggle.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(offToggle);
      fireEvent.click(screen.getByRole("button", { name: "Join Huddle" }));
      expect(join).toHaveBeenLastCalledWith(
        expect.objectContaining({ channelId: parent }),
        room,
        offPolicy,
      );
      expect(verify).toHaveBeenCalledTimes(2);
    } else if (offset === -91) {
      expect(
        await screen.findByRole("button", { name: "Join" }),
      ).toHaveProperty("disabled", false);
    } else if (offset === -90) {
      expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
      expect(screen.queryByRole("button", { name: "View" })).toBeNull();
    } else if (offset === 0) {
      const join = screen.getByRole("button", {
        name: "Join",
      }) as HTMLButtonElement;
      expect(join.disabled).toBe(true);
    } else {
      fireEvent.click(await screen.findByRole("button", { name: "View" }));
      expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
      expect(open).toHaveBeenCalledWith(huddleTarget(parent, room));
    }
    view.unmount();
    expect(dispose).toHaveBeenCalledOnce();
    huddles.dispose();
    store.dispose();
  },
);
