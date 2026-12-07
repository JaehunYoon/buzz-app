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
import { startSelfReview } from "./self-review-host";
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
    core: [] as ((key: string) => string | undefined)[],
    schedule: undefined as ((key: string) => string | undefined) | undefined,
    admitted: undefined as
      | ((key: string, event: RelayEvent) => void)
      | undefined,
  };
  const applyInstructions = vi.fn<
    (key: string, base: string, text: string) => Promise<InstructionsApplied>
  >(async () => ({ status: "saved" }));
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
    selfReviewAccess: (key: string) => (key === BOT ? access : undefined),
    applyInstructions,
  } as unknown as Parameters<typeof startSelfReview>[1];
  return {
    agents,
    hooks,
    applyInstructions,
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

const due = (record: Partial<SelfReviewRecord> = {}) =>
  JSON.stringify({
    ...EMPTY,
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

it("shows Attention the next 4 AM run, clears it while paused, off or without memory, and starts again from the next 4 AM after Resume", async () => {
  const store = memoryStorage();
  const c = community();
  const h = host(store);
  start(c, h);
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
    // Resume, or on again: the next 4 AM, never a run at once.
    h.set(bestie());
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
  // Applied: exactly the shown line added to the instructions at that head.
  await expect(review.apply(DM, proposal(store).id)).resolves.toBe("applied");
  expect(h.applyInstructions).toHaveBeenLastCalledWith(
    BOT,
    "head-1",
    `${withFeature(instructions, memory, true).trimEnd()}\nRun the check before each deploy.\n`,
  );
  // Not twice, nor from another chat or a stale card.
  await expect(review.apply(DM, proposal(store).id)).rejects.toThrow(
    "This suggestion is no longer waiting.",
  );
  await expect(review.apply(GROUP, proposal(store).id)).rejects.toThrow();
  expect(h.applyInstructions).toHaveBeenCalledTimes(2);
});

it("applies nothing over an owner's edit made since, and settles an unknown result only from what the synced head shows", async () => {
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
  {
    const { store, h, review } = await unlocked();
    h.applyInstructions.mockResolvedValueOnce({ status: "unknown" });
    await expect(review.apply(DM, proposal(store).id)).resolves.toBe("unknown");
    // Waiting while the head is the same: it is never sent again.
    h.set({});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(proposal(store).state).toBe("unknown");
    await expect(review.apply(DM, proposal(store).id)).rejects.toThrow();
    // The head moved to the text it sent: applied.
    const sent = h.applyInstructions.mock.calls[0]?.[2] ?? "";
    h.set({
      configBase: { instructions: "head-2" },
      config: { instructions: sent },
    } as Partial<Agent>);
    await vi.waitFor(() => expect(proposal(store).state).toBe("applied"));
  }
  {
    const { store, h, review } = await unlocked();
    h.applyInstructions.mockResolvedValueOnce({ status: "unknown" });
    await review.apply(DM, proposal(store).id);
    // The head moved to someone else's text: not applied.
    h.set({
      configBase: { instructions: "head-2" },
      config: { instructions: "Another edit." },
    } as Partial<Agent>);
    await vi.waitFor(() => expect(proposal(store).state).toBe("conflict"));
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
