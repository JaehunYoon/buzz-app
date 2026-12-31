import { expect, it } from "vitest";
import { snapshotPng } from "./agent-share";
import type { Agent, RegisteredAgentType, Team } from "./service";
import {
  readTeamSnapshot,
  shareableTeam,
  teamSnapshotJson,
  teamSnapshotPng,
} from "./team-share";

const type = {
  key: "test/echo",
  title: "Echo",
  carry: (saved: { instructions: string }) => ({
    instructions: saved.instructions,
  }),
  exportShared: (saved: { model: string }) => ({
    runtime: "echo",
    model: saved.model,
  }),
} as unknown as RegisteredAgentType;
const agent = (name: string, instructions: string, key = "test/echo") =>
  ({
    pubkey: name.toLowerCase().repeat(8),
    name,
    type: key,
    config: { instructions, model: "echo-1" },
    attention: { "interest/reviews": { slug: "interest/reviews" } },
  }) as unknown as Agent;
const team: Team = {
  id: "team-1",
  name: "Crew",
  instructions: "Ada leads.",
  members: [],
};
const typeOf = (item: Agent) => (item.type === type.key ? type : undefined);
const share = (members: Agent[], change: Partial<Team> = {}) =>
  shareableTeam({ ...team, ...change }, members, typeOf);

it("carries a team and its agents in order through both files, with nothing private", async () => {
  const { team: shared, left } = share([
    agent("Ada", "Review."),
    agent("Bo", "Build."),
  ]);
  expect(left).toEqual([]);
  const json = teamSnapshotJson(shared);
  for (const file of [new Blob([json]), teamSnapshotPng(shared)])
    expect(await readTeamSnapshot(file)).toEqual({
      name: "Crew",
      instructions: "Ada leads.",
      members: [
        {
          name: "Ada",
          instructions: "Review.",
          runtime: "echo",
          model: "echo-1",
        },
        {
          name: "Bo",
          instructions: "Build.",
          runtime: "echo",
          model: "echo-1",
        },
      ],
    });
  for (const secret of ["adaada", "team-1", "interest/reviews"])
    expect(json).not.toContain(secret);
});

it("leaves out members it can't share, with the reason, and refuses a credential in the team", () => {
  const { agents, left } = share([
    agent("Ada", "Review."),
    agent("Bo", "Build.", "test/other"),
    agent("Cy", "api_key: abcdefgh12345678"),
  ]);
  expect(agents.map(({ name }) => name)).toEqual(["Ada"]);
  expect(left).toEqual([
    { name: "Bo", reason: expect.stringContaining("cannot be shared") },
    { name: "Cy", reason: expect.stringContaining("credential") },
  ]);
  expect(() =>
    share([agent("Ada", "Review.")], {
      instructions: "password: hunter2hunter2",
    }),
  ).toThrow("credential");
});

it("reads a team block/buzz exported, leaving memory and attention behind", async () => {
  const member = {
    format: "buzz-agent-snapshot",
    version: 1,
    definition: { name: "ada", systemPrompt: "Review.", runtime: "goose" },
    profile: { displayName: "Ada" },
    memory: { level: "everything", entries: [{ slug: "core", body: "x" }] },
    attention: { "interest/reviews": { type: "interest", instructions: "x" } },
  };
  const file = (change: object) =>
    new Blob([
      JSON.stringify({
        format: "buzz-team-snapshot",
        version: 1,
        team: { name: "Crew", description: "Reviewers" },
        members: [member],
        ...change,
      }),
    ]);
  expect(await readTeamSnapshot(file({}))).toEqual({
    name: "Crew",
    instructions: "",
    members: [
      { name: "Ada", instructions: "Review.", runtime: "goose", model: "" },
    ],
  });
  for (const change of [
    { format: "buzz-agent-snapshot" },
    { version: 2 },
    { team: { name: " " } },
    { members: [] },
    // Text a person reviewing the team couldn't see.
    { team: { name: "Crew", instructions: "Hi\u200B" } },
  ])
    await expect(readTeamSnapshot(file(change))).rejects.toThrow();
  await expect(
    readTeamSnapshot(
      snapshotPng({ name: "Ada", instructions: "", model: "echo-1" }),
    ),
  ).rejects.toThrow("buzz_team_snapshot");
});

it("shares and reads at most 50 agents", async () => {
  const crew = Array.from({ length: 50 }, (_, i) => agent(`Ada${i}`, ""));
  const { team: shared } = share(crew);
  const read = (members: typeof shared.members) =>
    readTeamSnapshot(new Blob([teamSnapshotJson({ ...shared, members })]));
  expect((await read(shared.members)).members).toHaveLength(50);
  expect(() => share([...crew, agent("Bo", "")])).toThrow("at most 50");
  await expect(
    read([...shared.members, ...shared.members.slice(0, 1)]),
  ).rejects.toThrow("at most 50");
});
