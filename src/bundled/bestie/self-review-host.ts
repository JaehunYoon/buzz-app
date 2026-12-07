// Self-review's host side: when it runs, which program runs it, the fixed
// core line, what Attention shows for its Interest, the unlock of a waiting
// suggestion, and Apply, Dismiss and Remove. The review itself is
// `runSelfReview`; nothing here starts an agent turn.
import { interestPaused } from "../../features/agents/attention";
import type { Agent, Agents } from "../../features/agents/service";
import type { RelayData } from "../../features/relay/service";
import type { RelayEvent } from "../../features/relay/events";
import { memory, selfReview } from "./features";
import { featureOn, instructionsOf } from "./save";
import { inCommunity, savedBestie } from "./saved";
import {
  digest,
  edited,
  Fenced,
  LESSONS_LINK,
  removeLessons,
  runSelfReview,
  PROPOSAL_SECS,
} from "./self-review";
import {
  exclusive,
  loadRecord,
  nextHour,
  occurrenceKey,
  type Proposal,
  readRecord,
  recordKey,
  type SelfReviewRecord,
  saveRecord,
  updateRecord,
} from "./self-review-record";

/** The runtimes whose review completion needs no worker of a protection
 * plugin: Claude with a saved API key, and Pi. Codex and Goose review only
 * through a protection plugin's worker, which Bestie has none of. */
export const SELF_REVIEW_RUNTIMES = ["buzz.claude-code", "buzz.pi"] as const;
/** How often the scheduler looks at the clock, besides each agents change. */
const TICK_MS = 60_000;
/** The longest one review may take. */
const RUN_MS = 5 * 60_000;
/** How long an occurrence claim is kept. */
const CLAIM_SECS = 7 * 86_400;

type HostAgents = Pick<
  Agents,
  | "snapshot"
  | "subscribe"
  | "storage"
  | "addCoreLine"
  | "selfReviewAccess"
  | "applyInstructions"
  | "registerHostSchedule"
  | "onAdmitted"
>;
type Completion = Readonly<{
  modelChoices(): Promise<
    readonly Readonly<{ runtime: string; models: readonly unknown[] }>[]
  >;
  complete(
    model: Readonly<{ runtime: string; id: string }>,
    prompt: Parameters<Parameters<typeof runSelfReview>[0]["complete"]>[0],
    signal: AbortSignal,
    requester: Readonly<{ agent: Readonly<{ pubkey: string }>; relay: string }>,
  ): Promise<{ text: string }>;
}>;

const now = () => Math.floor(Date.now() / 1000);
const runtimeOf = (agent: Agent) => agent.type.split("/")[0] ?? "";
const at = (secs: number) =>
  new Date(secs * 1000).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });

export type SelfReviewHost = ReturnType<typeof startSelfReview>;

/** Starts Self-review for the Bestie of the community `relay` has open, and
 * returns what its tab and card use. Stops with `signal`. */
export function startSelfReview(
  relay: RelayData,
  agents: HostAgents,
  completion: Completion,
  signal: AbortSignal,
) {
  const store = agents.storage;
  const bestie = savedBestie(relay);
  // This program's claim on an occurrence, made when it first claims one.
  let instance: string | undefined;
  const listeners = new Set<() => void>();
  // Tells Attention its row for Self-review may say something new.
  let scheduleChanged: (() => void) | undefined;
  const notify = () => {
    for (const listener of listeners) listener();
    scheduleChanged?.();
  };
  const running = new Map<string, AbortController>();
  const fresh = (key: string) =>
    agents.snapshot().agents.find((agent) => agent.key === key);

  /** Why Self-review can't run for `agent` until something here changes by
   * itself, as the community connecting: its schedule stays as it is. */
  const waiting = (agent: Agent | undefined) => {
    if (agent?.place !== "here")
      return "It runs only for an agent on this device.";
    if (!inCommunity(agent, relay.snapshot()))
      return "Open its community to run it.";
    if (!bestie.known()) return "Reading who your Bestie is.";
    if (bestie.snapshot() !== agent.pubkey)
      return "It runs only for your Bestie.";
    if (!agents.selfReviewAccess?.(agent.key))
      return "Runs where this agent runs.";
    return undefined;
  };
  /** Why Self-review can't run for `agent` now, or undefined when it can,
   * without asking the runtime for its models. */
  const blocked = (agent: Agent | undefined) => {
    const wait = waiting(agent);
    if (wait || !agent) return wait;
    if (!featureOn(agent, selfReview)) return "Off.";
    if (interestPaused(agent.attention, selfReview.marker?.id ?? ""))
      return "Paused in Attention.";
    if (!agent.attentionEnabled) return "Paused: the Attention plugin is off.";
    if (!featureOn(agent, memory)) return "Needs Remembers you.";
    if (!(SELF_REVIEW_RUNTIMES as readonly string[]).includes(runtimeOf(agent)))
      return "Needs Claude or Pi. Codex and Goose can't run it yet.";
    return undefined;
  };

  /** Why the agent's runtime can't complete a review now, if it can't: Claude
   * needs a saved API key, and Pi a configured provider. */
  async function unavailable(agent: Agent) {
    const runtime = runtimeOf(agent);
    if (!(SELF_REVIEW_RUNTIMES as readonly string[]).includes(runtime))
      return "Self-review needs Claude with an API key or Pi. Codex and Goose can't run it yet.";
    const rows = await completion.modelChoices();
    const row = rows.find((each) => each.runtime === runtime);
    if (!row?.models.length)
      return runtime === "buzz.claude-code"
        ? "Self-review needs a Claude API key saved in Claude's settings."
        : "Self-review needs a Pi provider set up in Pi's settings.";
    return undefined;
  }

  /** What Attention shows for its Interest in place of timers. */
  function describe(key: string) {
    const agent = fresh(key);
    const reason = blocked(agent);
    if (reason) return `Run by Buzz, not a timer. ${reason}`;
    const due =
      readRecord(store, key).nextDue ??
      nextHour(selfReview.marker?.atHour ?? 4, new Date());
    return `Run by Buzz, not a timer. Next run ${at(due)}.`;
  }

  async function schedule(agent: Agent) {
    const key = agent.key;
    const reason = blocked(agent);
    const record = readRecord(store, key);
    if (reason) {
      // Turned off, paused or unable to run, it starts from the next 4 AM
      // once it can again. Waiting for the community or the program that
      // holds the agent, its schedule stays: a review missed while Buzz was
      // closed runs once when it opens.
      if (record.nextDue !== undefined && !waiting(agent))
        await exclusive(key, () =>
          updateRecord(store, key, ({ nextDue: _, ...rest }) => rest),
        );
      running.get(key)?.abort(new Fenced(reason));
      return;
    }
    const hour = selfReview.marker?.atHour ?? 4;
    if (record.nextDue === undefined) {
      const due = nextHour(hour, new Date());
      await exclusive(key, () =>
        updateRecord(store, key, (current) => ({ ...current, nextDue: due })),
      );
      notify();
      return;
    }
    const due = record.nextDue;
    if (now() < due || running.has(key)) return;
    // One run for each occurrence, whichever program claims it first.
    instance ??= crypto.randomUUID();
    const claimed =
      (await store.add(occurrenceKey(key, due), instance)) === instance;
    const receipt = async (outcome: string) =>
      exclusive(key, () =>
        updateRecord(store, key, (current) => ({
          ...current,
          nextDue: nextHour(hour, new Date()),
          receipts: [
            ...current.receipts,
            {
              at: now(),
              outcome,
              lessons: current.lessons.length,
              incidents: current.lessons.reduce(
                (sum, { incidents }) => sum + incidents.length,
                0,
              ),
            },
          ].slice(-3),
        })),
      );
    if (!claimed) {
      await exclusive(key, () =>
        updateRecord(store, key, (current) => ({
          ...current,
          nextDue: nextHour(hour, new Date()),
        })),
      );
      notify();
      return;
    }
    const why = await unavailable(agent).catch(
      (error: unknown) => `Couldn't check: ${message(error)}`,
    );
    if (why) {
      await receipt(`skipped: ${why}`);
      notify();
      return;
    }
    const controller = new AbortController();
    running.set(key, controller);
    notify();
    const run = AbortSignal.any([
      signal,
      controller.signal,
      AbortSignal.timeout(RUN_MS),
    ]);
    try {
      const outcome = await runSelfReview({
        key,
        store,
        agent: () => fresh(key),
        live: () => !blocked(fresh(key)),
        access: () => agents.selfReviewAccess?.(key),
        instructions: () => {
          const current = fresh(key);
          const head = current?.configBase?.instructions;
          return {
            text: current ? instructionsOf(current) : "",
            ...(typeof head === "string" ? { head } : {}),
          };
        },
        complete: (prompt, completing) =>
          completion.complete(
            { runtime: "agent", id: "" },
            prompt,
            completing,
            {
              agent: { pubkey: agent.pubkey },
              relay: agent.relay,
            },
          ),
        now,
        signal: run,
      });
      await receipt(outcome);
    } catch (error) {
      if (!signal.aborted)
        await receipt(
          error instanceof Fenced || controller.signal.aborted
            ? `stopped: ${message(controller.signal.reason ?? error)}`
            : `failed: ${message(error)}`,
        ).catch(() => undefined);
    } finally {
      running.delete(key);
      notify();
      void forgetClaims(key);
    }
  }

  /** Takes away this agent's occurrence claims older than a week. */
  async function forgetClaims(key: string) {
    const prefix = `${recordKey(key)}/occurrence/`;
    const claims = await store.scan(prefix).catch(() => ({}));
    for (const name of Object.keys(claims)) {
      const due = Number(name.slice(prefix.length));
      if (Number.isFinite(due) && now() - due > CLAIM_SECS)
        await store.set(name, null).catch(() => undefined);
    }
  }

  /** Agents whose schedule is being saved or whose review runs, and those
   * that changed meanwhile, to look at again once it is done. */
  const busy = new Set<string>();
  const again = new Set<string>();
  const tick = () => {
    if (signal.aborted) return;
    for (const agent of agents.snapshot().agents) {
      // A review under way stops as soon as it can't run.
      const reason = running.has(agent.key) && blocked(agent);
      if (reason) running.get(agent.key)?.abort(new Fenced(reason));
      if (busy.has(agent.key)) {
        again.add(agent.key);
        continue;
      }
      busy.add(agent.key);
      void schedule(agent)
        .catch((error: unknown) =>
          console.warn("Self-review's schedule didn't save", error),
        )
        .finally(() => {
          busy.delete(agent.key);
          if (again.delete(agent.key)) tick();
        });
    }
  };

  /** Unlocks a waiting suggestion once the runner admits a turn from the
   * owner in their private DM with the agent: Bestie owes them a reply
   * there. */
  function admitted(key: string, event: RelayEvent) {
    const agent = fresh(key);
    const proposal = readRecord(store, key).proposal;
    if (
      !agent ||
      !proposal ||
      proposal.state !== "pending" ||
      proposal.unlockedAt !== undefined ||
      event.pubkey !== agent.owner ||
      event.created_at <= proposal.created
    )
      return;
    const channel = event.tags.find(([name]) => name === "h")?.[1];
    if (!channel || !privateDm(agent, channel)) return;
    void exclusive(key, () =>
      updateRecord(store, key, (current) =>
        current.proposal?.id === proposal.id &&
        current.proposal.state === "pending" &&
        current.proposal.unlockedAt === undefined
          ? {
              ...current,
              proposal: { ...current.proposal, unlockedAt: now(), dm: channel },
            }
          : current,
      ),
    )
      .then(notify)
      .catch((error: unknown) =>
        console.warn("Self-review's suggestion didn't unlock", error),
      );
  }

  /** Whether `channel` is the owner's private DM with the agent, as this
   * device has confirmed it from the relay now, with the owner signed in. */
  function privateDm(agent: Agent, channel: string) {
    const snapshot = relay.snapshot();
    if (snapshot.viewer !== agent.owner || !inCommunity(agent, snapshot))
      return false;
    const summary = snapshot.session.channels.get?.(channel);
    return (
      !!summary &&
      summary.channelType === "dm" &&
      !summary.cached &&
      !summary.metadataCached &&
      !summary.metadataPending &&
      !summary.pending &&
      !summary.archived &&
      summary.members?.length === 2 &&
      summary.members.includes(agent.owner) &&
      summary.members.includes(agent.pubkey)
    );
  }

  /** The suggestion the card shows in `channel`, if any: unlocked there,
   * not expired, the agent this community's Bestie and the DM private. */
  function card(channel: string) {
    const current = bestie.known() ? bestie.snapshot() : undefined;
    const agent = agents
      .snapshot()
      .agents.find(
        (each) =>
          each.pubkey === current &&
          each.place === "here" &&
          inCommunity(each, relay.snapshot()),
      );
    if (!agent || !featureOn(agent, selfReview)) return undefined;
    const record = readRecord(store, agent.key);
    const proposal = record.proposal && reconciled(agent, record.proposal);
    if (
      !proposal ||
      proposal.dm !== channel ||
      proposal.unlockedAt === undefined ||
      ["dismissed", "expired"].includes(proposal.state) ||
      now() - proposal.created > PROPOSAL_SECS ||
      !privateDm(agent, channel)
    )
      return undefined;
    return { agent, proposal };
  }

  /** An unknown Apply, settled when the synced head shows what the relay
   * kept: the edit, or another revision. Until then it stays unknown. */
  function reconciled(agent: Agent, proposal: Proposal): Proposal {
    if (proposal.state !== "unknown" && proposal.state !== "applying")
      return proposal;
    const head = agent.configBase?.instructions;
    if (typeof head !== "string" || head === proposal.base) return proposal;
    return {
      ...proposal,
      state:
        proposal.expected !== undefined &&
        expectedDigests.get(agent.key) === proposal.expected
          ? "applied"
          : "conflict",
    };
  }
  // The digest of each agent's instructions as last seen, for `reconciled`.
  const expectedDigests = new Map<string, string>();
  const digestInstructions = () => {
    for (const agent of agents.snapshot().agents) {
      const text = instructionsOf(agent);
      void digest(text).then((value) => {
        if (expectedDigests.get(agent.key) !== value) {
          expectedDigests.set(agent.key, value);
          void settle(agent.key);
        }
      });
    }
  };
  /** Saves what `reconciled` found for an unknown Apply. */
  async function settle(key: string) {
    const agent = fresh(key);
    const proposal = readRecord(store, key).proposal;
    if (!agent || !proposal || proposal.state !== "unknown") return;
    const next = reconciled(agent, proposal);
    if (next.state === proposal.state) return;
    await exclusive(key, () =>
      updateRecord(store, key, (current) =>
        current.proposal?.id === proposal.id &&
        current.proposal.state === "unknown"
          ? { ...current, proposal: next }
          : current,
      ),
    ).catch(() => undefined);
    notify();
  }

  /** Applies the suggestion the owner was shown, `id`, to the synced head it
   * was made for. Only the owner, signed in, in the DM it unlocked in. */
  async function apply(channel: string, id: string) {
    const shown = card(channel);
    if (
      !shown ||
      shown.proposal.id !== id ||
      shown.proposal.state !== "pending"
    )
      throw new Error("This suggestion is no longer waiting.");
    const { agent } = shown;
    const key = agent.key;
    if (!agents.applyInstructions) throw new Error("Not available here.");
    const result = await exclusive(key, async () => {
      const record = await loadRecord(store, key);
      const proposal = record.proposal;
      if (proposal?.id !== id || proposal.state !== "pending")
        throw new Error("This suggestion is no longer waiting.");
      const latest = fresh(key);
      if (!latest || !privateDm(latest, channel))
        throw new Error("Open your private DM with Bestie to apply this.");
      const head = latest.configBase?.instructions;
      if (head !== proposal.base) {
        await saveRecord(store, key, conflict(record, proposal));
        return "conflict" as const;
      }
      const text = edited(instructionsOf(latest), proposal.edit);
      const expected = await digest(text);
      // Saved before it is sent: a lost acknowledgment leaves it applying,
      // which settles as the head shows.
      await saveRecord(store, key, {
        ...record,
        proposal: { ...proposal, state: "applying", sentAt: now(), expected },
      });
      const outcome = await agents.applyInstructions?.(
        key,
        proposal.base,
        text,
      );
      const saved = await loadRecord(store, key);
      const sent = saved.proposal?.id === id ? saved.proposal : undefined;
      if (!sent) return outcome?.status ?? "unknown";
      const state =
        outcome?.status === "saved"
          ? "applied"
          : outcome?.status === "conflict"
            ? "conflict"
            : outcome?.status === "refused"
              ? "pending"
              : "unknown";
      const { error: _, ...rest } = sent;
      await saveRecord(store, key, {
        ...saved,
        proposal: {
          ...rest,
          state,
          ...(outcome?.status === "refused" && { error: outcome.message }),
        },
      });
      return state;
    });
    notify();
    return result;
  }

  /** Turns the suggestion down: the same edit isn't suggested again. */
  async function dismiss(channel: string, id: string) {
    const shown = card(channel);
    if (!shown || shown.proposal.id !== id) return;
    await exclusive(shown.agent.key, () =>
      updateRecord(store, shown.agent.key, (record) =>
        record.proposal?.id === id &&
        ["pending", "conflict", "applied"].includes(record.proposal.state)
          ? { ...record, proposal: { ...record.proposal, state: "dismissed" } }
          : record,
      ),
    );
    notify();
  }

  /** Removes the lessons note, its core line and any waiting suggestion. A
   * review under way stops and can't put them back. */
  async function remove(agent: Agent) {
    const access = agents.selfReviewAccess?.(agent.key);
    if (!access) throw new Error("Remove it on the device this agent runs on.");
    running.get(agent.key)?.abort(new Fenced("The lessons were removed"));
    await removeLessons(store, agent.key, access, AbortSignal.timeout(30_000));
    notify();
  }

  agents.addCoreLine?.((key) =>
    readRecord(store, key).written ? LESSONS_LINK : undefined,
  );
  if (selfReview.marker)
    scheduleChanged = agents.registerHostSchedule?.(
      selfReview.marker.id,
      describe,
    );
  // Stopped before anything subscribes, so a start that fails partway
  // leaves nothing behind.
  const stops: (() => void)[] = [];
  signal.addEventListener(
    "abort",
    () => {
      for (const stop of stops) stop();
      for (const controller of running.values())
        controller.abort(new Fenced("Bestie stopped"));
    },
    { once: true },
  );
  const timer = setInterval(tick, TICK_MS);
  stops.push(() => clearInterval(timer));
  const stopAdmitted = agents.onAdmitted?.(admitted);
  if (stopAdmitted) stops.push(stopAdmitted);
  stops.push(
    agents.subscribe(() => {
      tick();
      digestInstructions();
      notify();
    }),
  );
  stops.push(
    bestie.subscribe(() => {
      tick();
      notify();
    }),
  );
  tick();
  digestInstructions();

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** The tab's status line: the last run and the next. */
    status(agent: Agent) {
      const record = readRecord(store, agent.key);
      const last = record.receipts.at(-1);
      return {
        running: running.has(agent.key),
        last,
        blocked: blocked(agent),
        next: blocked(agent)
          ? undefined
          : (record.nextDue ??
            nextHour(selfReview.marker?.atHour ?? 4, new Date())),
        written: record.written,
        lessons: record.lessons.length,
      };
    },
    unavailable,
    remove,
    card,
    apply,
    dismiss,
    /** For tests: one look at the clock now. */
    tick,
  };
}

function conflict(record: SelfReviewRecord, proposal: Proposal) {
  return { ...record, proposal: { ...proposal, state: "conflict" as const } };
}

function message(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return [...text.replace(/\s+/g, " ").trim()].slice(0, 160).join("");
}
