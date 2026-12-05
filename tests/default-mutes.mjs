import { createElement as h } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, vi } from "vitest";
import { finalizeEvent, nip44 } from "nostr-tools";
import { createRelayReader } from "../src/features/relay/reader.ts";
import { readSidebarPreferences } from "../src/features/relay/sidebar-preferences.ts";
import { browserDefaultMutes } from "../src/features/relay/default-mutes.ts";
import { createSidebarPreferencesStore } from "../src/features/relay/sidebar-preferences-store.ts";
import { createRelaySession } from "../src/features/relay/session.ts";
import { transportPartition } from "../src/features/relay/partition.ts";
import { PrimarySidebar } from "../src/app/shell/sidebar-section-testing.tsx";
import { ChannelNavigationProvider } from "../src/features/channel-navigation/ChannelNavigationState.tsx";
import { ToastProvider } from "../src/shared/design-system/ui/Toast.tsx";

vi.mock("../src/bundled/channels/SidebarTour", () => ({
  SidebarTour: () => null,
}));

/** The same public store and native menu journey, against each real host writer. */
export async function verifyDefaultMuteControls(connect, manualCount) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { transport, records, secret } = await connect();
  const reader = createRelayReader(transport);
  const base = createRelaySession(null);
  const scope = transportPartition(transport);
  const signal = new AbortController().signal;
  const original = Object.fromEntries(
    Array.from({ length: manualCount }, (_, index) => [
      `manual-${index}`,
      { muted: index % 2 === 0, updatedAt: index + 1 },
    ]),
  );
  const key = nip44.v2.utils.getConversationKey(secret, transport.viewer);
  records.set(
    "channel-mutes",
    finalizeEvent(
      {
        kind: 30078,
        created_at: 1_700_000_000,
        tags: [["d", "channel-mutes"]],
        content: nip44.v2.encrypt(
          JSON.stringify({ version: 1, channels: original }),
          key,
        ),
      },
      secret,
    ),
  );
  const saved = () =>
    JSON.parse(nip44.v2.decrypt(records.get("channel-mutes").content, key));
  const make = () =>
    createSidebarPreferencesStore({
      available: true,
      read: (signal) =>
        readSidebarPreferences(
          reader.reader,
          transport.viewer,
          transport.decodeSidebarPreferences,
          signal ?? new AbortController().signal,
          "strong",
        ),
      readAfterWrite: (signal) =>
        readSidebarPreferences(
          reader.reader,
          transport.viewer,
          transport.decodeSidebarPreferences,
          signal ?? new AbortController().signal,
          "strong",
        ),
      writeMute: transport.writeSidebarMute,
      defaultMutes: browserDefaultMutes(scope),
      canDefaultMute: () => true,
    });
  let owner = make();
  let mounted;
  const mount = () => {
    const channels = ["alpha", "beta"].map((id) => ({
      id,
      name: id,
      channelType: "stream",
    }));
    const live = {
      ...base.session.live.snapshot(),
      roster: { state: "verified" },
    };
    const list = { status: "ready", activityStatus: "unavailable", channels };
    const session = {
      ...base.session,
      scope,
      viewer: transport.viewer,
      sidebarPreferences: owner.queries,
      live: { ...base.session.live, snapshot: () => live },
      channels: {
        ...base.session.channels,
        list: () => list,
        ensureList() {},
        subscribeList: () => () => {},
      },
    };
    const snapshot = {
      status: "ready",
      generation: 1,
      session,
      scope,
      viewer: transport.viewer,
    };
    const relay = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      retry() {},
      tryAgain() {},
      disconnect() {},
      async clearCache() {},
    };
    const navigation = {
      entry: { target: { version: 1, kind: "home" } },
      attempt: { id: "visit" },
    };
    return render(
      h(
        ToastProvider,
        null,
        h(
          ChannelNavigationProvider,
          { relay },
          h(PrimarySidebar, {
            relay,
            navigator: {
              open: vi.fn(),
              subscribe: () => () => {},
              snapshot: () => navigation,
            },
            target: {
              version: 1,
              kind: "conversation",
              channelId: "alpha",
              scope: {
                communityOrigin: transport.scope ?? "https://relay.example.org",
                viewer: transport.viewer,
              },
            },
          }),
        ),
      ),
    );
  };
  const choose = async (id, name) => {
    const row = await mounted.findByRole("button", {
      name: new RegExp(`^${id}`),
    });
    fireEvent.keyDown(row, { key: "ContextMenu" });
    const item = await mounted.findByRole("menuitem", { name, exact: true });
    await userEvent.setup({ document }).click(item);
  };
  const reopen = async () => {
    mounted.unmount();
    owner.dispose();
    owner = make();
    mounted = mount();
    await act(() => owner.queries.ensure());
    expect(owner.queries.snapshot()).toMatchObject({ status: "ready" });
  };
  try {
    await owner.queries.ensure();
    expect(owner.queries.snapshot()).toMatchObject({ status: "ready" });
    for (const id of [
      "alpha",
      "beta",
      ...Array.from({ length: 62 }, (_, index) => `automatic-${index}`),
    ])
      expect(await owner.queries.applyDefaultMute(id, signal)).toEqual({
        status: "applied",
        muted: true,
      });
    expect(await owner.queries.applyDefaultMute("manual-0", signal)).toEqual({
      status: "preserved",
      muted: true,
    });
    expect(await owner.queries.applyDefaultMute("manual-1", signal)).toEqual({
      status: "preserved",
      muted: false,
    });
    expect(await saved()).toEqual({ version: 1, channels: original });
    expect(owner.queries.snapshot().data.muteChoices).toEqual(
      Object.fromEntries(
        Object.entries(original).map(([id, choice]) => [id, choice.muted]),
      ),
    );

    // Keep the bulk store exercise independent of rendering. Reopen with the
    // menu mounted before readiness, so capability discovery must stay live.
    owner.dispose();
    owner = make();
    mounted = mount();
    await act(() => owner.queries.ensure());
    expect(owner.queries.snapshot().data.muted).toContain("alpha");

    if (manualCount === 498) {
      const setItem = Storage.prototype.setItem;
      const denied = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (key, value) {
          if (key.startsWith("buzz.default-mutes.v1:"))
            throw new Error("Device storage unavailable");
          return setItem.call(this, key, value);
        });
      await choose("alpha", "Unmute");
      const failure = await mounted.findByRole("dialog", {
        name: "Couldn’t unmute alpha",
      });
      expect(await saved()).toEqual({ version: 1, channels: original });
      expect(owner.queries.snapshot().data.muted).toContain("alpha");
      denied.mockRestore();
      await userEvent
        .setup({ document })
        .click(within(failure).getByRole("button", { name: "Dismiss" }));
    }

    await choose("alpha", "Unmute");
    await waitFor(() =>
      expect(owner.queries.snapshot().data.muted).not.toContain("alpha"),
    );
    expect(await saved()).toEqual({ version: 1, channels: original });
    await reopen();
    expect(owner.queries.snapshot().data.muted).not.toContain("alpha");
    expect(await owner.queries.applyDefaultMute("alpha", signal)).toEqual({
      status: "preserved",
      muted: false,
    });

    // At full capacity a deliberate re-Mute must fail normally, not reactivate
    // the local default that was just dismissed and reopened.
    if (manualCount === 500) {
      await choose("alpha", "Mute");
      await mounted.findByRole("dialog", { name: "Couldn’t mute alpha" });
      expect(await saved()).toEqual({ version: 1, channels: original });
      expect(owner.queries.snapshot().data.muted).not.toContain("alpha");
      return;
    }

    // Deliberate re-Mute is synced, not a local reactivation, and both slots
    // available before the defaults were applied remain usable.
    await choose("alpha", "Mute");
    await waitFor(async () =>
      expect((await saved()).channels.alpha?.muted).toBe(true),
    );
    await choose("alpha", "Unmute");
    await waitFor(async () =>
      expect((await saved()).channels.alpha?.muted).toBe(false),
    );
    await act(() => owner.queries.setMute("last-slot", true));
    const full = await saved();
    expect(Object.keys(full.channels)).toHaveLength(500);
    expect(full.channels).toMatchObject(original);
  } finally {
    cleanup();
    owner.dispose();
    base.dispose();
    reader.dispose();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
}
