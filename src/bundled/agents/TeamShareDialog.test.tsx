// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
  Team,
} from "../../features/agents/service";
import { readTeamSnapshot } from "../../features/agents/team-share";
import { relayPartition } from "../../features/relay/partition";
import type { RelaySession } from "../../features/relay/session";
import type { EventData } from "../../features/relay/events";
import { teamListingAddress } from "../../features/agents/team-catalog";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { TeamShareDialog } from "./TeamShareDialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// jsdom has no object URLs.
URL.createObjectURL ??= () => "blob:team";
URL.revokeObjectURL ??= () => {};

const viewer = "f".repeat(64);
const community = "https://relay.example";
const agent = (
  name: string,
  n: number,
  change: Partial<Agent> = {},
): Agent => ({
  key: String(n).repeat(64),
  pubkey: String(n).repeat(64),
  name,
  type: "test/echo",
  owner: viewer,
  relay: "wss://relay.example",
  place: "here",
  config: { instructions: `${name} reviews.` },
  attention: {},
  skipped: {},
  timers: {},
  attentionEnabled: true,
  ...change,
});
const echo = {
  key: "test/echo",
  title: "Echo",
  carry: ({ instructions }: { instructions: string }) => ({ instructions }),
  exportShared: () => ({ runtime: "echo", model: "echo-1" }),
} as unknown as RegisteredAgentType;

function share(saved: Agent[], change: Partial<Team> = {}) {
  let head: EventData | undefined;
  const snapshot = { agents: saved };
  const types = [echo];
  const recorded: unknown[] = [];
  const agents = {
    recordTeamListing: async (listing: unknown, listed: boolean) => {
      // Before it is sent: a publish can land without an answer.
      if (listed) expect(head?.content ?? "").not.toContain("still leads");
      recorded.splice(0, 1, ...(listed ? [listing] : []));
    },
    subscribe: () => () => {},
    snapshot: () => snapshot,
    types: () => types,
  } as unknown as Agents;
  const upload = vi.fn(async (file: File) => ({ name: file.name }));
  const send = vi.fn((..._: unknown[]) => "sent");
  const channels = {
    channels: [
      {
        id: "d".repeat(36),
        name: "design",
        channelType: "stream",
        members: [viewer],
      },
    ],
  };
  const session = {
    viewer,
    scope: relayPartition(community, viewer),
    read: async () => (head ? [head] : []),
    outbox: {
      supports: () => true,
      ready: async () => {},
      // The relay accepts each listing at once.
      send: (event: Pick<EventData, "kind" | "content" | "tags">) => {
        head = {
          ...event,
          id: "1".repeat(64),
          pubkey: viewer,
          created_at: (head?.created_at ?? 0) + 1,
        };
        return head.id;
      },
      snapshot: () => (head ? [{ event: head, delivery: "accepted" }] : []),
      subscribe: () => () => {},
      dismiss: async () => {},
      acknowledge: async () => {},
    },
    attachments: { upload },
    messages: { send },
    directMessages: {
      available: true,
      people: async () => ({ people: [], hasMore: false }),
      delivered: async () => {},
    },
    channels: { list: () => channels, subscribeList: () => () => {} },
    media: (url: string) => url,
    profiles: { snapshot: () => new Map(), subscribe: () => () => {} },
  } as unknown as RelaySession;
  const team: Team = {
    id: "crew",
    name: "Night Shift",
    instructions: "Ada leads.",
    members: saved.map(({ pubkey }) => pubkey),
    ...change,
  };
  const onClose = vi.fn();
  const onViewListing = vi.fn();
  const dialog = (shown: Team) => (
    <TeamShareDialog
      team={shown}
      agents={agents}
      session={session}
      onViewListing={onViewListing}
      onClose={onClose}
    />
  );
  const view = render(dialog(team), { wrapper: ToastProvider });
  return {
    upload,
    send,
    team,
    onClose,
    onViewListing,
    head: () => head,
    recorded,
    edit: (next: Partial<Team>) => view.rerender(dialog({ ...team, ...next })),
  };
}
const channel = () => screen.findByRole("button", { name: /design/ });

it("sends a card holding the team and its agents to a channel", async () => {
  const user = userEvent.setup();
  const { upload, send } = share([agent("Ada", 1), agent("Bo", 2)]);
  await user.click(await channel());
  await user.click(screen.getByRole("button", { name: "Send to 1" }));
  expect(await screen.findByText(/^Sent Night Shift to/)).toBeInTheDocument();
  expect(send).toHaveBeenCalledOnce();
  const file = upload.mock.calls[0]?.[0] as File;
  expect(file.name).toBe("Night-Shift.team.png");
  // jsdom can't draw the card, which still holds the setup.
  expect(await readTeamSnapshot(file)).toMatchObject({
    name: "Night Shift",
    instructions: "Ada leads.",
    members: [
      { name: "Ada", instructions: "Ada reviews." },
      { name: "Bo", instructions: "Bo reviews." },
    ],
  });
});

it("names each agent it leaves out and why, and exports the rest", async () => {
  const user = userEvent.setup();
  const blobs: Blob[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    blobs.push(blob as Blob);
    return "blob:team";
  });
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    names.push(this.download);
  });
  const saved = [
    agent("Ada", 1),
    agent("Bo", 2, { config: { instructions: "password: hunter2hunter2" } }),
    agent("Cy", 3, { place: "elsewhere" }),
    agent("Di", 4, { place: "hosted", unfinished: true }),
  ];
  share(saved, {
    members: [...saved.map(({ pubkey }) => pubkey), "9".repeat(64)],
  });
  expect(screen.getByText(/^Includes Ada\./)).toBeInTheDocument();
  expect(screen.getByText(/^Bo is left out\..*credential/)).toBeInTheDocument();
  expect(
    screen.getByText("Cy is left out. It runs on another device."),
  ).toBeInTheDocument();
  expect(
    screen.getByText("Di is left out. Its setup isn’t finished."),
  ).toBeInTheDocument();
  expect(screen.getByText(/^1 agent isn’t set up/)).toBeInTheDocument();

  await user.click(
    screen.getByRole("button", { name: "Choose an export format" }),
  );
  await user.click(
    await screen.findByRole("menuitemradio", { name: "JSON file" }),
  );
  await user.click(
    screen.getByRole("button", { name: "Export Night Shift as a JSON file" }),
  );
  expect(await screen.findByText("Saved Night Shift.")).toBeInTheDocument();
  expect(names).toEqual(["Night-Shift.team.json"]);
  const text = (await blobs[0]?.text()) ?? "";
  expect((await readTeamSnapshot(new Blob([text]))).members).toMatchObject([
    { name: "Ada" },
  ]);
  expect(text).not.toContain("hunter2");
});

it.each([
  [
    "has a credential",
    { instructions: "password: hunter2hunter2" },
    /credential/,
  ],
  ["has no agents to share", { members: [] }, /no agents that can be shared/],
])("can't be sent or exported when the team %s", async (_, change, reason) => {
  share([agent("Ada", 1)], change);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Night Shift can’t be shared.");
  expect(alert).toHaveTextContent(reason);
  expect(
    screen.getByRole("button", { name: "Export Night Shift as a team card" }),
  ).toBeDisabled();
  expect(await channel()).toBeDisabled();
});

const toggle = async (name: string) => {
  const found = await screen.findByRole("switch", { name });
  await vi.waitFor(() =>
    expect(found).not.toHaveAttribute("aria-disabled", "true"),
  );
  return found;
};

it("publishes the team on Done, updates it once edited, and removes it", async () => {
  const user = userEvent.setup();
  const { team, head, recorded, edit, onClose, onViewListing } = share([
    agent("Ada", 1),
  ]);
  // Publishing shows what only the owner could read before.
  expect(
    await screen.findByText(/the team’s and every agent’s instructions/),
  ).toBeInTheDocument();
  await user.click(await toggle("Publish to Marketplace"));
  expect(head()).toBeUndefined();
  await user.click(screen.getByRole("button", { name: "Done" }));
  // A toast captures the pointer, which jsdom lacks; click it directly.
  fireEvent.click(await screen.findByRole("button", { name: "View" }));
  expect(onClose).toHaveBeenCalledOnce();
  const { d } = await teamListingAddress(team, viewer, community);
  expect(recorded).toEqual([{ community, owner: viewer, d }]);
  expect(onViewListing).toHaveBeenCalledWith({
    id: `${viewer}:${d}`,
    owner: viewer,
    team: expect.objectContaining({
      name: "Night Shift",
      members: [expect.objectContaining({ instructions: "Ada reviews." })],
    }),
  });

  edit({ instructions: "Ada still leads." });
  await user.click(
    await screen.findByRole("button", { name: "Update Marketplace" }),
  );
  await vi.waitFor(() => expect(head()?.content).toContain("Ada still leads."));
  await vi.waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Update Marketplace" }),
    ).toBeNull(),
  );

  await user.click(await toggle("Published to Marketplace"));
  await user.click(screen.getByRole("button", { name: "Done" }));
  await vi.waitFor(() => expect(head()?.tags).toEqual([["d", d]]));
  await vi.waitFor(() => expect(recorded).toEqual([]));
});

it("can't list a team too big for a listing, and still sends and exports it", async () => {
  share([
    agent("Ada", 1, { config: { instructions: "x".repeat(16 * 1024 + 1) } }),
  ]);
  expect(
    await screen.findByText(
      "Ada’s instructions are too long for the Marketplace.",
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("switch", { name: "Publish to Marketplace" }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(
    screen.getByRole("button", { name: "Export Night Shift as a team card" }),
  ).toBeEnabled();
  expect(await channel()).toBeEnabled();
});
