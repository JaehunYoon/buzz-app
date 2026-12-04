import {
  type AttentionValue,
  interestPaused,
  interestSlug,
  watchSlug,
} from "../../features/agents/attention";
import type { Agent, Agents } from "../../features/agents/service";
import {
  dream,
  FEATURES,
  type Feature,
  featureState,
  fingerprint,
  hasFeature,
  LEGACY,
  memory,
  notes,
  restoredFeature,
  upgradedFeature,
  withFeature,
  withoutRetired,
} from "./features";

/** What saving a feature needs. A caller of agents here only can leave out
 * `hostedInstructions`; one without `snapshot` checks what a check-in
 * requires on the agent as it was read. */
export type FeatureAgents = Pick<Agents, "save" | "types"> &
  Partial<Pick<Agents, "hostedInstructions" | "snapshot">>;

/** `agent`'s membership as the agents service holds it now, with the
 * instructions its communities share as last saved. A hosted agent's come
 * from its provider, so it is `agent` as it was read. */
function currentMembership(agents: FeatureAgents, agent: Agent) {
  if (agent.place === "hosted" || !agents.snapshot) return agent;
  const { agents: here = [], running = [] } = agents.snapshot();
  return [...here, ...running].find((each) => each.key === agent.key) ?? agent;
}

/** The agent's instructions, as its synced editor shows them. */
export function instructionsOf(agent: Agent) {
  const { instructions } = (agent.config ?? {}) as { instructions?: unknown };
  return typeof instructions === "string" ? instructions : "";
}

/** Why the agent's instructions can't take a feature here, if they can't.
 * `feature` is the one to add, which a hosted agent's provider may take if it
 * has no timer; without it, only an agent here can be edited. */
export function cannotEdit(
  agents: FeatureAgents,
  agent: Agent,
  feature?: Feature,
) {
  // A remote agent's instructions and timers aren't on this device: its
  // provider, or the device it runs on, holds them. A hosted agent's provider
  // may let its instructions be edited, but its timers never run here.
  if (agent.place !== "here")
    return agent.place === "hosted" &&
      feature &&
      !feature.timer &&
      agents.hostedInstructions?.(agent.pubkey)
      ? undefined
      : "Not available with remote agents yet.";
  // A type without `adopt` has no instructions, as `updateKind` says.
  if (!agents.types().find(({ key }) => key === agent.type)?.adopt)
    return "This agent's type has no instructions to add this to.";
  // Without a confirmed copy its instructions aren't shown, so a save here
  // would replace them.
  return agent.configProblem;
}

/** Whether `agent` has `feature` on: its section if it has one, and its
 * Interest and timer if it has a timer. Half of one, such as a timer deleted
 * in Watching, reads as off. */
export function featureOn(agent: Agent, feature: Feature) {
  return (
    (!feature.text || hasFeature(instructionsOf(agent), feature)) &&
    (!feature.timer ||
      (!!agent.attention[interestSlug(feature.timer.id)] &&
        !!agent.attention[watchSlug(feature.timer.id)]))
  );
}

/** Whether any of the feature's parts is there: its section, whole or
 * edited, or its Interest or timer. */
export function featurePresent(agent: Agent, feature: Feature) {
  return (
    featureState(instructionsOf(agent), feature) !== "off" ||
    (!!feature.timer &&
      (!!agent.attention[interestSlug(feature.timer.id)] ||
        !!agent.attention[watchSlug(feature.timer.id)]))
  );
}

/** The latest time at or before `now` that it is `hour` o'clock where this
 * device is, in unix seconds. */
function lastHour(hour: number, now: Date) {
  const at = new Date(now);
  at.setHours(hour, 0, 0, 0);
  if (at > now) at.setDate(at.getDate() - 1);
  return Math.floor(at.getTime() / 1000);
}

/** The feature, and with Off the features that require it. */
const offWith = (feature: Feature, on: boolean) =>
  on
    ? []
    : [feature, ...FEATURES.filter(({ requires }) => requires === feature.id)];

/** The Attention change that turns `feature` on or off, as `saveFeature`
 * saves it: Off deletes the Interests and timers it and the features that
 * require it have, On saves its Interest and a timer delivered to
 * `channel`. */
function featureAttention(
  agent: Agent,
  feature: Feature,
  on: boolean,
  {
    channel,
    paused = false,
  }: { channel?: string | undefined; paused?: boolean } = {},
) {
  const attention: Record<string, AttentionValue | null> = {};
  for (const { timer } of offWith(feature, on))
    for (const slug of timer
      ? [interestSlug(timer.id), watchSlug(timer.id)]
      : [])
      if (agent.attention[slug]) attention[slug] = null;
  const timer = on && feature.timer;
  if (timer) {
    if (!channel) throw new Error("A check-in needs your DM with the agent.");
    attention[interestSlug(timer.id)] = {
      type: "interest",
      instructions: timer.interest,
      ...(paused && { paused: true }),
    };
    attention[watchSlug(timer.id)] = {
      type: "timer",
      interest_id: timer.id,
      prompt: timer.prompt,
      enabled: !paused,
      interval_secs: timer.everySecs,
      // A timer is next due one interval after it is armed.
      armed_at:
        timer.atHour === undefined
          ? Math.floor(Date.now() / 1000)
          : lastHour(timer.atHour, new Date()),
      max_occurrences: null,
      expires_at: null,
      channel,
    };
  }
  return attention;
}

/** Turns `feature` on or off as its switch does, revising the synced
 * instructions as their editor would. Off also turns off the features that
 * require it. A timer is delivered to `channel`, the owner's DM with the
 * agent. With `timerOnly`, the instructions, which each of the agent's
 * communities shares, are left as they are. Attention is saved first: if the
 * instructions then fail to save, On undoes its timer, and the half Off
 * leaves reads as off, which turning it either way finishes. On refuses a
 * section edited by hand: Restore puts it back first. Once `signal` aborts,
 * the instructions aren't saved. With `paused`, On saves its Interest paused
 * and its timer disabled, as Attention pauses them. */
export async function saveFeature(
  agents: FeatureAgents,
  agent: Agent,
  feature: Feature,
  on: boolean,
  {
    channel,
    timerOnly = false,
    signal,
    paused = false,
  }: {
    channel?: string;
    timerOnly?: boolean;
    signal?: AbortSignal;
    paused?: boolean;
  } = {},
) {
  if (on && featureState(instructionsOf(agent), feature) === "edited")
    throw new Error(
      `${feature.title} was edited in Instructions; restore it first.`,
    );
  // As its switch says, but on the instructions as last saved: another
  // community may have turned the feature it requires off since this one
  // read them.
  const required = on && FEATURES.find(({ id }) => id === feature.requires);
  if (required && !featureOn(currentMembership(agents, agent), required))
    throw new Error(`Turn on ${required.title} first.`);
  const off = offWith(feature, on);
  const attention = featureAttention(agent, feature, on, { channel, paused });
  const timer = on && feature.timer;
  if (Object.keys(attention).length)
    await agents.save(agent.key, { attention });
  if (timerOnly) return;
  const instructions = instructionsOf(agent);
  const next = on
    ? withFeature(instructions, feature, true)
    : off.reduce((text, item) => withFeature(text, item, false), instructions);
  if (next === instructions) return;
  // The caller may have stopped while Attention saved.
  signal?.throwIfAborted();
  try {
    await saveInstructions(agents, agent, next);
  } catch (cause) {
    // A failed On undoes what it saved, so no timer runs behind a switch
    // that reads off.
    if (timer)
      await agents
        .save(agent.key, {
          attention: Object.fromEntries(
            Object.keys(attention).map((slug) => [
              slug,
              agent.attention[slug]?.value ?? null,
            ]),
          ),
        })
        .catch(() => {
          throw new Error(
            `${cause instanceof Error ? cause.message : String(cause)} Its timer may still be saved; remove it below.`,
          );
        });
    throw cause;
  }
}

/** The Attention change that gives each check-in's Interest that an earlier
 * build saved, with its instructions still as that build saved them, today's
 * instructions, paused if it was. An Interest the owner edited is theirs and
 * stays as it is. */
export function upgradedInterests(agent: Agent) {
  const attention: Record<string, AttentionValue> = {};
  for (const { timer } of FEATURES) {
    if (!timer?.earlier) continue;
    const slug = interestSlug(timer.id);
    const value = agent.attention[slug]?.value;
    if (
      value?.type === "interest" &&
      timer.earlier.includes(fingerprint(value.instructions))
    )
      attention[slug] = { ...value, instructions: timer.interest };
  }
  return attention;
}

/** Bestie's instructions with its memory section of an earlier version
 * upgraded, and each section an earlier build added that nothing reads now
 * taken away, while their text is still as it shipped. */
export const upgradedInstructions = (instructions: string) =>
  withoutRetired(upgradedFeature(instructions, memory));

/** Replaces the hourly check-in of an earlier version, which keeps its steps
 * in the instructions, with Hourly notes and Nightly review. If it was on,
 * with memory, they are turned on in the DM its timer was delivered to. The
 * old Interest and timer are taken away in the same Attention change, before
 * the new ones are added, so it saves whole or not at all, and an agent at
 * its limit of timers has the old one's room. If it was not on, as when half
 * of it was deleted, it is only removed. If its timer or its Interest was
 * paused in Attention, they are turned on paused, so upgrading starts no
 * wakes. Then its section is taken out of the instructions, and a whole
 * memory section of an earlier version is replaced where it is by the
 * current one, whose chat turns keep no prose in mem/memory for the nightly
 * review to rebuild. A failure there leaves the section to be tried again.
 * Each Interest an earlier build saved is upgraded in the same Attention
 * change (`upgradedInterests`), and each retired section taken out with the
 * memory section's upgrade (`upgradedInstructions`). With no old check-in,
 * only these are upgraded. With
 * `timerOnly`, the instructions, which each of the agent's communities
 * shares, are left as they are, but for the retired sections. */
export async function replaceCheckIn(
  agents: FeatureAgents,
  agent: Agent,
  options: { timerOnly?: boolean; signal?: AbortSignal } = {},
) {
  const old = LEGACY.filter((feature) => featurePresent(agent, feature));
  const [channel] = old.flatMap(({ timer }) => {
    const wake = timer && agent.attention[watchSlug(timer.id)]?.value;
    return wake?.type === "timer" && wake.channel ? [wake.channel] : [];
  });
  const paused = old.some(({ timer }) => {
    const wake = timer && agent.attention[watchSlug(timer.id)]?.value;
    return (
      (wake?.type === "timer" && wake.enabled === false) ||
      (!!timer && interestPaused(agent.attention, timer.id))
    );
  });
  const instructions = instructionsOf(agent);
  // On is its section, whole, and its timer, which says where it ran.
  const on =
    !!channel &&
    featureOn(agent, memory) &&
    old.some((feature) => hasFeature(instructions, feature));
  const attention: Record<string, AttentionValue | null> = Object.assign(
    {},
    upgradedInterests(agent),
    ...old.map((feature) => featureAttention(agent, feature, false)),
    ...(on
      ? [notes, dream].map((feature) =>
          featureAttention(agent, feature, true, { channel, paused }),
        )
      : []),
  );
  options.signal?.throwIfAborted();
  if (Object.keys(attention).length)
    await agents.save(agent.key, { attention });
  // A retired section is no community's, so it goes even from the
  // instructions an agent in another community shares, while its text is
  // still as a build added it.
  const next = options.timerOnly
    ? withoutRetired(instructions)
    : upgradedInstructions(
        old.reduce(
          (text, feature) => withFeature(text, feature, false),
          instructions,
        ),
      );
  if (next === instructions) return;
  // The caller may have stopped while Attention saved.
  options.signal?.throwIfAborted();
  await saveInstructions(agents, agent, next);
}

/** Puts back the feature's section edited by hand, as the editor would save
 * it. */
export async function restoreFeature(
  agents: FeatureAgents,
  agent: Agent,
  feature: Feature,
) {
  const next = restoredFeature(instructionsOf(agent), feature);
  if (next === undefined)
    throw new Error(`Fix ${feature.title}'s markers in Instructions.`);
  await saveInstructions(agents, agent, next);
}

/** Saves `instructions` as the next revision of the copy `agent` shows, or,
 * for a hosted agent, through its provider. */
function saveInstructions(
  agents: FeatureAgents,
  agent: Agent,
  instructions: string,
) {
  if (agent.place === "hosted") {
    const hosted = agents.hostedInstructions?.(agent.pubkey);
    if (!hosted) throw new Error("Not available with remote agents yet.");
    // Its provider replaces the copy this switch shows, never a newer one.
    return hosted.set(instructions, instructionsOf(agent));
  }
  return agents.save(agent.key, {
    config: { ...(agent.config as object), instructions },
    ...(agent.configBase && { base: agent.configBase }),
  });
}
