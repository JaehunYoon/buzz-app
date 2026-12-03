import {
  type AttentionObject,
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
  interestText,
  interestVersions,
  LEGACY,
  memory,
  notes,
  restoredFeature,
  shippedInterest,
  upgradedFeature,
  withFeature,
} from "./features";

/** What saving a feature needs. A caller of agents here only can leave out
 * `hostedInstructions`. */
export type FeatureAgents = Pick<Agents, "save" | "types"> &
  Partial<Pick<Agents, "hostedInstructions">>;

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

/** When a timer saved now is armed. A timer is next due one interval after
 * it is armed, so a daily one is armed at its hour's latest start. */
const armedAt = ({ atHour }: { atHour?: number }) =>
  atHour === undefined
    ? Math.floor(Date.now() / 1000)
    : lastHour(atHour, new Date());

/** The feature, and with Off the features that require it. */
export const offWith = (feature: Feature, on: boolean) =>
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
    instructions = interestText(feature),
  }: {
    channel?: string | undefined;
    paused?: boolean;
    /** Its steps, if not the latest version's. */
    instructions?: string | undefined;
  } = {},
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
      instructions,
      ...(paused && { paused: true }),
    };
    attention[watchSlug(timer.id)] = {
      type: "timer",
      interest_id: timer.id,
      prompt: timer.prompt,
      enabled: !paused,
      interval_secs: timer.everySecs,
      armed_at: armedAt(timer),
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
 * and its timer disabled, as Attention pauses them. It creates each missing
 * Interest or timer only if it is still missing. An Interest left without
 * its timer is kept as it is, steps, version and pause too: On recreates only
 * the timer, disabled if that Interest is paused, and only if the Interest
 * is still the one shown and no timer came back first. */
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
  const off = offWith(feature, on);
  const attention = featureAttention(agent, feature, on, { channel, paused });
  const timer = on && feature.timer;
  // Only its timer was deleted: the Interest that survived is kept whole,
  // with its steps, version and pause, and the timer is recreated beside it
  // only while that Interest is still the one shown and no timer came back.
  const kept = timer ? survivingInterest(agent, feature) : undefined;
  if (timer && kept) {
    delete attention[interestSlug(timer.id)];
    const wake = attention[watchSlug(timer.id)];
    if (wake?.type === "timer")
      attention[watchSlug(timer.id)] = {
        ...wake,
        enabled: !paused && !interestPaused(agent.attention, timer.id),
      };
  }
  // On creates each missing object only while it is still missing, so an
  // Interest or timer another window saved first is kept.
  const expected: Record<string, AttentionObject | null> = {};
  if (timer) {
    for (const [slug, value] of Object.entries(attention))
      if (value && !agent.attention[slug]) expected[slug] = null;
    if (kept) expected[interestSlug(timer.id)] = kept;
  }
  if (Object.keys(attention).length)
    await agents.save(agent.key, {
      attention,
      ...(Object.keys(expected).length && { attentionExpected: expected }),
    });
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

/** The feature's Interest when it is there without its timer, as when the
 * timer was deleted in Attention. On keeps it as it is. */
export function survivingInterest(agent: Agent, feature: Feature) {
  const timer = feature.timer;
  const interest = timer && agent.attention[interestSlug(timer.id)];
  return timer &&
    interest?.value.type === "interest" &&
    !agent.attention[watchSlug(timer.id)]
    ? interest
    : undefined;
}

/** Whether the feature's timer or its Interest is paused in Attention. */
export function featurePaused(agent: Agent, feature: Feature) {
  const timer = feature.timer;
  const wake = timer && agent.attention[watchSlug(timer.id)]?.value;
  return (
    (wake?.type === "timer" && !wake.enabled) ||
    (!!timer && interestPaused(agent.attention, timer.id))
  );
}

/** Starts the feature's timer again from now, as its switch first armed it,
 * and resumes its Interest if that is paused, changing nothing else: the
 * Interest's instructions stay as they are. Each object is saved only if it
 * is still the one shown. */
export async function restartFeature(
  agents: FeatureAgents,
  agent: Agent,
  feature: Feature,
) {
  const timer = feature.timer;
  const wake = timer && agent.attention[watchSlug(timer.id)];
  const interest = timer && agent.attention[interestSlug(timer.id)];
  if (
    !timer ||
    wake?.value.type !== "timer" ||
    interest?.value.type !== "interest"
  )
    throw new Error(`${feature.title} is partly saved; remove it first.`);
  const { paused: _, ...resumed } = interest.value;
  await agents.save(agent.key, {
    attention: {
      [watchSlug(timer.id)]: {
        ...wake.value,
        enabled: true,
        armed_at: armedAt(timer),
      },
      ...(interest.value.paused && { [interestSlug(timer.id)]: resumed }),
    },
    attentionExpected: {
      [watchSlug(timer.id)]: wake,
      ...(interest.value.paused && { [interestSlug(timer.id)]: interest }),
    },
    restart: [watchSlug(timer.id)],
  });
}

/** Replaces the hourly check-in of an earlier version, which keeps its steps
 * in the instructions, with Hourly notes and Dreaming. If it was on,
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
    // Each check-in that replaces it is the oldest version this build has,
    // the one it replaced it with first: a newer one is the owner's to
    // choose, from its update row. One already there is left as it is.
    ...(on
      ? [notes, dream]
          .filter((feature) => !featurePresent(agent, feature))
          .map((feature) =>
            featureAttention(agent, feature, true, {
              channel,
              paused,
              instructions: shippedInterest(
                feature,
                Math.min(...interestVersions(feature)),
              ),
            }),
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
