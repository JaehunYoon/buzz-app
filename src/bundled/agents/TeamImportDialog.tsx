// Add a shared team: its instructions and each agent's, to review and change,
// then a new agent for each and a team of them.
import { useState } from "react";
import { AgentInstructions } from "../../features/agents/AgentInstructions";
import { checkText } from "../../features/agents/agent-share";
import type {
  Agent,
  Agents,
  RegisteredAgentType,
  Team,
} from "../../features/agents/service";
import type { SharedTeam } from "../../features/agents/team-share";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import {
  followingTypes,
  HarnessChooser,
  NoImportTypes,
  sharedHarness,
} from "./AgentBrowse";
import { message } from "./ShareDialog";

const list = (names: readonly string[]) =>
  new Intl.ListFormat(undefined, { type: "conjunction" }).format(names);

export function TeamImportDialog({
  shared,
  agents,
  types,
  onImported,
  openSettings,
  onClose,
  finalFocus,
}: {
  shared: SharedTeam;
  agents: Agents;
  /** The types an import can be, which run on this computer. */
  types: readonly RegisteredAgentType[];
  onImported(team: Team): void;
  /** Opens a Settings section, such as Manage plugins. */
  openSettings?: ((section: string) => void) | undefined;
  onClose(): void;
  finalFocus: React.RefObject<HTMLButtonElement | null>;
}) {
  // Every try is of this one team, so a retry finishes it.
  const [draft] = useState(() => crypto.randomUUID());
  const [instructions, setInstructions] = useState(shared.instructions);
  const [members, setMembers] = useState(() =>
    shared.members.map((member) => ({
      harness: sharedHarness(
        member,
        followingTypes(types, shared.instructions),
      ),
      instructions: member.instructions,
    })),
  );
  const change = (index: number, next: Partial<(typeof members)[number]>) =>
    setMembers((last) =>
      last.map((member, at) =>
        at === index ? { ...member, ...next } : member,
      ),
    );
  const [made, setMade] = useState<ReadonlyMap<number, Agent>>(new Map());
  // From the first try on, the team and any of its agents may exist, as they
  // were sent.
  const [started, setStarted] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // What block/buzz refuses, such as hidden characters in what is shown here.
  const refused = (() => {
    try {
      checkText(shared.name, instructions, "Team");
    } catch (reason) {
      return message(reason);
    }
    for (const [index, { name }] of shared.members.entries())
      try {
        checkText(name, members[index]?.instructions ?? "");
      } catch (reason) {
        return `${name}: ${message(reason)}`;
      }
    return "";
  })();
  const unchosen = shared.members.filter(
    (_, index) =>
      !made.has(index) &&
      !followingTypes(
        types,
        instructions + (members[index]?.instructions ?? ""),
      ).some((type) => type.key === members[index]?.harness.type),
  );
  const run = async () => {
    if (pending || refused || unchosen.length) return;
    setStarted(true);
    setPending(true);
    setError("");
    try {
      const team = await agents.importTeam(
        {
          draft,
          name: shared.name,
          instructions,
          members: members.map(({ harness, instructions }, index) => {
            const { name = "", picture } = shared.members[index] ?? {};
            return (
              made.get(index)?.pubkey ?? {
                ...harness,
                name,
                ...(picture && { picture }),
                instructions,
              }
            );
          }),
        },
        (index, agent) => setMade((last) => new Map(last).set(index, agent)),
      );
      onImported(team);
    } catch (reason) {
      setError(message(reason));
      setPending(false);
    }
  };
  const stopped = [
    error.replace(/\.?$/, "."),
    made.size > 0 &&
      `Added to your agents so far: ${list([...made.values()].map((agent) => agent.name))}. The team isn’t finished. Try again before you close this, or importing it later adds them twice.`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <Dialog
      open
      title={shared.name}
      // The agents can fill several screens, so what stops an import stays in
      // the header, which doesn't scroll.
      description={
        refused || error ? (
          <span role="alert" className="text-danger">
            {refused || stopped}
          </span>
        ) : (
          <>
            Review what the team and each agent will follow. Edit anything below
            first; changes only affect your copy.
            {types.length > 0 &&
              unchosen.length > 0 &&
              ` Choose a harness for ${list(unchosen.map(({ name }) => name))}.`}
          </>
        )
      }
      size="medium"
      footerGap="compact"
      finalFocus={finalFocus}
      preventClose={pending}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      actions={
        <>
          <Button disabled={pending} onClick={onClose}>
            {started ? "Close" : "Cancel"}
          </Button>
          <Button
            variant="primary"
            disabled={pending || !!refused || unchosen.length > 0}
            loading={pending}
            onClick={() => void run()}
          >
            {error ? "Try again" : "Import"}
          </Button>
        </>
      }
    >
      <div className="grid gap-6">
        {types.length === 0 && (
          <NoImportTypes
            agents={agents}
            // Settings opens in place of the dialog, not over it.
            openSettings={
              openSettings &&
              ((section) => {
                onClose();
                openSettings(section);
              })
            }
          />
        )}
        <section aria-label="Team" className="grid gap-2">
          <InlineHeader title="Team" />
          <AgentInstructions
            value={instructions}
            disabled={started}
            onChange={setInstructions}
            description="Every agent on the team follows these."
          />
        </section>
        {shared.members.map((member, index) => {
          const value = members[index];
          return (
            value && (
              <section
                // biome-ignore lint/suspicious/noArrayIndexKey: agents may share names; order is stable.
                key={index}
                aria-label={member.name}
                className="grid gap-2"
              >
                <InlineHeader
                  title={member.name}
                  actions={
                    made.has(index) && <Badge tone="success">Added</Badge>
                  }
                />
                {types.length > 0 && (
                  <HarnessChooser
                    shared={member}
                    instructions={instructions + value.instructions}
                    types={types}
                    value={value.harness}
                    disabled={started}
                    onChange={(harness) => change(index, { harness })}
                  />
                )}
                <AgentInstructions
                  value={value.instructions}
                  disabled={started}
                  onChange={(instructions) => change(index, { instructions })}
                />
              </section>
            )
          );
        })}
      </div>
    </Dialog>
  );
}
