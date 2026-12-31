// A team as its community's Marketplace lists it: NIP-AP kind 30178, whose
// version 1 content the older desktop app also publishes and reads.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { EventData } from "../relay/events";
import { catalogBody, checkText, type ListingAddress } from "./agent-share";
import {
  bytes,
  MAX_CONTENT_BYTES,
  TEAM_CATALOG_KIND,
} from "./catalog-envelope";
import { importedTeamId } from "./config-channels";
import type { Agent, Team } from "./service";
import { catalogAgent, sharedHeads } from "./shared-agents";
import { readTeam, type SharedTeam } from "./team-share";

/** What a version 1 reader admits; it skips a listing with anything longer. */
const MAX_NAME_BYTES = 256;
const MAX_INSTRUCTIONS_BYTES = 16 * 1024;
const MAX_IDENTIFIER_BYTES = 256;
const MAX_PICTURE_BYTES = 2048;

/** A team listed in a community's Marketplace. */
export type SharedTeamListing = Readonly<{
  /** `owner:d`, unique per publisher and team. */
  id: string;
  owner: string;
  team: SharedTeam;
}>;

/** Where `team` is listed in `community`. A team still saved only on this
 * device is listed under the id it gets if it moves there, so its owner finds
 * the same listing afterwards. */
export const teamListingAddress = async (
  team: Pick<Team, "id" | "revision">,
  owner: string,
  community: string,
): Promise<ListingAddress> => ({
  kind: TEAM_CATALOG_KIND,
  owner,
  d: team.revision
    ? team.id
    : await importedTeamId({
        owner,
        community,
        source: "local-team",
        sourceId: team.id,
      }),
});

/** Tells a listing's agents apart. It isn't secret which agent each is: anyone
 * who knows an agent's pubkey can compute its key. */
const memberKey = (pubkey: string) =>
  bytesToHex(sha256(utf8ToBytes(`buzz:team-catalog:member-key:v1\0${pubkey}`)));

/** `team` as a listing's content, where `agents` are its members in the same
 * order. Throws, saying why, when a listing can't hold it. */
export function teamListingContent(
  team: SharedTeam,
  agents: readonly Pick<Agent, "pubkey">[],
): string {
  const limit = (value: string, max: number, what: string) => {
    if (bytes(value) > max)
      throw new Error(`${what} too long for the Marketplace.`);
  };
  limit(team.name, MAX_NAME_BYTES, "Its name is");
  limit(team.instructions, MAX_INSTRUCTIONS_BYTES, "Its instructions are");
  const content = JSON.stringify({
    v: 1,
    name: team.name,
    ...(team.instructions.trim() && { instructions: team.instructions }),
    members: team.members.map((member, index) => {
      const { name, instructions, runtime = "", model, provider = "" } = member;
      limit(name, MAX_NAME_BYTES, `${name}’s name is`);
      limit(instructions, MAX_INSTRUCTIONS_BYTES, `${name}’s instructions are`);
      for (const setting of [runtime, model, provider])
        limit(setting, MAX_IDENTIFIER_BYTES, `${name}’s model settings are`);
      const { picture, ...rest } = member;
      return {
        member_key: memberKey(agents[index]?.pubkey ?? ""),
        ...catalogBody(
          picture && bytes(picture) <= MAX_PICTURE_BYTES ? member : rest,
        ),
      };
    }),
  });
  limit(content, MAX_CONTENT_BYTES, "Its agents’ instructions are together");
  return content;
}

/** The teams a community's catalog events currently share, by name. One that
 * a shared file would be refused for is left out. */
export function sharedTeams(events: readonly EventData[]): SharedTeamListing[] {
  return sharedHeads(events, TEAM_CATALOG_KIND)
    .flatMap(({ id, owner, body }) => {
      if (body.v !== 1) return [];
      try {
        const team = readTeam(body, body.members, (member) => {
          const agent = catalogAgent(member);
          if (!agent.name) throw new Error("Display name is required");
          checkText(agent.name, agent.instructions);
          return agent;
        });
        return [{ id, owner, team }];
      } catch {
        return [];
      }
    })
    .sort(
      (a, b) =>
        a.team.name.localeCompare(b.team.name) || a.id.localeCompare(b.id),
    );
}
