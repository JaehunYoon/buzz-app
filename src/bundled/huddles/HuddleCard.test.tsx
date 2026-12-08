// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createRelaySession } from "../../features/relay/session";
import type { RelayData } from "../../features/relay/service";
import type { EventData } from "../../features/relay/events";
import { foldMessages } from "../../features/relay/fold";
import { keypair, signed } from "../../features/relay/testing";
import { createHuddles } from "../../features/huddle/service";
import { HuddleCard, huddleTarget } from "./HuddleCard";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const offsets = [
  -3603, -3602, -3601, -3600, 86400, -92, -91, -90, -89, -60, -45, -30, -1, 0,
  1,
];
it.each(offsets)(
  "gates Join and View on the card lifecycle (%s)",
  async (offset) => {
    if ([-3600, -92, -89].includes(offset)) vi.useFakeTimers();
    const parent = "00000000-0000-4000-8000-000000000001";
    const room = "00000000-0000-4000-8000-000000000002";
    const viewerKey = keypair();
    const viewer = viewerKey.pubkey;
    const store = createRelaySession(null);
    const createdAt = Math.floor(Date.now() / 1000) + offset;
    const cardId = "1".repeat(64);
    const expiredCard = [-3603, -3602, -3600].includes(offset);
    const delayedStart = offset === -3600;
    const retryWithEnd = offset === -92;
    const relayKey = keypair();
    const start = signed(viewerKey, {
      kind: 48100,
      created_at: createdAt + (delayedStart ? 30 : 0),
      tags: [["h", parent]],
      content: JSON.stringify({
        ephemeral_channel_id: room,
        card_id: cardId,
        ...((offset === -45 || offset === -3602) && {
          transcripts_in_origin: true,
        }),
      }),
    });
    const cachedStart = offset === -90;
    let observed: readonly EventData[] = cachedStart ? [start] : [];
    let status: "idle" | "loading" | "error" | "ready" = "idle";
    let notify = () => {};
    const dispose = vi.fn();
    let startReads = 0;
    const session = {
      ...store.session,
      relayAuthor: relayKey.pubkey,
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
      readRemote: async (filters: readonly { kinds?: readonly number[] }[]) => {
        const [kind] = filters[0]?.kinds ?? [];
        if (
          kind === 48100 &&
          (offset === -89 ||
            ((offset === -91 || retryWithEnd) && startReads === 0))
        ) {
          startReads++;
          throw new Error("Connection dropped");
        }
        if (
          kind === 48100 &&
          (expiredCard || [-92, -91, -45, 1].includes(offset))
        )
          return [start];
        if (kind === 48103 && (offset === -45 || retryWithEnd || delayedStart))
          return [
            signed(retryWithEnd ? relayKey : viewerKey, {
              kind,
              created_at: start.created_at + 1,
              tags: [["h", parent]],
              content: JSON.stringify({ ephemeral_channel_id: room }),
            }),
          ];
        return [];
      },
      observe: () => ({
        snapshot: () => ({ status, events: observed }),
        subscribe: (listener: () => void) => {
          notify = listener;
          return () => {
            notify = () => {};
          };
        },
        refresh: async () => {
          status = cachedStart ? "loading" : "error";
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
    const threaded =
      expiredCard || [-92, -91, -90, -89, -60, -45, 1].includes(offset);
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
              created_at: createdAt + 1,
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
    if (expiredCard) expect(message.huddle?.endedAt).toBeUndefined();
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
      expect(screen.getByText(/speech-to-text provider/)).toBeTruthy();
      const toggle = screen.getByRole("switch", {
        name: "Transcribe my audio and post in the original conversation in Parent",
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
        name: "Transcribe my audio and post in the original conversation in Parent",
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
    } else if (offset === -91 || offset === 1) {
      expect(
        await screen.findByRole("button", { name: "Join" }, { timeout: 2500 }),
      ).toHaveProperty("disabled", false);
    } else if (retryWithEnd || delayedStart) {
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByRole("region", { name: "Huddle ended" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
      expect(screen.getByRole("button", { name: "View" })).toBeTruthy();
    } else if (offset === -89) {
      await act(async () => vi.advanceTimersByTimeAsync(3100));
      expect(startReads).toBe(3);
      expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
      act(() => {
        status = "ready";
        observed = [start];
        notify();
      });
      expect(screen.getByRole("button", { name: "Join" })).toHaveProperty(
        "disabled",
        false,
      );
    } else if (cachedStart) {
      expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
      act(() => {
        status = "ready";
        observed = [
          start,
          signed(viewerKey, {
            kind: 48103,
            created_at: createdAt + 1,
            tags: [["h", parent]],
            content: JSON.stringify({ ephemeral_channel_id: room }),
          }),
        ];
        notify();
      });
      expect(screen.getByRole("region", { name: "Huddle ended" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
    } else if (offset === -45 || offset === -60 || offset === -3602) {
      expect(
        await screen.findByRole("region", { name: "Huddle ended" }),
      ).toBeTruthy();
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
