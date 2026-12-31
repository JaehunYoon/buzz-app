// Browse: the agents and teams this community's members have shared, each
// importable as a copy, and searchable by name, sharer, model or members, and
// instructions. The catalog is read a page at a time, and to its end while searching.
import type { AvatarPlayRequest } from "../../features/profiles/avatar-play";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  checkText,
  type SharedDefinition,
  type SnapshotDefinition,
  shareable,
} from "../../features/agents/agent-share";
import { plural } from "../../features/agents/attention";
import type { ImportedAttention } from "../../features/agents/snapshot-attention";
import { useAgents } from "../../features/agents/react";
import { flushSync } from "react-dom";
import {
  sharedCatalog,
  useSharedCatalog,
} from "../../features/agents/shared-catalog";
import {
  searchSharedAgents,
  searchSharedTeams,
} from "../../features/agents/shared-agent-search";
import {
  type SharedTeamListing,
  sharedTeams,
} from "../../features/agents/team-catalog";
import { useSharerNames } from "../../features/agents/use-sharer-names";
import { MatchedLabel } from "../../features/search/MatchedLabel";
import { ModelIcon } from "../../features/agents/ModelPicker";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
} from "../../features/agents/service";
import {
  type SharedAgent,
  sharedAgents,
} from "../../features/agents/shared-agents";
import {
  useProfileGeneration,
  useRelayConnection,
} from "../../features/relay/react";
import { useReauthorizedRetry } from "../../features/relay/RecoveryNotice";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { RobotIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Select } from "../../shared/design-system/ui/Select";
import { Tooltip } from "../../shared/design-system/ui/Tooltip";
import {
  useAvatarAnimation,
  useAvatarPreview,
} from "../../features/profiles/use-avatar-preview";
import {
  usePlayOnOpen,
  usePlayWhilePointedAt,
} from "../../features/profiles/use-pointed-play";
import {
  canonicalPublicKey,
  formatPublicKey,
} from "../../shared/identity/public-key";
import { AgentCardBackdrop, AgentPortrait, TeamCardContent } from "./AgentCard";
import { PackedAgentAvatar, PackedAvatarsTogether } from "./PackedAgentAvatar";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { AgentInstructions } from "../../features/agents/AgentInstructions";
import { SettingsSectionLink } from "../../features/navigation/SettingsSectionLink";
import { ProfileBackdrop } from "../../features/profiles/ProfileBackdrop";
import { agentAvatars } from "../../features/agents/avatar-packs";
import hero from "../../features/profiles/ProfileHero.module.css";
import pageStyles from "./AgentsPage.module.css";
import cardStyles from "./AgentCard.module.css";
import styles from "./AgentBrowse.module.css";

type Importing = Readonly<{
  agents: Agents;
  /** The types an import can be, which run on this computer. */
  types: readonly RegisteredAgentType[];
  onImported(agent: Agent): void;
  /** Opens an agent of yours that an import would only copy. */
  onOpen?: ((agent: Agent) => void) | undefined;
  /** Opens a Settings section, such as Manage plugins. */
  openSettings?: ((section: string) => void) | undefined;
}>;

type SelectedIn = {
  session: RelaySession;
  community: string | undefined;
};
export type SharedAgentSelection = SelectedIn & { agent: SharedAgent };
export type SharedTeamSelection = SelectedIn & { listing: SharedTeamListing };
export type SharedSelection = SharedAgentSelection | SharedTeamSelection;
type Selection = {
  selectedId?: string | undefined;
  onSelect(selection: SharedSelection, trigger: HTMLButtonElement): void;
};
type Search = {
  /** What the Marketplace's search field holds. */
  query?: string;
};

export function AgentBrowse({
  relay,
  ...selection
}: Selection & Search & { relay: RelayData }) {
  const connection = useRelayConnection(relay);
  if (connection.status !== "ready")
    return <p>Connect to a community to browse shared agents and teams.</p>;
  // A new session (another community) starts over from the first page.
  return (
    <SharedAgentList
      key={connection.generation}
      session={connection.session}
      community={connection.origin}
      {...selection}
    />
  );
}

function SharedAgentList({
  session,
  community,
  query = "",
  selectedId,
  onSelect,
}: Selection &
  Search & {
    session: RelaySession;
    community: string | undefined;
  }) {
  const catalog = sharedCatalog(session);
  const { events, loading, failed, complete } = useSharedCatalog(catalog);
  const searching = !!query.trim();
  // Retrying reads where the failed read stopped: on to the end while
  // searching, else the page that failed.
  const [attempt, setAttempt] = useState(0);
  const reauthorized = useReauthorizedRetry(session.recovery, () =>
    setAttempt((value) => value + 1),
  );
  const read = (load: () => Promise<unknown>) => {
    const refused = reauthorized.begin();
    void load().then((problem) => problem && refused(problem));
  };
  // Each visit reads the catalog afresh, from its first page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Runs once per session.
  useEffect(() => read(() => catalog.refresh()), [catalog]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry or a new search reruns this read.
  useEffect(() => {
    if (!attempt && !searching) return;
    read(() =>
      searching
        ? catalog.all()
        : events.length
          ? catalog.more()
          : catalog.refresh(),
    );
    // A search cleared or left stops reading the rest of the catalog.
    return searching ? () => catalog.release() : undefined;
  }, [catalog, searching, attempt]);
  // Kept while typing: each listing's text is checked as it is read.
  const agents = useMemo(() => sharedAgents(events), [events]);
  const listings = useMemo(() => sharedTeams(events), [events]);
  const sharers = useSharerNames(
    session,
    [...agents, ...listings].map(({ owner }) => owner),
  );
  const sharer = (pubkey: string) => {
    const profile = sharers.profile(pubkey);
    return (
      profile && [profile.name, profile.username].filter(Boolean).join(" ")
    );
  };
  const results = searchSharedAgents(agents, query, sharer);
  const teams = searchSharedTeams(listings, query, sharer);
  const grid = useRef<HTMLDivElement>(null);
  // A selection made elsewhere, such as View on a published agent, scrolls to
  // its card once the card is here; one chosen in the grid is in view already.
  const shown = useRef<string>(undefined);
  const present =
    results.some(({ agent }) => agent.id === selectedId) ||
    teams.some(({ listing }) => listing.id === selectedId);
  useEffect(() => {
    if (!present || shown.current === selectedId) return;
    shown.current = selectedId;
    grid.current
      ?.querySelector<HTMLElement>("[data-selected]")
      ?.scrollIntoView({ block: "center" });
  }, [present, selectedId]);
  // "No match" waits for the whole catalog and for who shared it, so it is
  // never said of listings or creators not read yet.
  const answered = complete && sharers.settled && !sharers.failed;
  const noMatch = searching && answered && !results.length && !teams.length;
  const problem = failed
    ? events.length
      ? "Some shared agents or teams didn’t load."
      : "Couldn’t load shared agents and teams."
    : searching && sharers.failed
      ? "Couldn’t check who shared these agents."
      : undefined;
  return (
    <div className="flex flex-col gap-section-gap">
      {loading && !events.length && (
        <p role="status">Loading shared agents and teams…</p>
      )}
      {searching && (
        <p role="status" className="sr-only">
          {answered || problem
            ? [
                teams.length && plural(teams.length, "team"),
                (results.length || !teams.length) &&
                  plural(results.length, "agent"),
              ]
                .filter(Boolean)
                .join(" and ")
            : "Searching all shared agents and teams…"}
        </p>
      )}
      {problem && (
        <div role="alert">
          <p>{problem}</p>
          <Button
            onClick={() =>
              failed ? setAttempt((value) => value + 1) : sharers.retry()
            }
          >
            Try again
          </Button>
        </div>
      )}
      {!searching &&
        !loading &&
        !failed &&
        !agents.length &&
        !listings.length && (
          <p>No shared agents or teams found in this community yet.</p>
        )}
      {noMatch && (
        <EmptyState
          icon={<RobotIcon size={24} />}
          title="No agents or teams match"
          description="Try another name, creator, or what it does."
        />
      )}
      <div ref={grid} className="flex flex-col gap-section-gap">
        {teams.length > 0 && (
          <section aria-label="Teams">
            <InlineHeader title="Teams" />
            <div className={cardStyles.grid}>
              {teams.map(({ listing, positions }) => {
                const { id, owner, team } = listing;
                const sharer = sharers.profile(owner)?.name;
                return (
                  <SurfaceButton
                    key={id}
                    className={cardStyles.card}
                    aria-label={
                      sharer ? `${team.name}, by ${sharer}` : team.name
                    }
                    aria-current={selectedId === id || undefined}
                    data-selected={selectedId === id || undefined}
                    onClick={(event) => {
                      shown.current = id;
                      onSelect(
                        { listing, session, community },
                        event.currentTarget,
                      );
                    }}
                  >
                    <TeamCardContent
                      name={
                        <MatchedLabel label={team.name} positions={positions} />
                      }
                      members={team.members.map((member) => ({
                        ...member,
                        community,
                      }))}
                      sharer={sharer}
                    />
                  </SurfaceButton>
                );
              })}
            </div>
          </section>
        )}
        {results.length > 0 && (
          <section aria-label="Agents">
            {teams.length > 0 && <InlineHeader title="Agents" />}
            <div className={cardStyles.grid}>
              {results.map(({ agent, positions }) => {
                const sharer = sharers.profile(agent.owner)?.name;
                return (
                  <SharedAgentCard
                    key={agent.id}
                    agent={agent}
                    community={community}
                    name={
                      <MatchedLabel label={agent.name} positions={positions} />
                    }
                    sharer={sharer}
                    // Who shared it tells apart agents with the same name.
                    aria-label={
                      sharer ? `${agent.name}, by ${sharer}` : agent.name
                    }
                    aria-current={selectedId === agent.id || undefined}
                    data-selected={selectedId === agent.id || undefined}
                    onClick={(event) => {
                      shown.current = agent.id;
                      onSelect(
                        { agent, session, community },
                        event.currentTarget,
                      );
                    }}
                  />
                );
              })}
            </div>
          </section>
        )}
      </div>
      {!searching && !complete && !failed && events.length > 0 && (
        <Button disabled={loading} onClick={() => read(() => catalog.more())}>
          Load more
        </Button>
      )}
    </div>
  );
}

export function SharedAgentPanel({
  selection,
  ...importing
}: Importing & { selection: SharedAgentSelection }) {
  const { agent, session, community } = selection;
  const pack = agentAvatars.find((item) => item.url === agent.picture);
  const picture = useAvatarPreview(
    pack ? "" : (agent.picture ?? ""),
    community,
    "small",
  );
  const backdrop = pack?.preview ?? picture;
  // As an owned agent's details: once when it opens, then when pointed at.
  const [portrait, play, point] = usePlayOnOpen<HTMLSpanElement>(agent.picture);
  const animation = useAvatarAnimation(
    pack ? undefined : agent.picture,
    community,
    undefined,
    play,
  );
  return (
    <div className={pageStyles.detailsScroll}>
      <section
        className={`${hero.hero} ${hero.panelHero}`}
        aria-label={`${agent.name} identity`}
      >
        <PackedAvatarsTogether>
          <ProfileBackdrop src={backdrop} animation={animation}>
            {pack ? (
              <PackedAgentAvatar avatar={pack} fit="cover" play={play} />
            ) : undefined}
          </ProfileBackdrop>
          <span
            ref={portrait}
            {...point}
            className={pageStyles.identityPortrait}
          >
            <AgentPortrait
              agent={agent}
              community={community}
              animation={animation}
              play={pack ? play : undefined}
            />
          </span>
        </PackedAvatarsTogether>
        <h2 className="m-0 text-heading text-center break-words">
          {agent.name}
        </h2>
        <div className={hero.actions}>
          <ImportShared
            key={agent.id}
            shared={agent}
            variant={backdrop ? "glass" : "subtle"}
            {...importing}
          />
        </div>
      </section>
      <section>
        <InlineHeader title="About" />
        <SettingsGroup>
          <PreferenceRow
            title="Shared by"
            trailing={
              <Sharer
                pubkey={agent.owner}
                session={session}
                community={community}
              />
            }
          />
          <PreferenceRow
            title="Model"
            trailing={
              <span className={styles.fact}>
                <ModelIcon model={agent.model} />
                {agent.model || "Not given"}
              </span>
            }
          />
        </SettingsGroup>
      </section>
      <SharedInstructions value={agent.instructions} />
    </div>
  );
}

/** What a shared agent or team will follow, cut short until asked for. */
export function SharedInstructions({
  value,
  title = "Instructions",
  subtitle,
}: {
  value: string;
  title?: string;
  subtitle?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const long = value.length > 320 || value.split("\n").length > 5;
  return (
    <div className={styles.details}>
      <InlineHeader title={title} subtitle={subtitle} />
      <section
        id={id}
        className={styles.instructions}
        data-collapsed={long && !expanded ? "" : undefined}
        aria-label={title}
      >
        {value || "No instructions included."}
      </section>
      {long && (
        <div className={styles.instructionsAction}>
          <Button
            variant="subtle"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "See less" : "See more"}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Who shared it, by their profile; the key itself is a hover away. */
export function Sharer({
  pubkey,
  session,
  community,
}: {
  pubkey: string;
  session: RelaySession;
  community: string | undefined;
}) {
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const profileGeneration = useProfileGeneration(session.profiles);
  useEffect(() => {
    void profileGeneration;
    void session.profiles.ensure([pubkey]).catch(() => {});
  }, [session, pubkey, profileGeneration]);
  const profile = profiles.get(pubkey);
  const picture = useAvatarPreview(profile?.picture ?? "", community, "small");
  const npub = canonicalPublicKey(pubkey) ?? pubkey;
  const name =
    profile && !profile.nameIsFallback
      ? profile.name
      : (formatPublicKey(pubkey) ?? pubkey);
  return (
    <Tooltip content={npub}>
      <span
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need access to the key in the tooltip.
        tabIndex={0}
        className={styles.fact}
      >
        <Avatar src={picture} alt="" fallback={name} size="small" />
        <span className="truncate">{name}</span>
      </span>
    </Tooltip>
  );
}

/** The panel keeps one action; configuration belongs to the import dialog. */
function ImportShared({
  variant,
  ...props
}: Importing & { shared: SharedAgent; variant: "glass" | "subtle" }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={trigger}
        variant={variant}
        size="sm"
        shape="control"
        onClick={() => setOpen(true)}
      >
        Import
      </Button>
      {open && (
        <SharedImportDialog
          {...props}
          onClose={() => setOpen(false)}
          finalFocus={trigger}
        />
      )}
    </>
  );
}

/** Imports a shared definition as a new agent, from the marketplace or a file. */
/** A shared agent as a card; its portrait plays while pointed at, as an owned
 * agent's does. */
function SharedAgentCard({
  agent,
  community,
  name,
  sharer,
  ...props
}: Pick<
  ComponentProps<typeof SurfaceButton>,
  "aria-current" | "aria-label" | "onClick"
> &
  Pick<
    ComponentProps<typeof SharedAgentCardContent>,
    "agent" | "community" | "name" | "sharer"
  >) {
  const [play, point] = usePlayWhilePointedAt({});
  return (
    <SurfaceButton
      {...props}
      {...point}
      className={`${cardStyles.card} ${cardStyles.agentCard}`}
    >
      <SharedAgentCardContent
        agent={agent}
        community={community}
        name={name}
        sharer={sharer}
        play={play}
      />
    </SurfaceButton>
  );
}

/** A shared agent's card face, in the Marketplace and in conversations. */
export function SharedAgentCardContent({
  agent,
  community,
  action,
  name,
  sharer,
  play,
}: {
  agent: Pick<SharedDefinition, "name" | "picture" | "model">;
  community: string | undefined;
  /** Conversation cards offer an action in place of model metadata. */
  action?: ReactNode;
  /** The name as shown, such as with a search's match underlined. */
  name?: ReactNode;
  /** Who shared it, when known. */
  sharer?: string | undefined;
  /** Each new value plays an animated portrait once. */
  play?: AvatarPlayRequest | undefined;
}) {
  return (
    <>
      <AgentCardBackdrop agent={agent} community={community} />
      <span className={cardStyles.portrait} aria-hidden="true">
        <AgentPortrait agent={agent} community={community} play={play} />
      </span>
      <span className={cardStyles.identity}>
        <span className={`${cardStyles.name} text-label`}>
          {name ?? agent.name}
        </span>
        {sharer && (
          <span className={`${cardStyles.sharer} text-body-sm`}>
            by {sharer}
          </span>
        )}
        {action ?? (
          <span className={cardStyles.detail}>
            <ModelIcon model={agent.model} />
            <span className={cardStyles.detailText}>
              {agent.model || "Shared agent"}
            </span>
          </span>
        )}
      </span>
    </>
  );
}

/** What a snapshot's attention will wake the imported agent for. */
function ImportedWakes({ attention }: { attention: ImportedAttention }) {
  const values = Object.entries(attention);
  const interests = values.filter(([, value]) => value.type === "interest");
  const watches = values.length - interests.length;
  const titles = interests.map(
    ([slug, value]) =>
      (value.type === "interest" && value.title) ||
      slug.slice("interest/".length),
  );
  return (
    <p className="m-0 text-body-sm text-secondary">
      {`Also imports ${plural(interests.length, "Interest")} (${titles.join(", ")}) and ${plural(watches, "watch")}. Its timers start over from now, and its watches match only new events.`}
    </p>
  );
}

/** Whether importing `shared` would only copy `agent` again. */
function copies(
  shared: SharedDefinition,
  agent: Agent,
  type: RegisteredAgentType | undefined,
) {
  try {
    const own = shareable(agent, type);
    // Pictures are left out: a built-in avatar's address can differ.
    return (
      own.name === shared.name &&
      own.instructions === shared.instructions &&
      own.runtime === shared.runtime &&
      own.model === shared.model &&
      (own.provider ?? "") === (shared.provider ?? "")
    );
  } catch {
    return false;
  }
}

/** Why Import has no type to import as: agents run only in the desktop app,
 * they could not load, their types are still registering, or no harness that
 * runs agents on this computer is available. Only the last has a remedy in
 * Settings, and it has more than one cause: every agent plugin is off, only a
 * hosted type (one its provider runs, so it cannot take an imported key) is
 * on, or a plugin that is on failed to activate. The snapshot being ready
 * says the inventory loaded, not that a plugin activated, so this names what
 * is missing rather than why. */
export function NoImportTypes({
  agents,
  openSettings,
}: Pick<Importing, "agents" | "openSettings">) {
  const { snapshot } = useAgents(agents);
  if (snapshot.status === "loading")
    return (
      <LoadingRegion pending label="Loading agent types…">
        {null}
      </LoadingRegion>
    );
  return (
    <p className="m-0 text-body-sm text-secondary">
      {snapshot.status === "unavailable" ? (
        // As the Agents page's own empty state words it.
        "Agents runs in the desktop app. Open Buzz there to import one."
      ) : snapshot.status === "error" ? (
        `Agents could not load. ${snapshot.error ?? "Try again."}`
      ) : (
        <>
          No harness that runs agents on this computer is available. Check{" "}
          <SettingsSectionLink section="plugins" open={openSettings}>
            Manage plugins
          </SettingsSectionLink>
          .
        </>
      )}
    </p>
  );
}

/** What a shared agent will run on here: a type's key, or "" while none is
 * chosen, and that type's config. */
export type SharedHarness = Readonly<{ type: string; config?: unknown }>;

/** Those of `types` that would follow `instructions`: one that can't take any
 * would drop them. */
export const followingTypes = (
  types: readonly RegisteredAgentType[],
  instructions: string,
) => (instructions.trim() ? types.filter((type) => type.adopt) : types);

/** The first of `types` that can run `shared` as it was shared. */
export function sharedHarness(
  shared: SharedDefinition,
  types: readonly RegisteredAgentType[],
): SharedHarness {
  for (const type of followingTypes(types, shared.instructions)) {
    const config = type.importShared?.(shared);
    if (config !== undefined) return { type: type.key, config };
  }
  return { type: "" };
}

/** Chooses the harness and model a shared agent is imported with. */
export function HarnessChooser({
  shared,
  instructions,
  types,
  value,
  disabled,
  onChange,
}: {
  shared: SharedDefinition;
  /** All it would follow, its team's too, as edited; only types that can are
   * offered. */
  instructions: string;
  types: readonly RegisteredAgentType[];
  value: SharedHarness;
  disabled: boolean;
  onChange(value: SharedHarness): void;
}) {
  const { type, config } = value;
  const offered = followingTypes(types, instructions);
  const chosen = offered.find((item) => item.key === type);
  const unable = types.filter((item) => !offered.includes(item));
  const Model = chosen?.CreateModel;
  const choose = (key: string) => {
    const next = types.find((item) => item.key === key);
    onChange({
      type: key,
      config: next?.importShared?.(shared) ?? next?.defaults().config,
    });
  };
  return (
    <SettingsGroup>
      <PreferenceRow
        title="Harness"
        subtitle={
          !chosen && unable.length > 0
            ? `${new Intl.ListFormat().format(unable.map((item) => item.title))} can’t follow instructions.`
            : undefined
        }
        trailing={
          <Select
            // One that loses its chosen option picks its first value instead,
            // which would swap the harness unasked.
            key={offered.length}
            label="Harness"
            variant="compact"
            align="end"
            placeholder="Choose"
            value={chosen ? type : ""}
            disabled={disabled}
            groups={[
              {
                label: "",
                options: offered.map((item) => ({
                  value: item.key,
                  label: item.title,
                })),
              },
            ]}
            onValueChange={choose}
          />
        }
      />
      {Model && (
        <PreferenceRow
          title="Model"
          trailing={
            <Model
              key={type}
              config={config}
              disabled={disabled}
              onChange={(config) => onChange({ type, config })}
            />
          }
        />
      )}
    </SettingsGroup>
  );
}

export function SharedImportDialog({
  shared,
  agents,
  types,
  onImported,
  onOpen,
  openSettings,
  onClose,
  finalFocus,
}: Importing & {
  shared: SnapshotDefinition;
  onClose(): void;
  finalFocus: React.RefObject<HTMLButtonElement | null>;
}) {
  const { snapshot, types: known } = useAgents(agents);
  const body = useRef<HTMLDivElement>(null);
  const [initial] = useState(() => sharedHarness(shared, types));
  const [{ type, config }, setHarness] = useState(initial);
  const [instructions, setInstructions] = useState(shared.instructions);
  const [pending, setPending] = useState(false);
  // Anything changed from what was shared; Undo brings it back.
  const edited =
    type !== initial.type ||
    JSON.stringify(config) !== JSON.stringify(initial.config) ||
    instructions !== shared.instructions;
  const undo = () => {
    // Undo goes with the edit; focus starts over at the first field.
    flushSync(() => {
      setHarness(initial);
      setInstructions(shared.instructions);
      setError("");
    });
    body.current?.querySelector<HTMLElement>("[role='combobox']")?.focus();
  };
  // An agent you already have, the same in everything this would copy.
  const existing = edited
    ? undefined
    : snapshot.agents.find((agent) =>
        copies(
          shared,
          agent,
          known.find((type) => type.key === agent.type),
        ),
      );
  const [error, setError] = useState("");
  // What block/buzz refuses, such as hidden characters in what is shown here.
  let refused = "";
  try {
    checkText(shared.name, instructions);
  } catch (reason) {
    refused = reason instanceof Error ? reason.message : String(reason);
  }
  const chosen = followingTypes(types, instructions).find(
    (item) => item.key === type,
  );
  const run = async () => {
    if (!chosen || pending || refused) return;
    setPending(true);
    setError("");
    try {
      const { agent } = await agents.port({
        source: "shared",
        type: chosen.key,
        name: shared.name,
        ...(shared.picture ? { picture: shared.picture } : {}),
        instructions,
        ...(config !== undefined ? { config } : {}),
        ...(shared.attention ? { attention: shared.attention } : {}),
      });
      onImported(agent);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setPending(false);
    }
  };
  return (
    <Dialog
      open
      title={shared.name}
      description={
        existing
          ? "You already have this agent."
          : edited
            ? "Edited. Changes only affect your copy."
            : "Import it as is, or edit anything below first. Changes only affect your copy."
      }
      footerGap="compact"
      finalFocus={finalFocus}
      preventClose={pending}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      leadingActions={
        edited && (
          <Button variant="ghost" disabled={pending} onClick={undo}>
            Undo changes
          </Button>
        )
      }
      actions={
        <>
          {!(existing && onOpen) && (
            <Button disabled={pending} onClick={onClose}>
              Cancel
            </Button>
          )}
          <Button
            {...(existing && onOpen ? {} : { variant: "primary" as const })}
            disabled={!chosen || pending || !!refused}
            loading={pending}
            onClick={() => void run()}
          >
            {existing ? "Import a copy" : "Import"}
          </Button>
          {existing && onOpen && (
            <Button
              variant="primary"
              disabled={pending}
              onClick={() => onOpen(existing)}
            >
              Open {existing.name}
            </Button>
          )}
        </>
      }
    >
      {/* Laid out as the agent's Identity tab will show it once imported. */}
      <div ref={body} className="grid gap-4">
        {types.length === 0 ? (
          <NoImportTypes
            agents={agents}
            // Settings opens in place of the dialog, not over it, so while
            // an import keeps the dialog open the link is plain text.
            openSettings={
              openSettings && !pending
                ? (section) => {
                    onClose();
                    openSettings(section);
                  }
                : undefined
            }
          />
        ) : (
          <HarnessChooser
            shared={shared}
            instructions={instructions}
            types={types}
            value={{ type, config }}
            disabled={pending}
            onChange={setHarness}
          />
        )}
        <AgentInstructions
          value={instructions}
          disabled={pending}
          onChange={setInstructions}
        />
        {shared.attention && <ImportedWakes attention={shared.attention} />}
        {(refused || error) && (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {refused || error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
