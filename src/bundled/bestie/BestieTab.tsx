import { useEffect, useRef, useState } from "react";
import {
  interestPaused,
  interestSlug,
  watchSlug,
} from "../../features/agents/attention";
import type {
  Agent,
  AgentAddedTab,
  Agents,
} from "../../features/agents/service";
import type { Navigation } from "../../features/navigation/controller";
import type { SettingsCards } from "../../features/settings/service";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { BestieIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import { bestieName, useBestieChoice } from "../agents/BestieChoice";
import { CostRow } from "./CostRow";
import {
  FEATURES,
  type Feature,
  featureState,
  restoredFeature,
} from "./features";
import {
  formerWithSettings,
  startHostedRead,
  subscribeHostedInstructions,
  subscribePrivateMembers,
} from "./former";
import { PrivateChannels } from "./PrivateChannels";
import {
  cannotEdit,
  type FeatureAgents,
  featureOn,
  instructionsOf,
  restoreFeature,
  saveFeature,
} from "./save";
import { inCommunity, savedBestie } from "./saved";
import type { SelfReviewHost } from "./self-review-host";
import { SelfReviewStatus, useSelfReview } from "./SelfReviewStatus";

/** The agents a tab saves to, and finds to know which are remote. */
type TabAgents = FeatureAgents & Pick<Agents, "find">;
type TabCards = Pick<SettingsCards, "subscribe" | "has">;

/** The Bestie tab, on the agent saved as Bestie in its community. */
export function bestieTab(
  relay: RelayData,
  agents: TabAgents,
  navigation: Pick<Navigation, "open">,
  settingsCards: TabCards,
  selfReview?: SelfReviewHost,
): AgentAddedTab {
  const bestie = savedBestie(relay);
  return {
    id: "bestie",
    title: "Bestie",
    // Not on another device: its instructions can't be edited from here.
    when: (agent) =>
      (agent.place === "here" || agent.place === "hosted") &&
      agent.pubkey === bestie.snapshot() &&
      inCommunity(agent, relay.snapshot()),
    subscribe: bestie.subscribe,
    component: ({ agent }) => (
      <BestieTab
        relay={relay}
        agents={agents}
        agent={agent}
        navigation={navigation}
        settingsCards={settingsCards}
        {...(selfReview && { selfReview })}
      />
    ),
  };
}

/** The Former Bestie tab, on an agent that was Bestie and still has
 * something on. It goes once the agent has nothing left on, and shows only
 * against the account's choice once read, another Bestie or none, as
 * check-ins stop. */
export function formerBestieTab(
  relay: RelayData,
  agents: TabAgents,
  navigation: Pick<Navigation, "open">,
  settingsCards: TabCards,
  selfReview?: SelfReviewHost,
): AgentAddedTab {
  const bestie = savedBestie(relay);
  return {
    id: "former-bestie",
    title: "Former Bestie",
    when: (agent) => {
      const current = bestie.snapshot();
      const snapshot = relay.snapshot();
      // A hosted agent whose provider holds no instructions may still be in
      // private channels to take it out of; its memory switches say they
      // aren't available.
      return (
        (agent.place === "here" || agent.place === "hosted") &&
        (!!current || (bestie.known() && bestie.recorded())) &&
        !!snapshot.session.mainAgent &&
        agent.pubkey !== current &&
        inCommunity(agent, snapshot) &&
        formerWithSettings(agent, snapshot)
      );
    },
    subscribe(listener) {
      const stopBestie = bestie.subscribe(listener);
      const stopMembers = subscribePrivateMembers(relay, listener);
      const stopHosted = subscribeHostedInstructions(listener);
      return () => {
        stopBestie();
        stopMembers();
        stopHosted();
      };
    },
    component: ({ agent }) => (
      <BestieTab
        relay={relay}
        agents={agents}
        agent={agent}
        navigation={navigation}
        settingsCards={settingsCards}
        {...(selfReview && { selfReview })}
        former
      />
    ),
  };
}

/** A hosted agent's instructions, as its provider holds them: read when the
 * tab opens, and again by `read` after each save. `shown` is the agent
 * carrying them as a local agent's config does; `hosted` is absent for an
 * agent that isn't hosted or whose provider offers none. */
function useHostedInstructions(agents: FeatureAgents, agent: Agent) {
  const capable =
    agent.place === "hosted" && !!agents.hostedInstructions?.(agent.pubkey);
  const [text, setText] = useState<{ text: string } | { error: string }>();
  // Only the latest read started shows: an earlier one ending later is old.
  const latest = useRef(0);
  const read = async (signal?: AbortSignal) => {
    const hosted = agents.hostedInstructions?.(agent.pubkey);
    if (!hosted) return;
    const order = ++latest.current;
    // Abandoned as soon as the tab closes, before its provider answers.
    const recording = startHostedRead(agent.pubkey, signal);
    try {
      const next = await hosted.get(signal);
      recording.read(next);
      if (order === latest.current) setText({ text: next });
    } catch (cause) {
      if (signal?.aborted) return;
      recording.failed();
      if (order === latest.current)
        setText({
          error: cause instanceof Error ? cause.message : String(cause),
        });
    }
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads again only for another agent
  useEffect(() => {
    if (!capable) return;
    setText(undefined);
    const controller = new AbortController();
    void read(controller.signal);
    return () => controller.abort();
  }, [agent.pubkey, capable]);
  if (!capable) return { shown: agent };
  const instructions = text && "text" in text ? text.text : undefined;
  return {
    shown:
      instructions === undefined
        ? agent
        : { ...agent, config: { instructions } },
    hosted: {
      loaded: instructions !== undefined,
      error: text && "error" in text ? text.error : undefined,
      read,
      retry() {
        setText(undefined);
        void read();
      },
    },
  };
}

function BestieTab({
  relay,
  agents,
  agent,
  navigation,
  settingsCards,
  selfReview,
  former = false,
}: {
  relay: RelayData;
  agents: TabAgents;
  agent: Agent;
  navigation: Pick<Navigation, "open">;
  settingsCards: TabCards;
  selfReview?: SelfReviewHost;
  former?: boolean;
}) {
  const { session, scope } = useRelayConnection(relay);
  // A remote agent is asked about before it is made Bestie.
  const bestie = useBestieChoice(
    session,
    scope ?? "",
    (pubkey) => agents.find(pubkey)?.place,
  );
  // One save at a time: each switch saves from the instructions it shows.
  const [saving, setSaving] = useState(false);
  const { shown, hosted } = useHostedInstructions(agents, agent);
  const others = bestie.choices.selectable.filter(
    (choice) => choice.pubkey !== agent.pubkey,
  );
  const name = agent.name || "This agent";
  const switches = (features: readonly Feature[]) =>
    features.map((feature) => (
      <FeatureSwitch
        key={feature.id}
        agents={agents}
        agent={shown}
        hosted={hosted}
        session={session}
        feature={feature}
        former={former}
        saving={saving}
        setSaving={setSaving}
        {...(selfReview && { selfReview })}
      />
    ));
  return (
    // Its own size container: rows wrap their buttons to the panel's width,
    // as each agent type's settings form does, and nothing widens the tab.
    <div className="grid gap-6 [container-type:inline-size]">
      <SettingsGroup>
        {former ? (
          <PreferenceRow
            icon={<BestieIcon size="1rem" />}
            title={`${name} is no longer your Bestie. These are still on.`}
            trailing={
              <Button
                variant="outline"
                disabled={
                  !bestie.choices.selectable.some(
                    (choice) => choice.pubkey === agent.pubkey,
                  )
                }
                onClick={() => bestie.make(agent.pubkey)}
              >
                Make my Bestie again
              </Button>
            }
          />
        ) : (
          <PreferenceRow
            icon={<BestieIcon size="1rem" />}
            title="This is your Bestie"
            subtitle="It's pinned at the top of Buzz, with your DM as its home."
            trailing={
              <MenuRoot>
                <MenuTrigger
                  disabled={!others.length}
                  render={<Button variant="outline">Change</Button>}
                />
                <MenuPopup align="end">
                  <MenuGroup>
                    <MenuGroupLabel>Make your Bestie</MenuGroupLabel>
                    {others.map((choice) => (
                      <MenuItem
                        key={choice.pubkey}
                        onClick={() => bestie.make(choice.pubkey)}
                      >
                        {bestieName(choice)}
                      </MenuItem>
                    ))}
                  </MenuGroup>
                </MenuPopup>
              </MenuRoot>
            }
          />
        )}
        {!former && bestie.remove && (
          <PreferenceRow
            title="Remove as Bestie"
            subtitle="Have no Bestie until you make one again."
            trailing={(label) => (
              <Button
                variant="outline"
                aria-describedby={label["aria-labelledby"]}
                onClick={() => bestie.remove?.(agent.pubkey, name)}
              >
                Remove
              </Button>
            )}
          />
        )}
        <CostRow
          agents={agents}
          agent={agent}
          open={navigation.open}
          settingsCards={settingsCards}
        />
      </SettingsGroup>
      <InlineHeader title="Settings" />
      <SettingsGroup>
        {switches(
          FEATURES.filter((feature) => !feature.timer && !feature.marker),
        )}
      </SettingsGroup>
      <InlineHeader title="Check-ins" />
      <SettingsGroup>
        {switches(
          FEATURES.filter((feature) => feature.timer || feature.marker),
        )}
      </SettingsGroup>
      <PrivateChannels
        session={session}
        bestie={agent.pubkey}
        {...(former && { former: name })}
      />
      {bestie.view}
    </div>
  );
}

/** A feature's switch. Off also turns off the features that require this
 * one. On a former Bestie, check-ins can only be turned off. A section edited
 * by hand where it starts or ends shows that instead, with Restore when what
 * is left of its markers shows where it was. */
function FeatureSwitch({
  agents,
  agent,
  hosted,
  session,
  feature,
  former,
  saving,
  setSaving,
  selfReview,
}: {
  agents: FeatureAgents;
  agent: Agent;
  /** A hosted agent's instructions, which are read through its provider. */
  hosted: ReturnType<typeof useHostedInstructions>["hosted"];
  session: RelaySession;
  feature: Feature;
  former: boolean;
  saving: boolean;
  setSaving(saving: boolean): void;
  /** Self-review's host, which runs it and keeps its record. */
  selfReview?: SelfReviewHost;
}) {
  const [error, setError] = useState<string>();
  useSelfReview(selfReview);
  const problem = cannotEdit(agents, agent, feature);
  if (problem)
    return <PreferenceRow title={feature.title} subtitle={problem} />;
  if (hosted && !hosted.loaded)
    return (
      <PreferenceRow
        title={feature.title}
        subtitle={hosted.error ?? "Reading its instructions…"}
        trailing={
          hosted.error ? (
            <Button variant="outline" onClick={hosted.retry}>
              Retry
            </Button>
          ) : undefined
        }
      />
    );
  const instructions = instructionsOf(agent);
  const timer = feature.timer && agent.attention[watchSlug(feature.timer.id)];
  const marker = feature.marker;
  const part =
    (feature.timer &&
      (timer || agent.attention[interestSlug(feature.timer.id)])) ||
    (marker &&
      (agent.attention[interestSlug(marker.id)] ||
        agent.attention[watchSlug(marker.id)]));
  // An earlier version's timer of its id, which would wake the agent: On
  // replaces it and keeps the Interest's text.
  const staleTimer = !!marker && !!agent.attention[watchSlug(marker.id)];
  const required = FEATURES.find(({ id }) => id === feature.requires);
  const blocked = !!required && !featureOn(agent, required);
  // Self-review runs only once turned on in this version: an Interest an
  // earlier build of it left reads as off until then.
  const enabled = !marker || !!selfReview?.enabled(agent);
  const saved = featureOn(agent, feature);
  const checked = saved && enabled;
  const earlier = !!marker && saved && !enabled;
  const formerCheckIn = former && !!(feature.timer || marker);
  const run = async (task: () => Promise<void>) => {
    setSaving(true);
    setError(undefined);
    try {
      await task();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      // The provider's copy is the one the switch shows next, after a failed
      // save too: one refused as changed elsewhere then shows the change.
      await hosted?.read();
      setSaving(false);
    }
  };
  const save = (on: boolean) =>
    run(async () => {
      // The owner's 1:1 DM with the agent: opening it is idempotent.
      const channel =
        on && feature.timer
          ? await session.directMessages.open(
              [agent.pubkey],
              AbortSignal.timeout(30_000),
            )
          : undefined;
      // Only a runtime that can complete its review takes it.
      if (on && marker) {
        if (!selfReview) throw new Error("Self-review isn't running here.");
        const why = await selfReview.unavailable(agent);
        if (why) throw new Error(why);
      }
      // Off is recorded first, so nothing runs while its Interest goes; On
      // last, once its Interest is saved.
      if (!on && marker) await selfReview?.disable(agent.key);
      await saveFeature(agents, agent, feature, on, {
        ...(channel && { channel }),
      });
      if (on && marker) {
        if (!selfReview) throw new Error("Self-review isn't running here.");
        await selfReview.enable(agent.key);
      }
    });
  const alert = error && (
    <p role="alert" className="buzz-field-error">
      {error}
    </p>
  );
  if (featureState(instructions, feature) === "edited") {
    const restorable =
      !formerCheckIn && restoredFeature(instructions, feature) !== undefined;
    return (
      <>
        <PreferenceRow
          title={feature.title}
          subtitle={
            restorable
              ? "Its section in Instructions was edited where it starts or ends. Restore puts back the original section."
              : "Its section in Instructions was edited where it starts or ends. Fix its start and end lines there."
          }
          trailing={
            restorable ? (
              <Button
                variant="outline"
                disabled={saving}
                onClick={() =>
                  void run(() => restoreFeature(agents, agent, feature))
                }
              >
                Restore
              </Button>
            ) : undefined
          }
        />
        {alert}
      </>
    );
  }
  return (
    <>
      <SwitchPreferenceRow
        label={feature.title}
        description={
          formerCheckIn
            ? "Only your Bestie checks in."
            : blocked && required && !checked
              ? `Turn on ${required.title} first.`
              : // Its Interest paused in the Attention tab, whose Resume keeps
                // the steps as they are, where turning it off here would not.
                checked && marker && interestPaused(agent.attention, marker.id)
                ? "Paused in Attention. Resume it there."
                : checked &&
                    feature.timer &&
                    interestPaused(agent.attention, feature.timer.id)
                  ? timer?.value.type === "timer" && !timer.value.enabled
                    ? // Its timer off too, as the hourly check-in's upgrade
                      // leaves them: Resume there restarts the Interest only.
                      `Paused in Attention, with its timer off. Resume there won't restart it; turning ${feature.title} off and on again here does, with this version's steps.`
                    : "Paused in Attention. Resume it there; its steps stay as they are."
                  : // Paused on its own in the Attention tab, which can't resume a
                    // timer: saving it again here does.
                    checked &&
                      timer?.value.type === "timer" &&
                      !timer.value.enabled
                    ? `Paused in Attention. Turn ${feature.title} off and on again to restart it.`
                    : // Attention reads off while no plugin shows it, as when the
                      // Watching plugin is off, or while relay attention is still
                      // being read or can't be: its problem then says why.
                      checked &&
                        (feature.timer || marker) &&
                        !agent.attentionEnabled
                      ? agent.attentionProblem
                        ? `Paused: ${agent.attentionProblem.replace(/[^.!?]$/, "$&.")}`
                        : "Paused: watches aren't running on this device. Turn on the Attention plugin."
                      : feature.description
        }
        checked={checked}
        // One left on can still be turned off.
        disabled={saving || ((blocked || formerCheckIn) && !checked)}
        onCheckedChange={(on) => void save(on)}
      />
      {/* A timer or Interest left without the rest, as when undoing a failed
          On failed too, or one was deleted in Attention: Remove takes it
          away. */}
      {/* Off keeps the note, which every chat still reads, so Remove
          stays. */}
      {marker &&
        selfReview &&
        !former &&
        (checked || selfReview.status(agent).written) && (
          <SelfReviewStatus
            host={selfReview}
            agent={agent}
            saving={saving}
            setSaving={setSaving}
          />
        )}
      {part && !checked && (
        <PreferenceRow
          title={`${feature.title} is partly saved`}
          subtitle={
            staleTimer
              ? `An earlier version's timer is still saved, so it reads as off. Turning ${feature.title} on replaces the timer and keeps its Interest as it is; Remove clears both.`
              : earlier
                ? `An earlier version's Interest is saved, but ${feature.title} wasn't turned on in this version, so it reads as off and doesn't run. Turning it on keeps the Interest as it is; Remove deletes it.`
                : "Part of it is missing, so it reads as off. Remove clears the rest."
          }
          trailing={(label) => (
            <Button
              variant="outline"
              aria-describedby={label["aria-labelledby"]}
              disabled={saving}
              onClick={() => void save(false)}
            >
              Remove
            </Button>
          )}
        />
      )}
      {alert}
    </>
  );
}
