// A team listed in the Marketplace, opened beside it: who shared it, and all
// its agents would follow, with one action to add it.
import { type RefObject, useEffect, useRef, useState } from "react";
import { unshare } from "../../features/agents/agent-share";
import { TEAM_CATALOG_KIND } from "../../features/agents/catalog-envelope";
import type {
  Agents,
  RegisteredAgentType,
  Team,
} from "../../features/agents/service";
import { ProfileBackdrop } from "../../features/profiles/ProfileBackdrop";
import hero from "../../features/profiles/ProfileHero.module.css";
import { splitPartition } from "../../features/relay/partition";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import {
  Sharer,
  SharedInstructions,
  type SharedTeamSelection,
} from "./AgentBrowse";
import { TeamCrew, useAgentPortraitSource } from "./AgentCard";
import pageStyles from "./AgentsPage.module.css";
import { message } from "./ShareDialog";
import { TeamImportDialog } from "./TeamImportDialog";

export function SharedTeamPanel({
  selection: { listing, session, community },
  agents,
  types,
  onImported,
  onRemoved,
  openSettings,
}: {
  selection: SharedTeamSelection;
  agents: Agents;
  /** The types an import can be, which run on this computer. */
  types: readonly RegisteredAgentType[];
  onImported(team: Team): void;
  /** Its owner took it out of the Marketplace. */
  onRemoved(): void;
  openSettings?: ((section: string) => void) | undefined;
}) {
  const { owner, team } = listing;
  const [adding, setAdding] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [removing, setRemoving] = useState(false);
  const remove = useRef<HTMLButtonElement>(null);
  const { src: backdrop } = useAgentPortraitSource(
    team.members[0] ?? team,
    community,
  );
  return (
    <div className={pageStyles.detailsScroll}>
      <section
        className={`${hero.hero} ${hero.panelHero}`}
        aria-label={`${team.name} identity`}
      >
        <ProfileBackdrop src={backdrop} />
        <TeamCrew
          members={team.members.map((member) => ({ ...member, community }))}
        />
        <h2 className="m-0 text-heading text-center break-words">
          {team.name}
        </h2>
        <div className={hero.actions}>
          <Button
            ref={trigger}
            variant={backdrop ? "glass" : "subtle"}
            size="sm"
            shape="control"
            onClick={() => setAdding(true)}
          >
            Add team
          </Button>
          {session.viewer === owner && (
            <Button
              ref={remove}
              variant={backdrop ? "glass" : "subtle"}
              size="sm"
              shape="control"
              onClick={() => setRemoving(true)}
            >
              Remove from Marketplace
            </Button>
          )}
        </div>
      </section>
      <section>
        <InlineHeader title="About" />
        <SettingsGroup>
          <PreferenceRow
            title="Shared by"
            trailing={
              <Sharer pubkey={owner} session={session} community={community} />
            }
          />
          <PreferenceRow title="Agents" trailing={team.members.length} />
        </SettingsGroup>
      </section>
      <SharedInstructions title="Team instructions" value={team.instructions} />
      {team.members.map((member, index) => (
        <SharedInstructions
          // biome-ignore lint/suspicious/noArrayIndexKey: agents may share names; order is stable.
          key={index}
          title={member.name}
          subtitle={member.model || undefined}
          value={member.instructions}
        />
      ))}
      {adding && (
        <TeamImportDialog
          shared={team}
          agents={agents}
          types={types}
          onImported={onImported}
          openSettings={openSettings}
          onClose={() => setAdding(false)}
          finalFocus={trigger}
        />
      )}
      {removing && (
        <RemoveListing
          selection={{ listing, session, community }}
          agents={agents}
          onRemoved={onRemoved}
          onClose={() => setRemoving(false)}
          finalFocus={remove}
        />
      )}
    </div>
  );
}

/** Asks before its owner takes a listing down. It needs only the listing, so it
 * also works for a team that is no longer on this computer. */
function RemoveListing({
  selection: { listing, session },
  agents,
  onRemoved,
  onClose,
  finalFocus,
}: {
  selection: SharedTeamSelection;
  agents: Agents;
  onRemoved(): void;
  onClose(): void;
  finalFocus: RefObject<HTMLButtonElement | null>;
}) {
  const { id, owner, team } = listing;
  const notify = useToastNotification();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<AbortController>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  const run = async () => {
    const controller = new AbortController();
    const { signal } = controller;
    attempt.current = controller;
    setPending(true);
    setError("");
    const d = id.slice(owner.length + 1);
    try {
      await unshare(session, { kind: TEAM_CATALOG_KIND, owner, d }, signal);
    } catch (reason) {
      if (signal.aborted) return;
      setPending(false);
      setError(`Couldn’t remove ${team.name}. ${message(reason)}`);
      return;
    }
    const place = splitPartition(session.scope);
    // Left on record, it would keep the team from being deleted while this
    // community is offline.
    if (place)
      await agents
        .recordTeamListing(
          { community: place.communityOrigin, owner, d },
          false,
        )
        .catch(() => {});
    if (signal.aborted) return;
    notify(`Removed ${team.name} from the Marketplace.`, "success");
    onRemoved();
  };
  return (
    <AlertDialog
      title={`Remove ${team.name} from the Marketplace?`}
      description="People in this community can no longer find it or add a copy. Your team, and copies people already added, stay as they are."
      pending={pending}
      finalFocus={finalFocus}
      onClose={onClose}
      actions={
        <>
          <Button disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            loading={pending}
            onClick={() => void run()}
          >
            {error ? "Try again" : "Remove"}
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className="m-0 text-body-sm text-danger">
          {error}
        </p>
      )}
    </AlertDialog>
  );
}
