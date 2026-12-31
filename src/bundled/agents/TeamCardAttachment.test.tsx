// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { stubAvatarBrowserApis } from "../../features/agents/avatar-testing";
stubAvatarBrowserApis();
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
} from "../../features/agents/service";
import { teamSnapshotPng } from "../../features/agents/team-share";
import type { Navigation } from "../../features/navigation/controller";
import type { Attachment } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { teamTarget } from "./routes";
import { isTeamCard, TeamCardAttachment } from "./TeamCardAttachment";

const runs = (id: string, title: string) =>
  ({
    key: `test/${id}`,
    title,
    defaults: () => ({ config: { model: "default" } }),
    importShared: (source: { runtime?: string; model: string }) =>
      source.runtime === id ? { model: source.model } : undefined,
    adopt: (_: unknown, config: unknown) => config,
  }) as unknown as RegisteredAgentType;
const { adopt: _, ...mute } = runs("mute", "Mute");
// Mute takes no instructions, as Shared Compute doesn't.
const types = [mute, runs("echo", "Echo"), runs("notes", "Notes")];
const snapshot = { agents: [] };
const importTeam = vi.fn<Agents["importTeam"]>();
const agents = {
  subscribe: () => () => {},
  snapshot: () => snapshot,
  types: () => types,
  importTeam,
} as unknown as Agents;
const connection = { status: "ready", origin: "https://relay.example" };
const relay = {
  snapshot: () => connection,
  subscribe: () => () => {},
} as unknown as RelayData;
const card: Attachment = {
  url: "https://relay.example/media/crew.png",
  kind: "image",
  mime: "image/png",
  name: "Crew.team.png",
};
const crew = {
  name: "Crew",
  instructions: "Ada leads.",
  members: [
    {
      name: "Ada",
      instructions: "Review changes.",
      runtime: "echo",
      model: "echo-1",
    },
    {
      name: "Bo",
      instructions: "Write notes.",
      runtime: "notes",
      model: "notes-1",
    },
  ],
};
const made = (name: string, pubkey: string) => ({ name, pubkey }) as Agent;

beforeEach(() => {
  importTeam.mockReset();
  importTeam.mockImplementation(async ({ draft, name, instructions }) => ({
    id: draft,
    name,
    instructions,
    members: [],
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = vi.fn(async () => ({}));
/** Shows a card in a message holding `file`, or `team`. */
async function show(team = crew, file: Blob = teamSnapshotPng(team)) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  // jsdom's Blob doesn't survive Node's Response.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    })),
  );
  render(
    <TeamCardAttachment
      attachment={card}
      source="buzz-media://crew.png"
      agents={agents}
      relay={relay}
      navigator={{ open } as unknown as Navigation}
      canOpen={() => false}
      open={() => false}
    />,
    { wrapper: ToastProvider },
  );
}
async function review(user: ReturnType<typeof userEvent.setup>) {
  const button = await screen.findByRole("button", { name: "Add team: Crew" });
  await vi.waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
  return screen.getByRole("dialog", { name: "Crew" });
}
const part = (dialog: HTMLElement, name: string) =>
  within(within(dialog).getByRole("region", { name }));

it("claims only the team cards Share sends", () => {
  expect(isTeamCard(card)).toBe(true);
  expect(isTeamCard({ ...card, name: "Crew.agent.png" })).toBe(false);
  expect(isTeamCard({ ...card, kind: "file" })).toBe(false);
});

it("shows a sent team as its card, and adds it once everything it will follow was shown", async () => {
  const user = userEvent.setup();
  await show();
  expect(await screen.findByText("2 agents: Ada, Bo")).toBeVisible();
  const dialog = await review(user);
  expect(
    part(dialog, "Team").getByRole("textbox", { name: "Instructions" }),
  ).toHaveValue("Ada leads.");
  // Each agent starts on the harness it was shared from.
  expect(
    part(dialog, "Ada").getByRole("combobox", { name: "Harness" }),
  ).toHaveTextContent("Echo");
  expect(
    part(dialog, "Bo").getByRole("combobox", { name: "Harness" }),
  ).toHaveTextContent("Notes");
  expect(
    part(dialog, "Bo").getByRole("textbox", { name: "Instructions" }),
  ).toHaveValue("Write notes.");
  const ada = part(dialog, "Ada").getByRole("textbox", {
    name: "Instructions",
  });
  expect(ada).toHaveValue("Review changes.");
  await user.clear(ada);
  await user.type(ada, "Review small changes.");
  expect(importTeam).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Import" }));
  expect(
    await screen.findByText("Added Crew to your teams."),
  ).toBeInTheDocument();
  expect(importTeam).toHaveBeenCalledExactlyOnceWith(
    {
      draft: expect.any(String),
      name: "Crew",
      instructions: "Ada leads.",
      members: [
        {
          type: "test/echo",
          config: { model: "echo-1" },
          name: "Ada",
          instructions: "Review small changes.",
        },
        {
          type: "test/notes",
          config: { model: "notes-1" },
          name: "Bo",
          instructions: "Write notes.",
        },
      ],
    },
    expect.any(Function),
  );
  // sonner's pointer capture is missing in jsdom.
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(open).toHaveBeenCalledExactlyOnceWith(
    teamTarget(importTeam.mock.calls[0]?.[0].draft ?? ""),
  );
});

it("says which agents were added when an import stops, and finishes the same team on another try", async () => {
  const user = userEvent.setup();
  importTeam.mockImplementationOnce(async (_, onMade) => {
    onMade(0, made("Ada", "a".repeat(64)));
    throw new Error("Bo’s settings could not be saved.");
  });
  await show();
  const dialog = await review(user);
  await user.click(within(dialog).getByRole("button", { name: "Import" }));
  const alert = await within(dialog).findByRole("alert");
  expect(alert).toHaveTextContent("Bo’s settings could not be saved.");
  expect(alert).toHaveTextContent("Added to your agents so far: Ada.");
  expect(part(dialog, "Ada").getByText("Added")).toBeVisible();
  expect(part(dialog, "Bo").queryByText("Added")).not.toBeInTheDocument();
  // The team may be saved as it was sent, so another try sends the same text.
  expect(
    part(dialog, "Team").getByRole("textbox", { name: "Instructions" }),
  ).toBeDisabled();
  // Bo may exist too, and an agent can't change harness.
  for (const name of ["Ada", "Bo"])
    expect(
      part(dialog, name).getByRole("combobox", { name: "Harness" }),
    ).toBeDisabled();
  await user.click(within(dialog).getByRole("button", { name: "Try again" }));
  await vi.waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Crew" }),
    ).not.toBeInTheDocument(),
  );
  const [first, second] = importTeam.mock.calls.map(([input]) => input);
  expect(second?.draft).toBe(first?.draft);
  expect(second?.members).toEqual(["a".repeat(64), first?.members[1]]);
});

it("asks for a harness when the one an agent was shared from can’t follow its instructions", async () => {
  const user = userEvent.setup();
  const [ada, bo] = crew.members;
  if (!ada || !bo) throw new Error("Missing members");
  await show({ ...crew, members: [ada, { ...bo, runtime: "mute" }] });
  const dialog = await review(user);
  const add = within(dialog).getByRole("button", { name: "Import" });
  expect(add).toBeDisabled();
  expect(within(dialog).getByText(/Choose a harness for Bo\./)).toBeVisible();
  await user.click(
    part(dialog, "Bo").getByRole("combobox", { name: "Harness" }),
  );
  expect(await screen.findByRole("option", { name: "Notes" })).toBeVisible();
  expect(screen.queryByRole("option", { name: "Mute" })).toBeNull();
  await user.click(screen.getByRole("option", { name: "Echo" }));
  await user.click(add);
  await vi.waitFor(() =>
    expect(importTeam.mock.calls[0]?.[0].members[1]).toMatchObject({
      type: "test/echo",
      config: { model: "default" },
    }),
  );
});

it("counts the team's instructions, as edited, among those an agent's harness must follow", async () => {
  const user = userEvent.setup();
  const [ada, bo] = crew.members;
  if (!ada || !bo) throw new Error("Missing members");
  await show({
    ...crew,
    members: [ada, { ...bo, instructions: "", runtime: "mute" }],
  });
  const dialog = await review(user);
  const add = within(dialog).getByRole("button", { name: "Import" });
  const harness = () =>
    part(dialog, "Bo").getByRole("combobox", { name: "Harness" });
  const team = part(dialog, "Team").getByRole("textbox", {
    name: "Instructions",
  });
  expect(harness()).toHaveTextContent("Choose");
  expect(add).toBeDisabled();
  // With nothing to follow at all, Mute can run Bo.
  await user.clear(team);
  await user.click(harness());
  await user.click(await screen.findByRole("option", { name: "Mute" }));
  expect(add).toBeEnabled();
  await user.type(team, "Bo leads.");
  expect(harness()).toHaveTextContent("Choose");
  expect(add).toBeDisabled();
});

it("shows the picture when the file holds no team", async () => {
  await show(crew, new Blob(["not a card"], { type: "image/png" }));
  expect(await screen.findByRole("img", { name: "Crew" })).toHaveAttribute(
    "src",
    "buzz-media://crew.png",
  );
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});
