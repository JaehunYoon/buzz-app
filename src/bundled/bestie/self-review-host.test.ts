// @vitest-environment jsdom
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  InstructionsApplied,
  SelfReviewAccess,
} from "../../features/agents/service";
import { memoryStorage, sharedFiles } from "../../features/agents/test-fakes";
import type { AgentStore } from "../../features/agents/store";
import type { ChannelSummary } from "../../features/relay/contracts";
import { eventDto, type RelayEvent } from "../../features/relay/events";
import type { RelayData } from "../../features/relay/service";
import { memory, selfReview, withFeature } from "./features";
import { LESSONS_LINK } from "./self-review";
import { PROTECTED_REMOVE, startSelfReview } from "./self-review-host";
import {
  EMPTY,
  loadRecord,
  nextHour,
  type Proposal,
  readRecord,
  recordKey,
  saveRecord,
  type SelfReviewRecord,
} from "./self-review-record";

const lifetimes: AbortController[] = [];
afterEach(() => {
  for (const lifetime of lifetimes.splice(0)) lifetime.abort();
  localStorage.clear();
  vi.useRealTimers();
});

const agentKey = generateSecretKey();
const ownerKey = generateSecretKey();
const otherKey = generateSecretKey();
const OWNER = getPublicKey(ownerKey);
const BOT = getPublicKey(agentKey);
const SCOPE = `https://relay.example:${OWNER}`;
const DM = "0f0f0f0f-0000-4000-8000-000000000001";
const GROUP = "0f0f0f0f-0000-4000-8000-000000000002";
const INTEREST = "interest/bestie-self-review";
/** The revision an edit was signed as. */
const REVISION = "a".repeat(64);
const instructions = "Be brief.\n";
const LESSON =
  "When deploying, run the check first, because a deploy without it fails.";

/** Bestie as Self-review runs it: Claude, memory on, Self-review on. */
const bestie = (change: Partial<Agent> = {}): Agent =>
  ({
    key: BOT,
    pubkey: BOT,
    name: "Bestie",
    type: "buzz.claude-code/claude-code",
    owner: OWNER,
    relay: "wss://relay.example",
    place: "here",
    attentionEnabled: true,
    attention: {
      [INTEREST]: {
        value: { type: "interest", instructions: selfReview.marker?.interest },
      },
    },
    config: { instructions: withFeature(instructions, memory, true) },
    configBase: { instructions: "head-1" },
    ...change,
  }) as unknown as Agent;

const summary = (id: string, change: Partial<ChannelSummary> = {}) =>
  ({
    id,
    name: "",
    channelType: "dm",
    members: [OWNER, BOT],
    ...change,
  }) as ChannelSummary;

/** The open community, whose saved Bestie is `BOT`, signed in as the owner,
 * with its channels as this device confirmed them. */
function community(channels: ChannelSummary[] = [summary(DM)]) {
  const listeners = new Set<() => void>();
  const session = (saved: string) => ({
    viewer: OWNER,
    mainAgent: { read: async () => saved, write: vi.fn(async () => {}) },
    channels: {
      list: () => ({ channels }),
      get: (id: string) => channels.find((channel) => channel.id === id),
      subscribeList: () => () => {},
      ensureList: () => {},
    },
  });
  let snapshot = {
    status: "ready",
    scope: SCOPE,
    viewer: OWNER,
    session: session(BOT),
  };
  return {
    relay: {
      snapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    } as unknown as RelayData,
    channels,
    /** The owner saved `pubkey` as their Bestie, as read on reconnecting. */
    chooseBestie(pubkey: string) {
      snapshot = { ...snapshot, session: session(pubkey) };
      for (const listener of listeners) listener();
    },
    /** Signed in as someone else on this device. */
    signInAs(viewer: string) {
      snapshot = {
        ...snapshot,
        viewer,
        scope: `https://relay.example:${viewer}`,
      };
      for (const listener of listeners) listener();
    },
  };
}

let made = 0;
/** A message from an hour ago, inside the window a review reads; `later`
 * makes it one sent after the review, which Bestie then owes a reply. */
const message = (
  key: Uint8Array,
  content: string,
  channel = DM,
  later = false,
) =>
  eventDto(
    finalizeEvent(
      {
        kind: 9,
        created_at:
          Math.floor(Date.now() / 1000) + (later ? 60 : -3_600) + ++made,
        content,
        tags: [["h", channel]],
      },
      key,
    ),
  );

/** The agents service as Bestie's plugin sees it, over `store`, with the
 * agent's mem/lessons kept as the relay would. */
function host(store: AgentStore = memoryStorage(), agent = bestie()) {
  let current = [agent];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  let lessons: { body: string; createdAt: number } | null = null;
  const events = [
    message(agentKey, "Tool error: deploy failed without the check"),
    message(ownerKey, "You forgot the check again"),
    message(agentKey, "Tool error: deploy failed, same missing check"),
    message(ownerKey, "Run the check first, every time"),
  ];
  const access: SelfReviewAccess = {
    query: async () => events,
    lessons: async () => lessons,
    writeLessons: async (body) => {
      lessons = body === null ? null : { body, createdAt: made++ };
    },
  };
  const hooks = {
    remembered: undefined as
      | ((key: string, slug: string, body: string | null) => void)
      | undefined,
    core: [] as ((key: string) => string | undefined)[],
    schedule: undefined as ((key: string) => string | undefined) | undefined,
    admitted: undefined as
      | ((key: string, event: RelayEvent) => void)
      | undefined,
  };
  const applyInstructions = vi.fn<
    (
      key: string,
      base: string,
      text: string,
      beforeSend?: (revision: string) => Promise<void>,
    ) => Promise<InstructionsApplied>
  >(async (_key, _base, _text, beforeSend) => {
    // Signed, checked by the caller, then sent and acknowledged.
    try {
      await beforeSend?.(REVISION);
    } catch (error) {
      return { status: "refused", message: String(error) };
    }
    return { status: "saved", revision: REVISION };
  });
  /** What the relay shows of a revision sent before. */
  const instructionsRevision = vi.fn(
    async (_key: string, _revision: string) =>
      "unknown" as "current" | "superseded" | "unknown",
  );
  const agents = {
    storage: store,
    snapshot: () => ({ status: "ready", agents: current, running: current }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    addCoreLine: (line: (key: string) => string | undefined) => {
      hooks.core.push(line);
    },
    registerHostSchedule: (
      _: string,
      describe: (key: string) => string | undefined,
    ) => {
      hooks.schedule = describe;
    },
    onAdmitted: (listener: (key: string, event: RelayEvent) => void) => {
      hooks.admitted = listener;
      return () => {};
    },
    onRemembered: (
      listener: (key: string, slug: string, body: string | null) => void,
    ) => {
      hooks.remembered = listener;
      return () => {};
    },
    selfReviewAccess: (key: string) => (key === BOT ? access : undefined),
    applyInstructions,
    instructionsRevision,
  } as unknown as Parameters<typeof startSelfReview>[1];
  return {
    agents,
    hooks,
    applyInstructions,
    instructionsRevision,
    /** The agent deleted mem/lessons through its own memory tools. */
    forget() {
      lessons = null;
      hooks.remembered?.(BOT, "mem/lessons", null);
    },
    lessons: () => lessons?.body ?? null,
    /** The agent as it is next, as when Attention or its config changes. */
    set(change: Partial<Agent>) {
      current = [bestie({ ...current[0], ...change })];
      notify();
    },
  };
}

const answer = JSON.stringify({
  lessons: [{ text: LESSON, incidents: ["m1", "m2", "m3", "m4"] }],
  watch: [],
  suggestion: {
    lesson: LESSON,
    kind: "add",
    line: "Run the check before each deploy.",
  },
});
function completion(
  complete = vi.fn(async (..._args: unknown[]) => ({ text: answer })),
) {
  return {
    complete,
    modelChoices: vi.fn(async () => [
      { runtime: "buzz.claude-code", models: [{ id: "key" }] },
      { runtime: "buzz.pi", models: [] },
    ]),
  };
}

function start(
  c: ReturnType<typeof community>,
  h: ReturnType<typeof host>,
  model = completion(),
) {
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const review = startSelfReview(c.relay, h.agents, model, lifetime.signal);
  return { review, lifetime, model };
}

/** A record turned on in this version an hour ago, due a minute ago. */
const due = (record: Partial<SelfReviewRecord> = {}) =>
  JSON.stringify({
    ...EMPTY,
    enabledAt: Math.floor(Date.now() / 1000) - 3_600,
    nextDue: Math.floor(Date.now() / 1000) - 60,
    ...record,
  });

it("runs one paid review for each occurrence, whichever of two programs on this machine claims it", async () => {
  const files = sharedFiles({ [recordKey(BOT)]: due() });
  const c = community();
  const first = host(files.open());
  const second = host(files.open());
  const a = start(c, first);
  const b = start(c, second);
  await vi.waitFor(() =>
    expect(
      a.model.complete.mock.calls.length + b.model.complete.mock.calls.length,
    ).toBe(1),
  );
  await vi.waitFor(async () =>
    expect(JSON.parse(files.disk.get(recordKey(BOT)) ?? "{}").nextDue).toBe(
      nextHour(4, new Date()),
    ),
  );
  // A second look at the clock runs nothing more.
  a.review.tick();
  b.review.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(
    a.model.complete.mock.calls.length + b.model.complete.mock.calls.length,
  ).toBe(1);
  // It asked for the agent's own model, as the agent.
  const [call] = [
    ...a.model.complete.mock.calls,
    ...b.model.complete.mock.calls,
  ];
  expect(call?.[0]).toEqual({ runtime: "agent", id: "" });
  expect(call?.[3]).toEqual({
    agent: { pubkey: BOT },
    relay: "wss://relay.example",
  });
});

it("runs no second paid review for an occurrence it already ran when its record couldn't be saved, however long ago it was due", async () => {
  for (const missed of [60, 8 * 86_400]) {
    await secondTry(missed);
  }
});

async function secondTry(missed: number) {
  const base = memoryStorage();
  await base.set(
    recordKey(BOT),
    due({ nextDue: Math.floor(Date.now() / 1000) - missed }),
  );
  let full = false;
  // The disk refuses Self-review's record for a while: the review runs and
  // is paid for, but nothing says so.
  const store: AgentStore = {
    ...base,
    set: async (key, value) => {
      if (full && key === recordKey(BOT)) throw new Error("Disk full");
      await base.set(key, value);
    },
  };
  const c = community();
  const h = host(store);
  full = true;
  const { review, model } = start(c, h);
  await vi.waitFor(() => expect(model.complete).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(review.status(bestie()).running).toBe(false));
  const stuck = readRecord(store, BOT).nextDue;
  expect(stuck).toBeLessThan(Math.floor(Date.now() / 1000));
  // Saved again, the same occurrence is due by its record, but it was
  // claimed: it moves on to the next 4 AM without a second run.
  full = false;
  review.tick();
  await vi.waitFor(() =>
    expect(readRecord(store, BOT).nextDue).toBe(nextHour(4, new Date())),
  );
  expect(model.complete).toHaveBeenCalledTimes(1);
}

it("runs nothing for an occurrence another program moved the schedule on from just as this one claimed it", async () => {
  const base = memoryStorage();
  await base.set(recordKey(BOT), due());
  const later = nextHour(4, new Date());
  // Another program finished that occurrence and saved the next one, right
  // after this program's claim.
  const store: AgentStore = {
    ...base,
    add: async (key, value) => {
      const kept = await base.add(key, value);
      await base.set(
        recordKey(BOT),
        JSON.stringify({ ...readRecord(base, BOT), nextDue: later }),
      );
      return kept;
    },
  };
  const c = community();
  const h = host(store);
  const { model } = start(c, h);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(model.complete).not.toHaveBeenCalled();
  expect(readRecord(store, BOT).nextDue).toBe(later);
});

it("removes the core link when the agent deletes its lessons note with its own memory tools, keeps its lessons out of later reviews, and keeps Remove while Off", async () => {
  const { store, h, review, model } = await unlocked();
  expect(h.hooks.core.map((line) => line(BOT))).toEqual([LESSONS_LINK]);
  // Off keeps the note, so its link and Remove stay.
  await review.disable(BOT);
  expect(review.enabled(bestie())).toBe(false);
  expect(review.status(bestie()).written).toBe(true);
  expect(h.hooks.core.map((line) => line(BOT))).toEqual([LESSONS_LINK]);
  expect(review.card(DM)).toBeDefined();
  // Deleted through the agent's memory tools, it is removed as Remove does
  // it: no link to a note that's gone, and no suggestion from it.
  const generation = readRecord(store, BOT).generation;
  h.forget();
  await vi.waitFor(() => expect(readRecord(store, BOT).written).toBe(false));
  expect(h.hooks.core.map((line) => line(BOT))).toEqual([undefined]);
  expect(review.card(DM)).toBeUndefined();
  // As Remove leaves it, with its lessons counted as ones the owner took out.
  expect(readRecord(store, BOT)).toMatchObject({
    lessons: [],
    declined: [LESSON],
    generation: generation + 1,
  });
  // On again, with fresh corrections the next day, the model offers the same
  // lesson: it stays out, so no note comes back and no link with it.
  await review.enable(BOT);
  await vi.waitFor(() => expect(readRecord(store, BOT).nextDue).toBeDefined());
  const { cursor: _, ...record } = readRecord(store, BOT);
  await saveRecord(store, BOT, {
    ...record,
    // An occurrence of its own, not the one the first review claimed.
    nextDue: Math.floor(Date.now() / 1000) - 3_600,
  });
  review.tick();
  await vi.waitFor(() => expect(model.complete).toHaveBeenCalledTimes(2));
  await vi.waitFor(() =>
    expect(readRecord(store, BOT).receipts.at(-1)?.outcome).toMatch(/dropped/),
  );
  expect(h.lessons()).toBeNull();
  expect(readRecord(store, BOT).written).toBe(false);
  expect(h.hooks.core.map((line) => line(BOT))).toEqual([undefined]);
});

it("keeps a dismissed edit closed when the agent deletes its lessons note", async () => {
  const { store, h, review } = await unlocked();
  const { id, base } = proposal(store);
  await review.dismiss(DM, id);
  h.forget();
  await vi.waitFor(() => expect(readRecord(store, BOT).written).toBe(false));
  expect(readRecord(store, BOT).proposal).toBeUndefined();
  expect(readRecord(store, BOT).closed).toEqual([{ id, base }]);
});

it("takes back with its receipt a save the review never sent and couldn't take back itself", async () => {
  const base = memoryStorage();
  await saveRecord(base, BOT, JSON.parse(due()) as SelfReviewRecord);
  let recorded = false;
  let refused = 0;
  const mine = "My own note.\n";
  const h: ReturnType<typeof host> = host({
    ...base,
    set: async (key, value) => {
      if (key === recordKey(BOT) && value !== null) {
        if (!recorded && /"writing"/.test(value)) {
          recorded = true;
          // The owner saves a note of their own as it records.
          await h.agents.selfReviewAccess?.(BOT)?.writeLessons(mine, 0);
        } else if (recorded && refused < 3) {
          // The device refuses each write until the receipt.
          refused++;
          throw new Error("Refused");
        }
      }
      return base.set(key, value);
    },
  });
  start(community(), h);
  await vi.waitFor(() =>
    expect(readRecord(base, BOT).receipts.at(-1)?.outcome).toMatch(/failed/),
  );
  expect(refused).toBe(3);
  expect(h.lessons()).toBe(mine);
  expect(readRecord(base, BOT)).toMatchObject({ written: false });
  expect(readRecord(base, BOT).writing).toBeUndefined();
});

it("keeps out the lessons of a save it never saw confirmed when the agent deletes its lessons note", async () => {
  const later = "When a check fails, read its output before running it again.";
  for (const first of [true, false]) {
    const { store, h } = await unlocked();
    const before = readRecord(store, BOT);
    const { cursor: _, ...record } = before;
    // The save sent, its result lost: a first note, or one more lesson.
    await saveRecord(store, BOT, {
      ...record,
      ...(first ? { written: false, lessons: [] } : {}),
      writing: {
        digest: "0".repeat(32),
        lessons: [
          ...(first ? [] : before.lessons),
          { text: later, incidents: [], at: 0 },
        ],
      },
    });
    h.forget();
    await vi.waitFor(() =>
      expect(readRecord(store, BOT).generation).toBe(before.generation + 1),
    );
    expect(readRecord(store, BOT)).toMatchObject({
      written: false,
      lessons: [],
      declined: first ? [later] : [LESSON, later],
    });
    expect(readRecord(store, BOT).writing).toBeUndefined();
  }
});

it("shows Attention the next 4 AM run, clears it while paused, off or without memory, and starts again from the next 4 AM after Resume", async () => {
  const store = memoryStorage();
  const c = community();
  const h = host(store);
  const { review, model } = start(c, h);
  // Its Interest saved, as an earlier build of it leaves one, it reads as
  // off and schedules nothing until the owner turns it on in this version.
  await vi.waitFor(() =>
    expect(h.hooks.schedule?.(BOT)).toBe("Run by Buzz, not a timer. Off."),
  );
  review.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(readRecord(store, BOT).nextDue).toBeUndefined();
  expect(model.complete).not.toHaveBeenCalled();
  await review.enable(BOT);
  const next = `Run by Buzz, not a timer. Next run ${new Date(
    nextHour(4, new Date()) * 1000,
  ).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  })}.`;
  await vi.waitFor(() => expect(readRecord(store, BOT).nextDue).toBeDefined());
  expect(h.hooks.schedule?.(BOT)).toBe(next);
  // What an older app reads in Attention: an Interest, with no timer to run.
  expect(Object.keys(bestie().attention)).toEqual([INTEREST]);
  for (const [change, says] of [
    [
      {
        attention: {
          [INTEREST]: { value: { type: "interest", paused: true } },
        },
      },
      "Paused in Attention.",
    ],
    [{ attention: {} }, "Off."],
    [{ attentionEnabled: false }, "Paused: the Attention plugin is off."],
    [{ config: { instructions } }, "Needs Remembers you."],
    [
      { type: "buzz.codex/codex" },
      "Needs Claude or Pi. Codex and Goose can't run it yet.",
    ],
  ] as const) {
    h.set(bestie(change as Partial<Agent>));
    await vi.waitFor(() =>
      expect(readRecord(store, BOT).nextDue).toBeUndefined(),
    );
    expect(h.hooks.schedule?.(BOT)).toBe(`Run by Buzz, not a timer. ${says}`);
    // Resume, or on again: the next 4 AM, never a run at once. Its Interest
    // deleted once it was seen saved, it is off until the owner's On.
    h.set(bestie());
    if (
      Object.keys((change as Partial<Agent>).attention ?? { x: 1 }).length === 0
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.hooks.schedule?.(BOT)).toBe("Run by Buzz, not a timer. Off.");
      await review.enable(BOT);
    }
    await vi.waitFor(() =>
      expect(readRecord(store, BOT).nextDue).toBe(nextHour(4, new Date())),
    );
    expect(h.hooks.schedule?.(BOT)).toBe(next);
  }
});

it("runs nothing after an older app paused or deleted its Interest, though its schedule is still saved", async () => {
  for (const attention of [
    { [INTEREST]: { value: { type: "interest", paused: true } } },
    {},
  ]) {
    // As Stable leaves it: the private schedule still due.
    const store = memoryStorage();
    await saveRecord(store, BOT, JSON.parse(due()) as SelfReviewRecord);
    const c = community();
    const h = host(store, bestie({ attention } as Partial<Agent>));
    const { model } = start(c, h);
    await vi.waitFor(() =>
      expect(readRecord(store, BOT).nextDue).toBeUndefined(),
    );
    expect(model.complete).not.toHaveBeenCalled();
    expect(h.lessons()).toBeNull();
  }
});

it("reads as off once another build deletes its Interest, so an Interest saved again later runs nothing until it is turned on here", async () => {
  const store = memoryStorage();
  await saveRecord(store, BOT, JSON.parse(due()) as SelfReviewRecord);
  const c = community();
  const h = host(store, bestie({ attention: {} } as Partial<Agent>));
  const { review, model } = start(c, h);
  await vi.waitFor(() =>
    expect(readRecord(store, BOT).enabledAt).toBeUndefined(),
  );
  h.set(bestie());
  review.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(h.hooks.schedule?.(BOT)).toBe("Run by Buzz, not a timer. Off.");
  expect(readRecord(store, BOT).nextDue).toBeUndefined();
  expect(model.complete).not.toHaveBeenCalled();
});

it("turns off at once when an Interest it saw saved is deleted, so restoring that Interest runs nothing without On again", async () => {
  const store = memoryStorage();
  const c = community();
  const h = host(store);
  const { review, model } = start(c, h);
  // Turned on with its Interest saved: seen, and scheduled.
  await review.enable(BOT);
  await vi.waitFor(() =>
    expect(readRecord(store, BOT)).toMatchObject({ interestSeen: true }),
  );
  await vi.waitFor(() => expect(readRecord(store, BOT).nextDue).toBeDefined());
  // Seconds later its Interest goes, as another build's Off does it.
  h.set(bestie({ attention: {} } as Partial<Agent>));
  await vi.waitFor(() =>
    expect(readRecord(store, BOT).enabledAt).toBeUndefined(),
  );
  expect(readRecord(store, BOT).nextDue).toBeUndefined();
  // Restored without the switch, even when due: off, and nothing runs.
  await saveRecord(store, BOT, {
    ...readRecord(store, BOT),
    nextDue: Math.floor(Date.now() / 1000) - 60,
  });
  h.set(bestie());
  review.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(h.hooks.schedule?.(BOT)).toBe("Run by Buzz, not a timer. Off.");
  expect(model.complete).not.toHaveBeenCalled();
  expect(h.lessons()).toBeNull();
});

it("stops a review under way, committing nothing, when it is turned off or paused, Attention or Remembers you goes off, the owner changes Bestie or someone else signs in, and when Bestie's plugin stops", async () => {
  type Fence = (
    c: ReturnType<typeof community>,
    h: ReturnType<typeof host>,
    lifetime: AbortController,
  ) => void;
  const fences: [string, Fence][] = [
    ["Off.", (_, h) => h.set(bestie({ attention: {} } as Partial<Agent>))],
    [
      "Paused in Attention.",
      (_, h) =>
        h.set(
          bestie({
            attention: {
              [INTEREST]: { value: { type: "interest", paused: true } },
            },
          } as unknown as Partial<Agent>),
        ),
    ],
    [
      "Paused: the Attention plugin is off.",
      (_, h) => h.set(bestie({ attentionEnabled: false })),
    ],
    [
      "Needs Remembers you.",
      (_, h) => h.set(bestie({ config: { instructions } } as Partial<Agent>)),
    ],
    // It stops as soon as the community's choice is being read again, before
    // it is known to be someone else.
    [
      "Reading who your Bestie is.",
      (c) => c.chooseBestie(getPublicKey(otherKey)),
    ],
    [
      "Open its community to run it.",
      (c) => c.signInAs(getPublicKey(otherKey)),
    ],
    ["Bestie stopped", (_c, _h, lifetime) => lifetime.abort()],
  ];
  for (const [reason, fence] of fences) {
    const store = memoryStorage();
    await saveRecord(store, BOT, JSON.parse(due()) as SelfReviewRecord);
    const c = community();
    const h = host(store);
    let answered!: () => void;
    const complete = vi.fn(
      (_model: unknown, _prompt: unknown, signal: AbortSignal) =>
        new Promise<{ text: string }>((resolve, reject) => {
          answered = () => resolve({ text: answer });
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const { lifetime } = start(c, h, completion(complete as never));
    await vi.waitFor(() => expect(complete).toHaveBeenCalled());
    const asked = complete.mock.calls[0]?.[2] as AbortSignal;
    fence(c, h, lifetime);
    // The paid call itself is cancelled, and its answer, if it still comes,
    // is not kept.
    expect(asked.aborted, reason).toBe(true);
    answered();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.lessons(), reason).toBeNull();
    const record = readRecord(store, BOT);
    expect(record.written, reason).toBe(false);
    expect(record.lessons, reason).toEqual([]);
    expect(record.proposal, reason).toBeUndefined();
    // Bestie's plugin stopping writes nothing at all; otherwise the receipt
    // says why it stopped.
    if (reason === "Bestie stopped")
      expect(record.receipts, reason).toEqual([]);
    else expect(record.receipts.at(-1)?.outcome).toBe(`stopped: ${reason}`);
    if (reason === "Reading who your Bestie is.")
      await vi.waitFor(() =>
        expect(h.hooks.schedule?.(BOT)).toBe(
          "Run by Buzz, not a timer. It runs only for your Bestie.",
        ),
      );
  }
});

/** Bestie after one review, with its suggestion waiting. */
async function reviewed() {
  const store = memoryStorage();
  await saveRecord(store, BOT, JSON.parse(due()) as SelfReviewRecord);
  const c = community([
    summary(DM),
    summary(GROUP, {
      channelType: "stream",
      members: [OWNER, BOT, getPublicKey(otherKey)],
    }),
  ]);
  const h = host(store);
  const s = start(c, h);
  await vi.waitFor(() => expect(readRecord(store, BOT).proposal).toBeDefined());
  return { store, c, h, ...s };
}
/** A message sent after the review, which Bestie owes a reply. */
const reply = (key: Uint8Array, channel = DM) =>
  message(key, "Hi", channel, true);
const proposal = (store: AgentStore) =>
  readRecord(store, BOT).proposal as Proposal;

it("keeps the lessons in mem/lessons with the fixed link in core, and the suggestion private until Bestie owes the owner a reply in their private DM", async () => {
  const { store, c, h, review } = await reviewed();
  expect(h.lessons()).toContain(`- ${LESSON}`);
  // Not the suggestion: mem/lessons holds only the lessons.
  expect(h.lessons()).not.toContain("Run the check before each deploy.");
  expect(h.hooks.core.map((line) => line(BOT))).toEqual([LESSONS_LINK]);
  expect(proposal(store)).toMatchObject({ state: "pending", base: "head-1" });
  expect(proposal(store).unlockedAt).toBeUndefined();
  expect(review.card(DM)).toBeUndefined();
  // Someone else's message, the owner elsewhere, a DM not yet confirmed or
  // with someone else in it: still nothing.
  const admit = async (event: RelayEvent) => {
    h.hooks.admitted?.(BOT, event);
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  await admit(reply(otherKey));
  await admit(reply(ownerKey, GROUP));
  // A message the owner sent before the suggestion was made owes nothing
  // about it.
  await admit(message(ownerKey, "Hi"));
  c.channels[0] = summary(DM, { metadataCached: true });
  await admit(reply(ownerKey));
  c.channels[0] = summary(DM, {
    members: [OWNER, BOT, getPublicKey(otherKey)],
  });
  await admit(reply(ownerKey));
  expect(proposal(store).unlockedAt).toBeUndefined();
  // The owner, in their private DM: it shows there, and only there.
  c.channels[0] = summary(DM);
  await admit(reply(ownerKey));
  expect(proposal(store)).toMatchObject({ dm: DM });
  expect(review.card(DM)?.proposal.edit).toEqual({
    kind: "add",
    line: "Run the check before each deploy.",
  });
  expect(review.card(GROUP)).toBeUndefined();
  // Someone else signed in on this device sees none.
  c.signInAs(getPublicKey(otherKey));
  expect(review.card(DM)).toBeUndefined();
});

async function unlocked() {
  const r = await reviewed();
  r.h.hooks.admitted?.(BOT, reply(ownerKey));
  await vi.waitFor(() => expect(r.review.card(DM)).toBeDefined());
  return r;
}

it("applies only the edit the owner was shown, to the head it was made for, and only once", async () => {
  const { store, h, review } = await unlocked();
  // A refusal sends nothing new and leaves it waiting, with why.
  h.applyInstructions.mockResolvedValueOnce({
    status: "refused",
    message: "Offline",
  });
  await expect(review.apply(DM, proposal(store).id)).resolves.toBe("pending");
  expect(proposal(store)).toMatchObject({ state: "pending", error: "Offline" });
  // Applied: exactly the shown line added to the instructions at that head,
  // every byte the owner wrote kept, blank lines and trailing spaces too.
  const owners = `${withFeature(instructions, memory, true)}My own rule.   \n\n`;
  h.set({ config: { instructions: owners } } as Partial<Agent>);
  await expect(review.apply(DM, proposal(store).id)).resolves.toBe("applied");
  expect(h.applyInstructions).toHaveBeenLastCalledWith(
    BOT,
    "head-1",
    `${owners}Run the check before each deploy.`,
    expect.any(Function),
  );
  expect(proposal(store)).toMatchObject({
    state: "applied",
    revision: REVISION,
  });
  // Not twice, nor from another chat or a stale card.
  await expect(review.apply(DM, proposal(store).id)).rejects.toThrow(
    "This suggestion is no longer waiting.",
  );
  await expect(review.apply(GROUP, proposal(store).id)).rejects.toThrow();
  expect(h.applyInstructions).toHaveBeenCalledTimes(2);
});

it("applies nothing over an owner's edit made since, and settles an unknown result only from what the relay shows of the revision it signed", async () => {
  {
    const { store, h, review } = await unlocked();
    // The owner edited the instructions: a new head.
    h.set({ configBase: { instructions: "head-2" } } as Partial<Agent>);
    await expect(review.apply(DM, proposal(store).id)).resolves.toBe(
      "conflict",
    );
    expect(h.applyInstructions).not.toHaveBeenCalled();
    expect(review.card(DM)?.proposal.state).toBe("conflict");
  }
  for (const [shows, settles] of [
    ["current", "applied"],
    ["superseded", "superseded"],
  ] as const) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { store, h, review } = await unlocked();
    // Signed and sent, and its answer lost.
    h.applyInstructions.mockImplementationOnce(
      async (_key, _base, _text, beforeSend) => {
        await beforeSend?.(REVISION);
        return { status: "unknown", revision: REVISION };
      },
    );
    await expect(review.apply(DM, proposal(store).id)).resolves.toBe("unknown");
    expect(proposal(store)).toMatchObject({
      state: "unknown",
      revision: REVISION,
    });
    // While the relay shows nothing of it, it stays unknown and is never
    // sent again, even when the head's text matches what it sent.
    const sent = h.applyInstructions.mock.calls[0]?.[2] ?? "";
    h.set({
      configBase: { instructions: "head-2" },
      config: { instructions: sent },
    } as Partial<Agent>);
    await vi.waitFor(() =>
      expect(h.instructionsRevision).toHaveBeenCalledWith(BOT, REVISION),
    );
    expect(proposal(store).state).toBe("unknown");
    await expect(review.apply(DM, proposal(store).id)).rejects.toThrow();
    expect(h.applyInstructions).toHaveBeenCalledTimes(1);
    // The relay shows that revision: as the head, applied; replaced since
    // in its history, accepted and then superseded, which is not a conflict.
    h.instructionsRevision.mockResolvedValue(shows);
    vi.advanceTimersByTime(11 * 60_000);
    h.set({});
    await vi.waitFor(() => expect(proposal(store).state).toBe(settles));
    expect(h.applyInstructions).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  }
});

it("sends nothing when the DM stops being private between signing and sending, and waits for the owner again", async () => {
  const { store, h, review, c } = await unlocked();
  // Someone joins the DM after Apply was clicked, once the edit is signed.
  h.applyInstructions.mockImplementationOnce(
    async (_key, _base, _text, beforeSend) => {
      c.channels[0] = summary(DM, {
        members: [OWNER, BOT, getPublicKey(otherKey)],
      });
      try {
        await beforeSend?.(REVISION);
      } catch (error) {
        return { status: "refused", message: String(error) };
      }
      throw new Error("sent anyway");
    },
  );
  await expect(review.apply(DM, proposal(store).id)).resolves.toBe("pending");
  // Not an unknown send: nothing went, no revision is kept, and the
  // owner's approval in that DM is gone.
  expect(proposal(store)).toMatchObject({ state: "pending" });
  expect(proposal(store).revision).toBeUndefined();
  expect(proposal(store).unlockedAt).toBeUndefined();
  expect(proposal(store).error).toMatch(/isn't private/);
  expect(review.card(DM)).toBeUndefined();
  // Private again, it shows once the owner writes there again.
  c.channels[0] = summary(DM);
  h.hooks.admitted?.(BOT, reply(ownerKey));
  await vi.waitFor(() => expect(review.card(DM)).toBeDefined());
});

it("sends nothing when Bestie becomes protected while Apply keeps its signed revision, and drops the owner's approval", async () => {
  const { store, h, review } = await unlocked();
  const sent = vi.fn();
  h.applyInstructions.mockImplementationOnce(
    async (_key, _base, _text, beforeSend) => {
      try {
        await beforeSend?.(REVISION);
      } catch (error) {
        return { status: "refused", message: String(error) };
      }
      sent();
      return { status: "saved", revision: REVISION };
    },
  );
  // Protection turns on while the revision is being kept, after the first
  // check.
  const set = store.set.bind(store);
  vi.spyOn(store, "set").mockImplementation(async (key, value) => {
    if (key === recordKey(BOT) && value?.includes(`"revision":"${REVISION}"`))
      h.set({
        protection: { provider: "example", policy: {} },
      } as Partial<Agent>);
    return set(key, value);
  });
  await expect(review.apply(DM, proposal(store).id)).resolves.toBe("pending");
  expect(sent).not.toHaveBeenCalled();
  expect(proposal(store)).toMatchObject({ state: "pending" });
  expect(proposal(store).revision).toBeUndefined();
  expect(proposal(store).unlockedAt).toBeUndefined();
  expect(proposal(store).error).toMatch(/protected/);
});

it("settles an Apply a closed program left mid-send from its revision, and returns one that never got that far to the owner", async () => {
  for (const [left, shows, settles] of [
    [{ revision: REVISION }, "current", "applied"],
    [{ revision: REVISION }, "superseded", "superseded"],
    [{ revision: REVISION }, "unknown", "unknown"],
    [{}, "current", "pending"],
  ] as const) {
    const first = await reviewed();
    first.lifetime.abort();
    const store = first.store;
    const shown = proposal(store);
    // As a program that closed mid-Apply left it.
    await saveRecord(store, BOT, {
      ...readRecord(store, BOT),
      proposal: { ...shown, state: "applying", sentAt: 1, ...left },
    });
    const c = community();
    const h = host(store);
    h.instructionsRevision.mockResolvedValue(shows);
    start(c, h);
    await vi.waitFor(() => expect(proposal(store).state).toBe(settles));
    // Settled without sending the edit again.
    expect(h.applyInstructions).not.toHaveBeenCalled();
    if (!("revision" in left))
      expect(h.instructionsRevision).not.toHaveBeenCalled();
  }
});

it("retires the suggestion and the core link with the lessons note, and a dismissed edit isn't offered again", async () => {
  {
    const { store, h, review } = await unlocked();
    await review.remove(bestie());
    expect(h.lessons()).toBeNull();
    expect(h.hooks.core.map((line) => line(BOT))).toEqual([undefined]);
    expect(review.card(DM)).toBeUndefined();
    expect(readRecord(store, BOT)).toMatchObject({
      written: false,
      lessons: [],
      generation: 1,
    });
  }
  {
    const { store, review } = await unlocked();
    await review.dismiss(DM, proposal(store).id);
    expect(review.card(DM)).toBeUndefined();
    expect((await loadRecord(store, BOT)).proposal?.state).toBe("dismissed");
  }
});

it("refuses a runtime that can't run the review before it is turned on", async () => {
  const c = community();
  const h = host();
  const { review } = start(c, h);
  await expect(review.unavailable(bestie())).resolves.toBeUndefined();
  await expect(
    review.unavailable(bestie({ type: "buzz.pi/pi" } as Partial<Agent>)),
  ).resolves.toBe("Self-review needs a Pi provider set up in Pi's settings.");
  for (const type of ["buzz.codex/codex", "buzz.goose/goose"])
    await expect(
      review.unavailable(bestie({ type } as Partial<Agent>)),
    ).resolves.toBe(
      "Self-review needs Claude with an API key or Pi. Codex and Goose can't run it yet.",
    );
  const keyless = start(c, h, {
    ...completion(),
    modelChoices: vi.fn(async () => [
      { runtime: "buzz.claude-code", models: [] },
    ]),
  });
  await expect(keyless.review.unavailable(bestie())).resolves.toBe(
    "Self-review needs a Claude API key saved in Claude's settings.",
  );
});

it("runs nothing for a protected agent and adds no core link for it", async () => {
  const store = memoryStorage();
  await saveRecord(store, BOT, {
    ...(JSON.parse(due()) as SelfReviewRecord),
    written: true,
  });
  const c = community();
  const h = host(
    store,
    bestie({
      protection: { provider: "example", policy: {} },
    } as unknown as Partial<Agent>),
  );
  const { review, model } = start(c, h);
  await vi.waitFor(() =>
    expect(readRecord(store, BOT).nextDue).toBeUndefined(),
  );
  review.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(h.hooks.schedule?.(BOT)).toBe(
    "Run by Buzz, not a timer. Protected agents can't run it.",
  );
  expect(model.complete).not.toHaveBeenCalled();
  expect(h.hooks.core.map((line) => line(BOT))).toEqual([undefined]);
  // It can't be turned on, and Remove says why it can't run, leaving the
  // note and the record as they are.
  const agent = bestie({
    protection: { provider: "example", policy: {} },
  } as unknown as Partial<Agent>);
  await expect(review.unavailable(agent)).resolves.toBe(
    "Self-review can't run for a protected agent.",
  );
  await expect(review.remove(agent)).rejects.toThrow(PROTECTED_REMOVE);
  expect(readRecord(store, BOT).written).toBe(true);
});

it("keeps a run missed while Buzz was closed, and its switch on, while the agent's Attention is still being read", async () => {
  const store = memoryStorage();
  const missed = JSON.parse(due({ interestSeen: true })) as SelfReviewRecord;
  await saveRecord(store, BOT, missed);
  const c = community();
  // As Attention reads before the relay answers: no Interest, and off.
  const h = host(
    store,
    bestie({
      attention: {},
      attentionEnabled: false,
      attentionPending: true,
    } as Partial<Agent>),
  );
  const { review, model } = start(c, h);
  review.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(h.hooks.schedule?.(BOT)).toBe(
    "Run by Buzz, not a timer. Reading its Attention.",
  );
  expect(readRecord(store, BOT)).toMatchObject({
    enabledAt: missed.enabledAt,
    nextDue: missed.nextDue,
    interestSeen: true,
  });
  expect(model.complete).not.toHaveBeenCalled();
  // Read: the missed run runs once.
  h.set({ ...bestie(), attentionPending: undefined } as unknown as Agent);
  await vi.waitFor(() => expect(model.complete).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(h.lessons()).toContain(`- ${LESSON}`));
});

it("never takes an Apply under way for one a closed program left, even when its last save fails", async () => {
  const { store, h, review } = await unlocked();
  const set = store.set.bind(store);
  let saves = 0;
  vi.spyOn(store, "set").mockImplementation(
    async (...args: Parameters<typeof set>) => {
      const value = String(args[1]);
      if (/"state":"applying"/.test(value) && !/"revision"/.test(value)) {
        await set(...args);
        // The agents change as it reads as applying: the lookup runs.
        h.set({});
        return;
      }
      // The result's save fails once the revision went.
      if (/"state":"applied"/.test(value) && !saves++)
        throw new Error("Disk full");
      return set(...args);
    },
  );
  await expect(review.apply(DM, proposal(store).id)).rejects.toThrow(
    "Disk full",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Sent, with its revision: never back to waiting for the owner.
  expect(proposal(store)).toMatchObject({
    state: "applying",
    revision: REVISION,
  });
  expect(h.applyInstructions).toHaveBeenCalledTimes(1);
});

it("looks up an unconfirmed Apply again on the clock, and lets the owner close it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  {
    const { store, h, review } = await unlocked();
    h.applyInstructions.mockImplementationOnce(
      async (_key, _base, _text, beforeSend) => {
        await beforeSend?.(REVISION);
        return { status: "unknown", revision: REVISION };
      },
    );
    await expect(review.apply(DM, proposal(store).id)).resolves.toBe("unknown");
    // No change to the agents, only the clock: looked up, and again once
    // `SETTLE_MS` has passed.
    vi.advanceTimersByTime(61_000);
    await vi.waitFor(() =>
      expect(h.instructionsRevision).toHaveBeenCalledWith(BOT, REVISION),
    );
    expect(proposal(store).state).toBe("unknown");
    const looked = h.instructionsRevision.mock.calls.length;
    h.instructionsRevision.mockResolvedValue("current");
    vi.advanceTimersByTime(11 * 60_000);
    await vi.waitFor(() => expect(proposal(store).state).toBe("applied"));
    expect(h.instructionsRevision.mock.calls.length).toBeGreaterThan(looked);
    expect(h.applyInstructions).toHaveBeenCalledTimes(1);
  }
  {
    const { store, h, review } = await unlocked();
    h.applyInstructions.mockImplementationOnce(
      async (_key, _base, _text, beforeSend) => {
        await beforeSend?.(REVISION);
        return { status: "unknown", revision: REVISION };
      },
    );
    await review.apply(DM, proposal(store).id);
    expect(review.card(DM)?.proposal.state).toBe("unknown");
    await review.dismiss(DM, proposal(store).id);
    expect(review.card(DM)).toBeUndefined();
    expect(proposal(store).state).toBe("dismissed");
  }
});
