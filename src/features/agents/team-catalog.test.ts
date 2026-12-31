import { expect, it } from "vitest";
import type { EventData } from "../relay/events";
import { sharedTeams, teamListingContent } from "./team-catalog";
import type { SharedTeam } from "./team-share";

const owner = "cd".repeat(32);
const event = (
  id: string,
  created_at: number,
  content: string,
  tags = [
    ["d", "crew"],
    ["shared", "true"],
  ],
): EventData => ({
  id: id.repeat(64),
  pubkey: owner,
  created_at,
  kind: 30178,
  tags,
  content,
});
const crew: SharedTeam = {
  name: "Crew",
  instructions: "Ada leads.",
  members: [
    {
      name: "Ada",
      picture: "https://media.example/ada.png",
      instructions: "Review.",
      runtime: "goose",
      model: "echo-1",
    },
    { name: "Bo", instructions: "", runtime: "goose", model: "route:fast" },
  ],
};
const agents = [{ pubkey: "1".repeat(64) }, { pubkey: "2".repeat(64) }];

it("lists what a team published, without saying which agents it came from", () => {
  const content = teamListingContent(crew, agents);
  expect(sharedTeams([event("a", 1, content)])).toEqual([
    { id: `${owner}:crew`, owner, team: crew },
  ]);
  for (const { pubkey } of agents) expect(content).not.toContain(pubkey);
});

it("hides an older listing behind a removed or refused newer one", () => {
  const listed = event("a", 1, teamListingContent(crew, agents));
  const body = JSON.parse(listed.content);
  const newer = (change: object) =>
    event("b", 2, JSON.stringify({ ...body, ...change }));
  expect(sharedTeams([listed, newer({ name: "Night" })])).toMatchObject([
    { team: { name: "Night" } },
  ]);
  expect(
    sharedTeams([listed, event("b", 2, listed.content, [["d", "crew"]])]),
  ).toEqual([]);
  for (const change of [
    { v: 2 },
    { members: [] },
    { members: Array(51).fill(body.members[0]) },
    // Text a person reviewing the team couldn't see.
    { instructions: "Hi\u200B" },
    { members: [{ ...body.members[0], system_prompt: "Hi\u200B" }] },
    { members: [{ system_prompt: "No name." }] },
  ])
    expect(sharedTeams([listed, newer(change)])).toEqual([]);
  // A picture a viewer shouldn't load is dropped; the team stays.
  const member = { ...body.members[0], avatar_url: "http://media.example/a" };
  expect(
    sharedTeams([newer({ members: [member] })])[0]?.team.members[0],
  ).not.toHaveProperty("picture");
});

it("refuses a team a listing can't hold, saying what is too long", () => {
  const ada = crew.members[0] as SharedTeam["members"][number];
  const content = (change: Partial<SharedTeam>) => () =>
    teamListingContent({ ...crew, ...change }, agents);
  const long = "x".repeat(16 * 1024 + 1);
  expect(content({ instructions: long })).toThrow("Its instructions are");
  expect(content({ members: [{ ...ada, instructions: long }] })).toThrow(
    "Ada’s instructions are",
  );
  // 86 characters, within an agent's name limit, but 258 bytes.
  expect(content({ members: [{ ...ada, name: "語".repeat(86) }] })).toThrow(
    "name is",
  );
  expect(
    content({
      members: Array(4).fill({ ...ada, instructions: long.slice(1) }),
    }),
  ).toThrow("together");
});
