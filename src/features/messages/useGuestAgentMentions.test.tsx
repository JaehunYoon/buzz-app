// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelSummary } from "../relay/contracts";
import {
  joinOffer,
  StillViewingOnly,
  type UnheardAgent,
  type UnheardChoice,
  type UnheardOffer,
  useGuestAgentMentions,
} from "./useGuestAgentMentions";

afterEach(cleanup);

const pollen: UnheardAgent = {
  pubkey: "a".repeat(64),
  name: "Pollen",
  reason: "viewing-only",
  own: true,
};

/** Opens the dialog for `offer` and returns the send's eventual choice. */
function open(offer: Partial<UnheardOffer>) {
  let hook: ReturnType<typeof useGuestAgentMentions> | undefined;
  function Composer() {
    hook = useGuestAgentMentions(() => {});
    return hook.dialog;
  }
  render(<Composer />);
  let choice: Promise<UnheardChoice> | undefined;
  act(() => {
    choice = hook?.prepare(
      {
        agents: [pollen],
        channel: "foo-3",
        solo: true,
        current: () => true,
        ...offer,
      },
      new AbortController().signal,
    );
  });
  if (!choice) throw new Error("No dialog");
  return choice;
}

it("makes the agent a member, then sends", async () => {
  const steps: string[] = [];
  let confirm = () => {};
  const join = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        steps.push("change");
        confirm = () => {
          steps.push("confirmed");
          resolve();
        };
      }),
  );
  const choice = open({ join }).then((value) => {
    steps.push(`choice:${value}`);
    return value;
  });
  const dialog = await screen.findByRole("dialog", {
    name: "Pollen can’t reply here",
  });
  expect(dialog.textContent).toContain(
    "Pollen is viewing only in #foo-3. Make it a member so it can reply here, or ask it in a Solo chat.",
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Make member and send" }),
  );
  // Nothing sends while the relay has yet to confirm the change.
  expect(screen.getByRole("button", { name: "Making member…" })).toHaveProperty(
    "disabled",
    true,
  );
  expect(steps).toEqual(["change"]);
  act(() => confirm());
  await expect(choice).resolves.toBe("joined");
  expect(steps).toEqual(["change", "confirmed", "choice:joined"]);
  expect(join).toHaveBeenCalledTimes(1);
});

it("keeps the draft and shows why when the change fails", async () => {
  const join = vi.fn(async () => {
    throw new Error("restricted: only owners and admins can change roles");
  });
  let settled: UnheardChoice | "pending" = "pending";
  const choice = open({ join }).then((value) => {
    settled = value;
    return value;
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Make member and send" }),
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "restricted: only owners and admins can change roles Your draft is kept.",
  );
  // Still open and unsent; the person decides what happens next.
  expect(settled).toBe("pending");
  expect(
    screen.getByRole("button", { name: "Make member and send" }),
  ).toHaveProperty("disabled", false);
  await userEvent.keyboard("{Escape}");
  await expect(choice).resolves.toBeNull();
});

it("changes no membership when the draft changed while the dialog was open", async () => {
  // Another window replaced the draft; this send is no longer the one asked.
  let draft = true;
  const join = vi.fn(async () => {});
  const choice = open({ join, current: () => draft });
  await screen.findByRole("button", { name: "Make member and send" });
  draft = false;
  await userEvent.click(
    screen.getByRole("button", { name: "Make member and send" }),
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The draft changed. Close this dialog and send again. Your draft is kept.",
  );
  // The agent stays Viewing only: a change nobody now asks for is not made.
  expect(join).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await expect(choice).resolves.toBeNull();
});

it("doesn't send after the change when the draft changed meanwhile", async () => {
  let draft = true;
  const choice = open({
    join: async () => {
      draft = false;
    },
    current: () => draft,
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Make member and send" }),
  );
  expect((await screen.findByRole("alert")).textContent).toContain(
    "The draft changed. Close this dialog and send again.",
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Send here anyway" }),
  );
  await expect(choice).resolves.toBe("send");
});

it("offers only what the viewer can do when they can't change roles", async () => {
  const choice = open({});
  const dialog = await screen.findByRole("dialog", {
    name: "Pollen can’t reply here",
  });
  expect(screen.queryByRole("button", { name: /member/ })).toBeNull();
  expect(dialog.textContent).toContain(
    "Pollen is viewing only in #foo-3, so it answers you in your DM. Ask in a Solo chat",
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Ask in a Solo chat" }),
  );
  await expect(choice).resolves.toBe("solo");
});

it("adds your agent from outside the channel in place of Invite", async () => {
  const join = vi.fn(async () => {});
  const choice = open({
    agents: [{ ...pollen, reason: "not-in-channel" }],
    join,
  });
  const dialog = await screen.findByRole("dialog", {
    name: "Pollen can’t reply here",
  });
  expect(dialog.textContent).toContain(
    "Pollen isn’t in #foo-3. Add it to the channel so it can reply here, or ask it in a Solo chat.",
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Add to channel and send" }),
  );
  await expect(choice).resolves.toBe("joined");
});

it("offers Make member and send, not another addition, when an added agent is still viewing only", async () => {
  const promote = vi.fn(async () => {});
  const add = vi.fn(async () => {
    throw new StillViewingOnly(
      "Pollen was added, but is viewing only.",
      promote,
    );
  });
  let settled: UnheardChoice | "pending" = "pending";
  const choice = open({
    agents: [{ ...pollen, reason: "not-in-channel" }],
    join: add,
  }).then((value) => {
    settled = value;
    return value;
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Add to channel and send" }),
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Pollen was added, but is viewing only. Your draft is kept.",
  );
  // Nothing sent, and the addition is not offered again.
  expect(settled).toBe("pending");
  expect(
    screen.queryByRole("button", { name: "Add to channel and send" }),
  ).toBeNull();
  await userEvent.click(
    screen.getByRole("button", { name: "Make member and send" }),
  );
  await expect(choice).resolves.toBe("joined");
  expect(add).toHaveBeenCalledTimes(1);
  expect(promote).toHaveBeenCalledTimes(1);
});

it("offers no role change after an addition that left the agent viewing only when the viewer may not make one", async () => {
  const add = vi.fn(async () => {
    throw new StillViewingOnly("Pollen was added, but is viewing only.");
  });
  let settled: UnheardChoice | "pending" = "pending";
  const choice = open({
    agents: [{ ...pollen, reason: "not-in-channel" }],
    join: add,
  }).then((value) => {
    settled = value;
    return value;
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Add to channel and send" }),
  );
  await screen.findByRole("alert");
  expect(settled).toBe("pending");
  expect(
    screen.queryByRole("button", { name: "Add to channel and send" }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Make member and send" }),
  ).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect(choice).resolves.toBeNull();
});

it("gives the addition of an agent from outside the channel the send's own checks", async () => {
  const viewer = "f".repeat(64);
  const add = vi.fn(async () => {});
  let current = true;
  const join = joinOffer(
    {
      viewer,
      outbox: { supports: () => true },
      memberAdditions: { add },
    } as unknown as Parameters<typeof joinOffer>[0],
    {
      id: "foo-3",
      name: "foo-3",
      channelType: "stream",
      members: [viewer],
    } as ChannelSummary,
    { ...pollen, reason: "not-in-channel" },
    () => current,
  );
  if (!join) throw new Error("No join offer");
  const send = new AbortController();
  const joined = join(send.signal);
  const admit = (
    add.mock.calls[0] as unknown as [string, string, { admit: () => void }]
  )[2].admit;
  // Checked by the addition before each step, right before it publishes.
  expect(() => admit()).not.toThrow();
  current = false;
  expect(() => admit()).toThrow(
    "The draft changed. Close this dialog and send again.",
  );
  current = true;
  send.abort();
  expect(() => admit()).toThrow();
  // An abandoned send stops there: no roster read, nothing offered.
  await expect(joined).rejects.toThrow();
});

it("neither re-adds nor sends to an agent the fresh roster shows was removed", async () => {
  const viewer = "f".repeat(64);
  // The roles shown when the dialog opened, then the fresh read on confirm:
  // someone removed Pollen meanwhile.
  let roles: Record<string, string> = {
    [viewer]: "owner",
    [pollen.pubkey]: "guest",
  };
  const run = vi.fn(async () => {});
  const join = joinOffer(
    {
      viewer,
      memberAdministration: {
        available: true,
        refresh: vi.fn(async () => {
          roles = { [viewer]: "owner" };
        }),
        snapshot: () => ({
          status: "ready",
          authority: { canManage: true, roles },
        }),
        run,
      },
    } as unknown as Parameters<typeof joinOffer>[0],
    { id: "foo-3", name: "foo-3" } as ChannelSummary,
    pollen,
  );
  if (!join) throw new Error("No join offer");
  let settled: UnheardChoice | "pending" = "pending";
  const choice = open({ join }).then((value) => {
    settled = value;
    return value;
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Make member and send" }),
  );
  // The change refuses, so the dialog stays open and the composer never
  // gets "joined": nothing sends, and the draft is kept.
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Membership or permissions changed. Refresh members and roles before trying again. Your draft is kept.",
  );
  expect(run).not.toHaveBeenCalled();
  expect(settled).toBe("pending");
  await userEvent.keyboard("{Escape}");
  await expect(choice).resolves.toBeNull();
});

/** The offer for a viewer who may manage roles, where `admin` overrides what
 * the session's member administration reports. */
function promotion(admin: object = {}, state: object = {}) {
  return joinOffer(
    {
      viewer: "f".repeat(64),
      memberAdministration: {
        available: true,
        refresh: vi.fn(async () => {}),
        snapshot: () => ({
          status: "ready",
          authority: { canManage: true, roles: {} },
          ...state,
        }),
        run: vi.fn(async () => {}),
        ...admin,
      },
    } as unknown as Parameters<typeof joinOffer>[0],
    { id: "foo-3", name: "foo-3" } as ChannelSummary,
    pollen,
  );
}

it("offers to make a viewing-only agent a member when roles are available and read", () => {
  expect(promotion()).toBeTypeOf("function");
});

it.each([
  [
    "member administration is unavailable on this connection",
    { available: false },
    {},
  ],
  ["the roles were last read in a failed read", {}, { status: "error" }],
  ["the roles are being read again", {}, { status: "loading" }],
  ["a role change is still pending", {}, { operation: { status: "pending" } }],
  [
    "a role change may have taken effect",
    {},
    { operation: { status: "uncertain" } },
  ],
])("offers no promotion while %s", (_name, admin, state) => {
  expect(promotion(admin, state)).toBeUndefined();
});
