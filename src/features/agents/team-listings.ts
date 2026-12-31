// Where this device published teams in a Marketplace, saved before each
// publish is sent. Once the team is deleted or moves, or its agents leave that
// community, nothing else here says where it is still listed.
import type { AgentStore } from "./store";

export const TEAM_LISTINGS_KEY = "buzz.agents.teams.listings.v1";

/** `d` as `teamListingAddress` gives it for the publisher and community. */
export type TeamListing = Readonly<{
  community: string;
  owner: string;
  d: string;
}>;

export function teamListings(storage: AgentStore): readonly TeamListing[] {
  try {
    const stored = JSON.parse(storage.get(TEAM_LISTINGS_KEY) ?? "null") as {
      version?: unknown;
      listings?: unknown;
    } | null;
    if (stored?.version !== 1 || !Array.isArray(stored.listings)) return [];
    return (stored.listings as (Partial<TeamListing> | null)[]).filter(
      (listing): listing is TeamListing =>
        typeof listing?.community === "string" &&
        typeof listing.owner === "string" &&
        typeof listing.d === "string",
    );
  } catch {
    return [];
  }
}

/** Saves that `listing` may be listed, or no longer is; settles once saved. */
export async function recordTeamListing(
  storage: AgentStore,
  { community, owner, d }: TeamListing,
  listed: boolean,
) {
  const others = teamListings(storage).filter(
    (entry) =>
      entry.community !== community || entry.owner !== owner || entry.d !== d,
  );
  const listings = listed ? [...others, { community, owner, d }] : others;
  await storage.set(
    TEAM_LISTINGS_KEY,
    listings.length ? JSON.stringify({ version: 1, listings }) : null,
  );
}
