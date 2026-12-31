// What a team shares and exports as a buzz-team-snapshot v1 file, the format
// block/buzz defined: the team's name and instructions, and each member as the
// agent snapshot Share makes of it alone.
import {
  agentSnapshot,
  checkText,
  credentialLike,
  MAX_JSON_BYTES,
  manifestPng,
  readAgent,
  readManifest,
  record,
  type SharedDefinition,
  shareable,
  text,
} from "./agent-share";
import type { Agent, RegisteredAgentType, Team } from "./service";

/** The most agents a shared team can hold, as importing one makes them all. */
const MAX_AGENTS = 50;
const TOO_MANY = `A shared team can have at most ${MAX_AGENTS} agents.`;

/** A shared team, with its agents in order. */
export type SharedTeam = Readonly<{
  name: string;
  instructions: string;
  members: readonly SharedDefinition[];
}>;

/** A team someone shared, refused as a whole when any of it couldn't be
 * reviewed. `readMember` reads one agent from its raw entry. */
export function readTeam(
  team: Record<string, unknown>,
  members: unknown,
  readMember: (member: Record<string, unknown>) => SharedDefinition,
): SharedTeam {
  const name = text(team.name);
  if (!name) throw new Error("Team name is required");
  const instructions =
    typeof team.instructions === "string" ? team.instructions : "";
  checkText(name, instructions, "Team");
  if (!Array.isArray(members) || !members.length)
    throw new Error("The team has no agents.");
  if (members.length > MAX_AGENTS) throw new Error(TOO_MANY);
  return {
    name,
    instructions,
    members: members.map((member) => readMember(record(member))),
  };
}

/** What sharing or exporting `team` hands over: `members` are those of its
 * agents known here. One that can't be shared stays out, and `left` says why. */
export function shareableTeam(
  team: Team,
  members: readonly Agent[],
  typeOf: (agent: Agent) => RegisteredAgentType | undefined,
) {
  checkText(team.name, team.instructions, "Team");
  if ([team.name, team.instructions].some(credentialLike))
    throw new Error(
      "Its name or instructions appear to contain a credential. Remove it before sharing or exporting.",
    );
  const shared: { agent: Agent; definition: SharedDefinition }[] = [];
  const left: { name: string; reason: string }[] = [];
  for (const agent of members) {
    try {
      shared.push({ agent, definition: shareable(agent, typeOf(agent)) });
    } catch (reason) {
      left.push({
        name: agent.name,
        reason: reason instanceof Error ? reason.message : String(reason),
      });
    }
  }
  if (shared.length > MAX_AGENTS) throw new Error(TOO_MANY);
  const copy: SharedTeam = {
    name: team.name,
    instructions: team.instructions,
    members: shared.map(({ definition }) => definition),
  };
  // Each agent is within its own limit, but the file has one for them all.
  if (new Blob([teamSnapshotJson(copy)]).size > MAX_JSON_BYTES)
    throw new Error("Its agents’ instructions are too long to share together.");
  return {
    team: copy,
    agents: shared.map(({ agent }) => agent),
    left,
  };
}

/** A `.team.json` file's text, without any member's memory or attention. */
export const teamSnapshotJson = ({ name, instructions, members }: SharedTeam) =>
  JSON.stringify(
    {
      format: "buzz-team-snapshot",
      version: 1,
      team: { name, ...(instructions && { instructions }) },
      members: members.map((member) => agentSnapshot(member)),
    },
    null,
    2,
  );

/** A `.team.png`: `artwork`, a PNG, holding the team. */
export const teamSnapshotPng = (
  team: SharedTeam,
  artwork?: Uint8Array<ArrayBuffer>,
) => manifestPng("buzz_team_snapshot", teamSnapshotJson(team), artwork);

/** Reads a `.team.json` or `.team.png` snapshot. A member's attention stays
 * behind with its memory, so nothing starts waking on import unasked. */
export async function readTeamSnapshot(file: Blob): Promise<SharedTeam> {
  const snapshot = await readManifest(file, "buzz_team_snapshot");
  if (snapshot.format !== "buzz-team-snapshot")
    throw new Error("Unsupported snapshot format.");
  if (snapshot.version !== 1) throw new Error("Unsupported snapshot version.");
  return readTeam(record(snapshot.team), snapshot.members, (member) => {
    const { attention: _, ...definition } = readAgent(member);
    return definition;
  });
}
