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
  hasFeature,
  LEGACY,
  memory,
  notes,
  restoredFeature,
  upgradedFeature,
  withFeature,
} from "./features";

/** What saving a feature needs. A caller of agents here only can leave out
 * `hostedInstructions`. */
export type FeatureAgents = Pick<Agents, "save" | "types"> &
  Partial<Pick<Agents, "hostedInstructions">>;

/** The Bestie feature saves under way for each agent on this device, by
 * pubkey: each of its communities shares its instructions, so they wait
 * for each other. */
const queues = new Map<string, Promise<void>>();

/** Runs `task` once every Bestie feature save of the same agent on this
 * device has settled, in any of its communities, and holds the next one until
 * this one settles, through both its writes and any undo. A failure doesn't
 * hold up the next. The task gets the membership as the agents service holds
 * it when the task starts, with the instructions, the revision they were read
 * at and the Attention saved since; a hosted agent's instructions come from
 * its provider, so it gets `agent` as it was read. */
export function queuedSave<T>(
  agents: Partial<Pick<Agents, "snapshot">>,
  agent: Agent,
  task: (current: Agent) => Promise<T>,
): Promise<T> {
  const before = queues.get(agent.pubkey) ?? Promise.resolve();
  const run = before.then(() => task(currentMembership(agents, agent)));
  const settled = run.then(
    () => {},
    () => {},
  );
  queues.set(agent.pubkey, settled);
  void settled.then(() => {
    if (queues.get(agent.pubkey) === settled) queues.delete(agent.pubkey);
  });
  return run;
}

/** `agent`'s membership as the agents service holds it now. */
function currentMembership(
  agents: Partial<Pick<Agents, "snapshot">>,
  agent: Agent,
) {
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

/** Whether the feature's section may still be in use in another of the
 * agent's communities, which share its instructions while each has its own
 * Interests and timers. Only a check-in with both a section and a timer, as
 * Self-review, has a section another community can use alone. It is in use
 * when another of the agent's memberships on this device has the feature's
 * Interest or timer, and may be when no one can tell: this device's agents
 * aren't read yet, or a membership's community isn't connected, so its
 * Attention isn't read. A membership whose Delete or Remove started uses
 * nothing. Only when every other membership is read and has none of it is
 * this one the last, and Off takes the section. */
export function sectionUsedElsewhere(
  agent: Agent,
  feature: Feature,
  agents: Pick<Agents, "snapshot" | "memberships">,
) {
  const { timer } = feature;
  if (!feature.text || !timer) return false;
  const { status, running } = agents.snapshot();
  if (status === "loading" || status === "error") return true;
  return agents
    .memberships(agent.pubkey)
    .some(({ key, connected, deleting }) => {
      if (key === agent.key || deleting) return false;
      const other = running.find((each) => each.key === key);
      return (
        !connected ||
        !other ||
        !!other.attention[interestSlug(timer.id)] ||
        !!other.attention[watchSlug(timer.id)]
      );
    });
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
 * require it; On refuses, saving nothing, while the feature it requires is
 * off. A timer is delivered to `channel`, the owner's DM with the
 * agent. With `timerOnly`, the instructions, which each of the agent's
 * communities shares, are left as they are. Off leaves each section, its
 * own or one of the features that require it, that `usedElsewhere` says
 * another community still uses; it is asked once Attention is saved, just
 * before the instructions are, so an On saved meanwhile counts. Attention is saved first: if the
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
    usedElsewhere,
    signal,
    paused = false,
  }: {
    channel?: string;
    timerOnly?: boolean;
    usedElsewhere?: (feature: Feature) => boolean;
    signal?: AbortSignal;
    paused?: boolean;
  } = {},
) {
  if (on && featureState(instructionsOf(agent), feature) === "edited")
    throw new Error(
      `${feature.title} was edited in Instructions; restore it first.`,
    );
  // As its switch says: checked again here, as a queued On may start after
  // another community turned the feature it requires off.
  const required = on && FEATURES.find(({ id }) => id === feature.requires);
  if (required && !featureOn(agent, required))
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
    : off
        .filter((item) => !usedElsewhere?.(item))
        .reduce((text, item) => withFeature(text, item, false), instructions);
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
 * With no old check-in, only the memory section is upgraded. With
 * `timerOnly`, the instructions, which each of the agent's communities
 * shares, are left as they are. */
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
  if (options.timerOnly) return;
  const next = upgradedFeature(
    old.reduce(
      (text, feature) => withFeature(text, feature, false),
      instructions,
    ),
    memory,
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
