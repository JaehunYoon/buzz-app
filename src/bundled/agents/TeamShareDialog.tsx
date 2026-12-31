// Share a team with its agents: send or export a copy, or list it in its
// community's Marketplace.
import { useEffect, useState } from "react";
import type { ListingAddress } from "../../features/agents/agent-share";
import { agentCardColor } from "../../features/agents/agent-card-color";
import { useAgents } from "../../features/agents/react";
import type { Agent, Agents, Team } from "../../features/agents/service";
import { CARD_PORTRAITS, drawTeamCard } from "../../features/agents/share-card";
import {
  type SharedTeamListing,
  sharedTeams,
  teamListingAddress,
  teamListingContent,
} from "../../features/agents/team-catalog";
import {
  shareableTeam,
  teamSnapshotJson,
  teamSnapshotPng,
} from "../../features/agents/team-share";
import { splitPartition } from "../../features/relay/partition";
import type { RelaySession } from "../../features/relay/session";
import { useMarketplaceListing } from "./MarketplaceListing";
import { type CardArt, loadPicture, message, ShareDialog } from "./ShareDialog";

/** The team's card as PNG bytes. As on an agent's card, pictures that keep it
 * from being read back give way to initials. */
async function cardArt(
  team: Team,
  agents: readonly Agent[],
  session: RelaySession,
): Promise<CardArt | undefined> {
  const pictures = await Promise.all(
    agents
      .slice(0, CARD_PORTRAITS)
      .map((agent) => loadPicture(agent.picture, session)),
  );
  const accentColor = agentCardColor(
    team.id,
    pictures.find((picture) => picture),
  );
  for (const shown of [pictures, []]) {
    try {
      const card = await drawTeamCard({
        name: team.name,
        members: agents.map(({ name }, index) => ({
          name,
          picture: shown[index],
        })),
        accentColor,
      });
      return { bytes: new Uint8Array(await card.arrayBuffer()), accentColor };
    } catch {
      // Try without the pictures, then give up.
    }
  }
  return undefined;
}

export function TeamShareDialog({
  team,
  agents,
  session,
  onViewListing,
  onClose,
}: {
  team: Team;
  agents: Agents;
  session: RelaySession;
  /** Opens the team as the Marketplace lists it. */
  onViewListing?: ((listing: SharedTeamListing) => void) | undefined;
  onClose(): void;
}) {
  const { snapshot, types } = useAgents(agents);
  const known = team.members.flatMap(
    (pubkey) => snapshot.agents.find((agent) => agent.pubkey === pubkey) ?? [],
  );
  const missing = team.members.length - known.length;
  // The members its card shows. An agent on another device has its setup
  // there, and one whose setup hasn't finished has none to share.
  const members = known.filter(
    (agent) => agent.place !== "elsewhere" && !agent.unfinished,
  );
  const unready = known.flatMap((agent) =>
    members.includes(agent)
      ? []
      : {
          name: agent.name,
          reason: agent.unfinished
            ? "Its setup isn’t finished."
            : "It runs on another device.",
        },
  );
  let shared: ReturnType<typeof shareableTeam> | undefined;
  let refused = "";
  try {
    shared = shareableTeam(team, members, (agent) =>
      types.find((type) => type.key === agent.type),
    );
    if (!shared.agents.length) refused = "It has no agents that can be shared.";
  } catch (reason) {
    refused = message(reason);
  }
  const copy = shared?.agents.length ? shared.team : undefined;
  const included = shared?.agents ?? [];
  const left = [...(shared?.left ?? []), ...unready];
  const [address, setAddress] = useState<ListingAddress>();
  const { viewer, communityOrigin } = splitPartition(session.scope) ?? {};
  useEffect(() => {
    if (!viewer || !communityOrigin) return;
    let live = true;
    void teamListingAddress(team, viewer, communityOrigin).then(
      (found) => live && setAddress(found),
    );
    return () => {
      live = false;
    };
  }, [team, viewer, communityOrigin]);
  // A listing holds less than a file, so a team can be too big for one alone.
  let content: string | undefined;
  let unlistable = "";
  try {
    content = copy && teamListingContent(copy, included);
  } catch (reason) {
    unlistable = message(reason);
  }
  const listing = useMarketplaceListing({
    session,
    name: team.name,
    address,
    content,
    refused: unlistable,
    note: "Anyone in this community can read the team’s and every agent’s instructions and add a copy. Memories and chats stay with you.",
    onRecord: async (listed) => {
      if (!address || !communityOrigin) return;
      const { owner, d } = address;
      await agents.recordTeamListing(
        { community: communityOrigin, owner, d },
        listed,
      );
    },
    onView:
      onViewListing &&
      ((head) => {
        const [listed] = sharedTeams([head]);
        if (listed) onViewListing(listed);
      }),
    onClose,
  });
  return (
    <ShareDialog
      noun="team"
      name={team.name}
      source={`team-share:${team.id}`}
      content={copy && teamSnapshotJson(copy)}
      artKey={included.map((agent) => agent.picture ?? "").join("\n")}
      file={
        copy && {
          png: (artwork) => teamSnapshotPng(copy, artwork),
          json: () =>
            new Blob([teamSnapshotJson(copy)], { type: "application/json" }),
        }
      }
      art={() => cardArt(team, included, session)}
      refused={refused}
      session={session}
      done={listing.done}
      onClose={onClose}
    >
      {(busy) => (
        <>
          {listing.controls(busy)}
          <div className="grid gap-1 text-body-sm text-secondary">
            {included.length > 0 && (
              <p className="m-0">
                Includes {included.map((agent) => agent.name).join(", ")}.
              </p>
            )}
            {left.map(({ name, reason }, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: agents may share names; order is stable.
              <p key={index} className="m-0 text-warning">
                {name} is left out. {reason}
              </p>
            ))}
            {missing > 0 && (
              <p className="m-0 text-warning">
                {missing === 1
                  ? "1 agent isn’t set up in this community, so it’s left out."
                  : `${missing} agents aren’t set up in this community, so they’re left out.`}
              </p>
            )}
          </div>
        </>
      )}
    </ShareDialog>
  );
}
