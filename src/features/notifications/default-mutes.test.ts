// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanups, setup } from "./messages-testing";
import { projectSidebarPreferences } from "../relay/sidebar-preferences";
import { message, signed } from "../relay/testing";

afterEach(async () => {
  for (const stop of cleanups.splice(0)) await stop();
  localStorage.clear();
  vi.restoreAllMocks();
});

it.each(["direct", "thread"] as const)(
  "a device default suppresses %s alerts, not unread or explicit mentions, until dismissed",
  async (category) => {
    vi.spyOn(Date, "now").mockReturnValue(1_780_000_000_000);
    const h = await setup(Promise.resolve(), undefined, undefined, {
      decode: async () => projectSidebarPreferences(undefined, undefined),
      write: async () => {
        throw new Error("A local default must not sign a manual choice");
      },
    });
    const preferences = h.owner.session.sidebarPreferences;
    await preferences.ensure();
    const root = message(h.viewer, "room", "root", 1_779_999_999);
    if (category === "direct")
      h.emit([
        signed(h.relay, {
          kind: 39000,
          created_at: 1_780_000_000,
          content: JSON.stringify({ name: "Room", channel_type: "dm" }),
          tags: [
            ["d", "room"],
            ["name", "Room"],
            ["t", "dm"],
          ],
        }),
      ]);
    else h.emit([root], "replay");
    const make = (text: string) =>
      message(
        h.peer,
        "room",
        text,
        1_780_000_000,
        category === "thread" ? [["e", root.id, "", "reply"]] : [],
      );
    await expect(
      preferences.applyDefaultMute?.("room", new AbortController().signal),
    ).resolves.toEqual({ status: "applied", muted: true });
    const quiet = make("quiet");
    h.emit([quiet], "live");
    h.emit([h.make("mention")], "live");
    await vi.waitFor(() => expect(h.show).toHaveBeenCalledOnce());
    expect(h.show.mock.calls[0]?.[0].body).toBe("mention");
    expect(h.owner.session.unread.attention("room", quiet.id).unread).toBe(
      true,
    );
    await expect(
      preferences.dismissDefaultMute?.("room", new AbortController().signal),
    ).resolves.toBe(true);
    h.emit([make("audible")], "live");
    await vi.waitFor(() => expect(h.show).toHaveBeenCalledTimes(2));
    expect(h.show.mock.calls[1]?.[0].body).toBe("audible");
    expect(h.owner.session.unread.attention("room", quiet.id).unread).toBe(
      true,
    );
  },
);
