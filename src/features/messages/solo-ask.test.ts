// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChannelSummary } from "../relay/contracts";
import { SOLO_LABEL, SOLO_NAMED_LABEL } from "../solo/labels";
import { ChatNotStarted } from "../relay/channel-writes";
import { signedMessageTokenTags } from "./message-tokens";
import type { ComposerToken } from "./composer-token";
import { draftCoordinates, viewRevision } from "../../shared/view-state";
import { getEventHash } from "nostr-tools";
import {
  type HeldQuestion,
  keepQuestions,
  keptAt,
  keptViewKey,
  parseKept,
  type PreparedEvent,
  readHandle,
} from "./kept-questions";
import { mentionDraft } from "./mention-draft";
import { mintHandle, releaseHeldAsk } from "./solo-ask-held";
import { recordSoloAskDelivery, soloAskDelivery } from "./solo-ask-delivery";
import { watchSoloAskDeliveries } from "./solo-ask-provenance";
import { followUpMessage } from "./follow-up-message";
import {
  installWebLocks,
  reachableText,
  removeWebLocks,
} from "./solo-ask-testing";
import {
  type AskGate,
  type AskGateEntry,
  askInSolo,
  type QuestionCustody,
  QuestionNotSent,
  QuestionTakenBack,
  refreshedSoloAskChat,
  soloAskMessage,
  soloAskName,
  type SoloAsk,
} from "./solo-ask";

const viewer = "a".repeat(64),
  agent = "b".repeat(64),
  twin = "d".repeat(64),
  root = "c".repeat(64);
const foo = "11111111-1111-4111-8111-111111111111",
  bar = "22222222-2222-4222-8222-222222222222";
const scope = `https://one.example:${viewer}`;
let restoreLocks = () => {};
/** Events the second windows of a test have made, across its windows. */
let windowEvents = 0;
let madeCount = 0;
/** Events a test's windows make are dated now, as a new send's is, not long ago. */
let freshEvents = false;
beforeEach(() => {
  windowEvents = 0;
  madeCount = 0;
  freshEvents = false;
  restoreLocks = installWebLocks();
});
afterEach(() => {
  restoreLocks();
  vi.restoreAllMocks();
  localStorage.clear();
});

function fakeSession({
  available = true,
  ready,
}: {
  available?: boolean;
  ready?: () => Promise<void>;
} = {}) {
  const channels: ChannelSummary[] = [];
  const starts = new Map<string, Promise<void>>();
  const start = vi.fn(
    (
      id: string,
      name: string,
      members: string[],
      _ttl?: number,
      named?: boolean,
      _setup?: unknown,
      options?: {
        labels?: readonly string[];
        about?: string;
        admins?: readonly string[];
      },
    ) => {
      // Confirmed by the relay: private, as every Solo chat starts.
      channels.push({
        id,
        name,
        channelType: "solo",
        visibility: "private",
        creator: viewer,
        members: [viewer, ...members],
        labels: [
          SOLO_LABEL,
          ...(named ? [SOLO_NAMED_LABEL] : []),
          ...(options?.labels ?? []),
        ],
      } as ChannelSummary);
      // Started at once, unless a test holds the start open; as the real
      // writer does, a start is forgotten once it settles.
      if (!ready)
        return { create: Promise.resolve(), ready: Promise.resolve() };
      const started = ready();
      starts.set(id, started);
      void started.then(
        () => starts.delete(id),
        () => starts.delete(id),
      );
      return { create: Promise.resolve(), ready: started };
    },
  );
  // Whether the chat could be started now; throws when it couldn't.
  const canStart = vi.fn((..._args: unknown[]) => {});
  // The chips a send is signing, as the real publisher reads them.
  const send = vi.fn((..._args: unknown[]) => signedMessageTokenTags());
  // Commands this device has queued that the relay hasn't taken yet.
  const queued: { event: { kind: number; tags: string[][] } }[] = [];
  // General access changes published directly, not through the outbox.
  const attempts = new Map<string, { status: "saving" | "unconfirmed" }>();
  const session = {
    viewer,
    scope,
    channels: { list: () => ({ status: "ready", channels }) },
    channelWrites: {
      available,
      start,
      canStart,
      starting: (id: string) => starts.get(id),
    },
    messages: {
      send,
      sendInput: (_channel: string, content: string) => ({
        kind: 9,
        content,
        tags: [],
      }),
    },
    outbox: { snapshot: () => queued, observeDismiss: () => () => {} },
    channelDetails: { snapshot: (id: string) => attempts.get(id) },
  } as unknown as Parameters<typeof askInSolo>[0];
  return { session, channels, start, canStart, send, queued, attempts };
}
const ask = (extra: Partial<SoloAsk> = {}): SoloAsk => ({
  agent: { pubkey: agent, name: "Bestie" },
  question: "Is launch still Thursday?",
  channelId: foo,
  channelName: "buzz-team",
  ...extra,
});

const plugin = "acme.notes";
const draftKey = `draft:${foo}`;
/** A gate that takes Solo questions, for the plugin `plugin`. */
const gateOf = (hold: AskGateEntry["hold"]): AskGate => [
  { plugin, name: "Acme Notes", hold },
];
/** The composer's custody of a question kept beside draft `draftKey`, on the
 * real kept-question store, as the composer holds it. */
function custody(): QuestionCustody & { calls: string[] } {
  const id = crypto.randomUUID();
  const calls: string[] = [];
  const save = (item: object) =>
    keepQuestions(scope, draftKey, (kept) => [
      ...kept.filter((entry) => entry.id !== id),
      {
        id,
        agent: "Bestie",
        draft: mentionDraft("Is launch still Thursday?"),
        ...item,
      },
    ]);
  return {
    calls,
    keep() {
      calls.push("keep");
      save({ pending: "page" });
    },
    claim() {
      calls.push("claim");
      if (!keptAt(scope, draftKey).some((entry) => entry.id === id))
        return false;
      keepQuestions(scope, draftKey, (kept) =>
        kept.filter((entry) => entry.id !== id),
      );
      return true;
    },
    revoke() {
      calls.push("revoke");
      const saved = keepQuestions(
        scope,
        draftKey,
        (kept) =>
          kept.map((entry) =>
            entry.id === id
              ? { ...entry, held: undefined, pending: "page" }
              : entry,
          ),
        { durable: true },
      );
      return (
        saved &&
        !parseKept(viewRevision(scope, keptViewKey(draftKey))).find(
          (entry) => entry.id === id,
        )?.held
      );
    },
    hold(held) {
      calls.push("hold");
      if (!keptAt(scope, draftKey).some((entry) => entry.id === id))
        throw new QuestionTakenBack();
      const taken = {
        ...held,
        handle: mintHandle(scope, draftKey, id),
        at: Date.now(),
      };
      save({ held: taken });
      return taken;
    },
  };
}

it("names the chat <channel>-ask-<agent>, lowercase and hyphenated", () => {
  expect(soloAskName("buzz-team", "Bestie")).toBe("buzz-team-ask-bestie");
  expect(soloAskName("#Launch  Plans 2026!", "Dr. Pollen ✨")).toBe(
    "launch-plans-2026-ask-dr-pollen",
  );
  expect(soloAskName("Café", "Zoë")).toBe("cafe-ask-zoe");
  expect(soloAskName("🚀", "🤖")).toBe("channel-ask-agent");
  expect(soloAskName("x".repeat(200), "y".repeat(200)).length).toBeLessThan(
    120,
  );
});

it("starts one Solo chat for the first ask from a channel, and continues it for the next", async () => {
  const f = fakeSession();
  const first = askInSolo(f.session, ask());
  expect(first.reused).toBe(false);
  // The question follows once the relay has made the chat.
  expect(f.send).not.toHaveBeenCalled();
  await first.ready;
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.start).toHaveBeenCalledExactlyOnceWith(
    first.channelId,
    "buzz-team-ask-bestie",
    [agent],
    undefined,
    true,
    undefined,
    {
      labels: [`buzz.ask:${foo}`],
      about: `Questions for Bestie from #buzz-team: buzz://channel/${foo}`,
    },
  );
  expect(f.send).toHaveBeenLastCalledWith(
    first.channelId,
    `Is launch still Thursday?\n\n(Asked from buzz://channel/${foo}, where you can’t reply.)`,
    [agent],
    [],
    undefined,
    [],
    {},
    // Every delivery of it checks the chat is still private.
    {
      hold: expect.any(Function),
      active: expect.any(Function),
      prepared: { before: expect.any(Function) },
    },
  );
  const second = askInSolo(f.session, ask({ question: "And the venue?" }));
  expect(second).toMatchObject({ channelId: first.channelId, reused: true });
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send.mock.lastCall?.[0]).toBe(first.channelId);
});

it.each([
  { shared: ["new", "old"], chosen: undefined },
  { shared: ["new"], chosen: "old" },
])(
  "reads whichever earlier chat it finally picks from the relay, so a stale older chat can't take the question (shared: $shared)",
  async ({ shared, chosen }) => {
    const f = fakeSession();
    const chat = (name: string, updatedAt: number): ChannelSummary =>
      ({
        id: name === "new" ? foo : bar,
        name,
        channelType: "solo",
        visibility: "private",
        creator: viewer,
        members: [viewer, agent],
        labels: [SOLO_LABEL, `buzz.ask:${foo}`],
        updatedAt,
      }) as ChannelSummary;
    f.channels.push(chat("new", 2), chat("old", 1));
    const id = (name: string) => (name === "new" ? foo : bar);
    // The relay's rosters show the shared chats have a reader; this device
    // learns it only by reading.
    const read: string[] = [];
    Object.assign(f.session.channelWrites, {
      refreshMembership: async (target: string) => {
        read.push(target);
        const at = f.channels.findIndex((item) => item.id === target);
        const current = f.channels[at] as ChannelSummary;
        if (shared.some((name) => id(name) === target))
          f.channels[at] = { ...current, members: [viewer, agent, twin] };
        return f.channels[at] as ChannelSummary;
      },
    });
    const found = await refreshedSoloAskChat(f.session, agent, foo);
    expect(found?.id).toBe(chosen ? id(chosen) : undefined);
    // Asked now, the question goes to that chat, or to a new one.
    const asked = askInSolo(f.session, ask());
    expect(asked.reused).toBe(!!chosen);
    if (chosen) expect(asked.channelId).toBe(id(chosen));
    else expect([foo, bar]).not.toContain(asked.channelId);
    // Each chat is read once; the newest, then the one it gave way to.
    expect(read).toEqual([foo, bar]);
  },
);

it("asks only in the chat the caller read, or in a new one, never in an older chat it did not read", () => {
  const f = fakeSession();
  const chat = (id: string, updatedAt: number): ChannelSummary =>
    ({
      id,
      name: "x",
      channelType: "solo",
      visibility: "private",
      creator: viewer,
      members: [viewer, agent],
      labels: [SOLO_LABEL, `buzz.ask:${foo}`],
      updatedAt,
    }) as ChannelSummary;
  const [newer, older] = [chat(foo, 2), chat(bar, 1)];
  // The newer chat was read and has a reader now; the older one, whose roster
  // this device never refreshed, still looks private.
  f.channels.push({ ...newer, members: [viewer, agent, twin] }, older);
  const next = askInSolo(
    f.session,
    ask(),
    undefined,
    undefined,
    undefined,
    null,
  );
  expect(next.reused).toBe(false);
  expect([foo, bar]).not.toContain(next.channelId);
  // The chat that was read, and still qualifies, is used.
  const g = fakeSession();
  g.channels.push({ ...newer, members: [viewer, agent, twin] }, older);
  expect(
    askInSolo(g.session, ask(), undefined, undefined, undefined, older),
  ).toMatchObject({ reused: true, channelId: bar });
});

it("hands a question for an existing chat to the follow-up queue bound to that chat staying private to the viewer and the agent", () => {
  const f = fakeSession();
  askInSolo(f.session, ask());
  const queue = vi.fn((..._args: unknown[]) => undefined);
  const second = askInSolo(
    f.session,
    ask({ question: "And the venue?" }),
    undefined,
    queue,
  );
  expect(second).toMatchObject({ reused: true, queued: true });
  // What the queue saves and publishes later carries the requirement, so a
  // wait or a restart can't send it into a chat that has since opened up.
  expect(queue.mock.calls[0]?.[0]).toMatchObject({
    recipients: [agent],
    soloAsk: { agent },
  });
});

it("finds the chat by its agent and source channel, not its name", () => {
  const f = fakeSession();
  const first = askInSolo(f.session, ask());
  f.channels.splice(0, 1, {
    ...(f.channels[0] as ChannelSummary),
    name: "renamed",
  });
  // A different device: nothing saved locally.
  localStorage.clear();
  expect(askInSolo(f.session, ask()).channelId).toBe(first.channelId);
});

it("keeps a separate chat for each source channel, and for agents that share a name", () => {
  const f = fakeSession();
  const one = askInSolo(f.session, ask());
  const other = askInSolo(
    f.session,
    ask({ channelId: bar, channelName: "bar" }),
  );
  const named = askInSolo(
    f.session,
    ask({ agent: { pubkey: twin, name: "bestie!" } }),
  );
  expect(new Set([one, other, named].map((item) => item.channelId)).size).toBe(
    3,
  );
  expect(f.start.mock.calls.map((call) => call[1])).toEqual([
    "buzz-team-ask-bestie",
    "bar-ask-bestie",
    "buzz-team-ask-bestie",
  ]);
  expect(askInSolo(f.session, ask()).channelId).toBe(one.channelId);
  expect(
    askInSolo(f.session, ask({ agent: { pubkey: twin, name: "bestie!" } }))
      .channelId,
  ).toBe(named.channelId);
});

it.each([
  [
    "archived",
    (chat: ChannelSummary) => ({ ...chat, archived: true as const }),
  ],
  [
    "without the agent",
    (chat: ChannelSummary) => ({ ...chat, members: [viewer] }),
  ],
  ["someone else's", (chat: ChannelSummary) => ({ ...chat, creator: twin })],
  ["gone", () => undefined],
  // Shared: a Solo chat keeps its labels when it is shared.
  [
    "open to the community",
    (chat: ChannelSummary) => ({ ...chat, visibility: "public" as const }),
  ],
  [
    "joined by someone else",
    (chat: ChannelSummary) => ({
      ...chat,
      members: [...(chat.members ?? []), twin],
    }),
  ],
  [
    "of unconfirmed visibility",
    (chat: ChannelSummary) => ({ ...chat, visibility: undefined }),
  ],
  [
    "private only in saved metadata",
    (chat: ChannelSummary) => ({ ...chat, metadataCached: true as const }),
  ],
  // A Guest there can read the question but never answer it.
  [
    "Viewing only for the agent",
    (chat: ChannelSummary) => ({ ...chat, guests: [agent] }),
  ],
])("starts a new chat when the earlier one is %s", (_, change) => {
  const f = fakeSession();
  const first = askInSolo(f.session, ask());
  const changed = change(f.channels[0] as ChannelSummary);
  f.channels.splice(0, 1, ...(changed ? [changed] : []));
  const next = askInSolo(f.session, ask());
  expect(next.reused).toBe(false);
  expect(next.channelId).not.toBe(first.channelId);
  // Later asks continue the replacement.
  expect(askInSolo(f.session, ask()).channelId).toBe(next.channelId);
});

it("remembers a source channel a label can't hold on this device", () => {
  const f = fakeSession();
  const first = askInSolo(f.session, ask({ channelId: "Legacy Room" }));
  expect(f.start.mock.lastCall?.[6]).toEqual({
    about: "Questions for Bestie from #buzz-team: buzz://channel/Legacy%20Room",
  });
  expect(askInSolo(f.session, ask({ channelId: "Legacy Room" }))).toMatchObject(
    {
      channelId: first.channelId,
      reused: true,
    },
  );
});

it("links a thread's root, so the agent reads the thread it was asked from", () => {
  expect(soloAskMessage(ask({ threadRootId: root }), scope)).toBe(
    `Is launch still Thursday?\n\n(Asked from a thread you can’t reply in: buzz://message?channel=${foo}&id=${root}&thread=${root})`,
  );
});

it("creates and sends nothing when Solo chats are unavailable", () => {
  const f = fakeSession({ available: false });
  expect(() => askInSolo(f.session, ask())).toThrow(
    "Solo chats are unavailable right now. Your draft is kept.",
  );
  expect(f.start).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("waits on a chat this device is still starting, then continues it", async () => {
  let release = (): void => {};
  const f = fakeSession({
    ready: () => new Promise<void>((resolve) => (release = resolve)),
  });
  const first = askInSolo(f.session, ask());
  // Nothing is sent until the relay has made the chat.
  expect(f.send).not.toHaveBeenCalled();
  // Listed before the relay confirms it: pending, no visibility yet.
  const { visibility: _visibility, ...listed } = f
    .channels[0] as ChannelSummary;
  f.channels.splice(0, 1, { ...listed, pending: true } as ChannelSummary);
  // A refusal would withdraw a question queued behind the first, after its
  // draft was cleared, so a second ask is refused and sends nothing.
  expect(() => askInSolo(f.session, ask({ question: "And Friday?" }))).toThrow(
    "Your Solo chat with Bestie is still starting. Ask again once it’s ready. Your draft is kept.",
  );
  expect(f.send).not.toHaveBeenCalled();
  f.channels.splice(0, 1, {
    ...listed,
    visibility: "private",
  } as ChannelSummary);
  release();
  await first.ready;
  expect(f.send).toHaveBeenCalledOnce();
  // Once started, the next ask continues it.
  const second = askInSolo(f.session, ask({ question: "And Friday?" }));
  expect(second).toMatchObject({ channelId: first.channelId, reused: true });
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledTimes(2);
});

it("reports a chat the relay never made, and shows a gate and sends nothing", async () => {
  let refuse = (): void => {};
  const refused = new ChatNotStarted("refused");
  const f = fakeSession({
    ready: () =>
      new Promise<void>((_, reject) => (refuse = () => reject(refused))),
  });
  const gate = vi.fn<AskGateEntry["hold"]>(() => false);
  const first = askInSolo(f.session, ask(), gateOf(gate), undefined, custody());
  expect(() => askInSolo(f.session, ask())).toThrow("still starting");
  refuse();
  await expect(first.ready).rejects.toBe(refused);
  await expect(first.delivery()).rejects.toBe(refused);
  // The gate was never shown a question for a chat that was never made.
  expect(gate).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("signs the question's chips, as an ordinary send does", async () => {
  const f = fakeSession();
  const tokens: ComposerToken[] = [
    { kind: "skill", id: "review", label: "review", target: agent },
    { kind: "folder", id: "/work/launch", label: "launch" },
  ];
  await askInSolo(f.session, ask({ tokens })).ready;
  const [tag] = (f.send.mock.results[0]?.value ?? []) as string[][];
  expect(tag?.[0]).toBe("buzz-tokens-v1");
  expect(JSON.parse(tag?.[1] ?? "[]")).toEqual(tokens);
  // A question without chips signs none.
  await askInSolo(f.session, ask()).ready;
  expect(f.send.mock.results[1]?.value).toEqual([]);
});

it("sends the model and effort chosen for the agent, as an ordinary send does", async () => {
  const f = fakeSession();
  await askInSolo(f.session, ask({ pick: { model: "opus", effort: "high" } }))
    .ready;
  expect(f.send.mock.lastCall?.[6]).toEqual({
    [agent]: { model: "opus", effort: "high" },
  });
  // Without a choice the agent runs with its defaults.
  await askInSolo(f.session, ask()).ready;
  expect(f.send.mock.lastCall?.[6]).toEqual({});
});

it("starts a new chat while a command that changes who can read the old one is still queued", () => {
  const f = fakeSession();
  const first = askInSolo(f.session, ask());
  // Someone is being added to the chat, or it is being opened up: the roster
  // doesn't show it yet, but the question would go out behind it.
  for (const kind of [9000, 9001, 9002]) {
    f.queued.splice(0, f.queued.length, {
      event: {
        kind,
        tags: [
          ["h", first.channelId],
          ["p", twin],
        ],
      },
    });
    const next = askInSolo(f.session, ask());
    expect(next.reused).toBe(false);
    expect(next.channelId).not.toBe(first.channelId);
    // Each replacement is listed; drop it to try the next kind on the first.
    f.channels.pop();
  }
  // What is queued for another chat, or isn't about who reads, changes nothing.
  f.queued.splice(
    0,
    f.queued.length,
    {
      event: {
        kind: 9000,
        tags: [
          ["h", bar],
          ["p", twin],
        ],
      },
    },
    { event: { kind: 9, tags: [["h", first.channelId]] } },
  );
  expect(askInSolo(f.session, ask())).toMatchObject({
    channelId: first.channelId,
    reused: true,
  });
});

it("makes an agent the viewer owns an Admin of the chat, as any Solo chat they start does", () => {
  const f = fakeSession();
  askInSolo(
    f.session,
    ask({ agent: { pubkey: agent, name: "Bestie", own: true } }),
  );
  expect(f.start.mock.lastCall?.[6]).toMatchObject({ admins: [agent] });
  // Someone else's agent gets no Admin from the viewer.
  askInSolo(
    f.session,
    ask({ channelId: bar, agent: { pubkey: twin, name: "Other" } }),
  );
  expect(f.start.mock.lastCall?.[6]).not.toHaveProperty("admins");
});

it("shows a gate a handoff, not a message, once the relay has made the chat, and keeps the question in the host for the gate that takes it", async () => {
  const f = fakeSession();
  const c = custody();
  const hold = vi.fn<AskGateEntry["hold"]>(() => true);
  const kept = askInSolo(
    f.session,
    ask({ threadRootId: root }),
    gateOf(hold),
    undefined,
    c,
  );
  // Not before the chat exists.
  expect(hold).not.toHaveBeenCalled();
  await expect(kept.delivery()).resolves.toEqual({ status: "held" });
  expect(hold).toHaveBeenCalledOnce();
  const handoff = hold.mock.calls[0]?.[0];
  const question = `Is launch still Thursday?\n\n(Asked from a thread you can’t reply in: buzz://message?channel=${foo}&id=${root}&thread=${root})`;
  // Only the opaque handle: no text, chat or agent, and nothing a plugin
  // could read them from, own or inherited.
  expect(handoff).toEqual({ handle: expect.any(String) });
  expect(Reflect.ownKeys(handoff ?? {})).toEqual(["handle"]);
  expect(Object.getPrototypeOf(handoff)).toBe(Object.prototype);
  const reachable = reachableText(handoff);
  for (const secret of [
    "launch",
    "Thursday",
    kept.channelId,
    agent,
    "Bestie",
    foo,
    draftKey,
    root,
  ])
    expect(reachable).not.toContain(secret);
  // The question itself stays with the host, on this device, held for that
  // plugin: kept until the plugin releases the handle.
  expect(c.calls).toEqual(["keep", "hold"]);
  expect(keptAt(scope, draftKey)[0]?.held).toEqual({
    handle: handoff?.handle,
    gate: plugin,
    gateName: "Acme Notes",
    chat: kept.channelId,
    agent,
    text: question,
    picks: {},
    at: expect.any(Number),
  });
  // The chat is made for what is sent later; nothing is sent.
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.start.mock.lastCall?.[0]).toBe(kept.channelId);
  expect(f.send).not.toHaveBeenCalled();
  // The next ask continues that chat.
  expect(askInSolo(f.session, ask()).channelId).toBe(kept.channelId);
});

it("keeps a question a gate took out of the saved data Stable v1.0.11 reads: no follow-up, no draft, and nothing in the outbox until it is released", async () => {
  const f = fakeSession();
  const kept = askInSolo(
    f.session,
    ask(),
    gateOf(() => true),
    undefined,
    custody(),
  );
  await kept.delivery();
  // Stable's `followUpStorage.load` (v1.0.11 follow-up-storage.ts) and
  // `listDraftViews` (view-state.ts) read a saved key only by these prefixes.
  const keys = Object.keys(localStorage).flatMap((storageKey) => {
    const pair: unknown = JSON.parse(storageKey.slice("buzz-view.v1:".length));
    return Array.isArray(pair) && pair[0] === scope ? [String(pair[1])] : [];
  });
  // The kept list, and the index from the handle to it (see
  // `handleViewKey`): both keys an older Buzz neither lists nor reads.
  expect(keys.sort()).toEqual(
    [
      `kept-questions:${draftKey}`,
      `solo-ask-handle:${keptAt(scope, draftKey)[0]?.held?.handle}`,
    ].sort(),
  );
  expect(keys.filter((key) => key.startsWith("follow-up:"))).toEqual([]);
  expect(keys.filter((key) => draftCoordinates(key))).toEqual([]);
  expect(f.queued).toEqual([]);
  expect(f.send).not.toHaveBeenCalled();
});

it("doesn't show a gate a question this device can't keep for it", async () => {
  const f = fakeSession();
  await askInSolo(f.session, ask()).ready;
  const hold = vi.fn<AskGateEntry["hold"]>(() => true);
  const c = custody();
  c.hold = () => {
    throw new Error("Couldn’t save this question on this device.");
  };
  expect(() => askInSolo(f.session, ask(), gateOf(hold), undefined, c)).toThrow(
    "Couldn’t save this question",
  );
  expect(hold).not.toHaveBeenCalled();
  // Nor with nothing to keep it in.
  expect(() => askInSolo(f.session, ask(), gateOf(hold))).toThrow(
    "couldn’t be saved on this device",
  );
  expect(hold).not.toHaveBeenCalled();
});

it("takes a question back from a gate that lets it through, which then asks as if none were there", async () => {
  const f = fakeSession();
  const c = custody();
  const passed = vi.fn<AskGateEntry["hold"]>(() => false);
  const asked = askInSolo(f.session, ask(), gateOf(passed), undefined, c);
  void asked.delivery().catch(() => {});
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
  expect(c.calls).toEqual(["keep", "hold", "claim"]);
  expect(keptAt(scope, draftKey)).toEqual([]);
  // The handle it was shown no longer releases anything.
  await expect(
    releaseHeldAsk(
      f.session as never,
      plugin,
      passed.mock.calls[0]?.[0].handle ?? "",
    ),
  ).rejects.toThrow("no longer waiting");
  expect(f.send).toHaveBeenCalledOnce();
});

it("asks a gate about a question for a new chat, and takes it out, under the lock another window's release of its handle takes, so the question is sent once", async () => {
  const f = fakeSession();
  Object.assign(f.session.channelWrites, {
    refreshMembership: async (id: string) =>
      f.channels.find((chat) => chat.id === id),
  });
  const c = custody();
  // The draft's kept-question lock, granted a moment later, as it can be
  // when another window asks for it in the same moment.
  c.exclusive = <T>(run: () => T) =>
    new Promise((resolve) => setTimeout(resolve, 20)).then(() =>
      navigator.locks.request(`buzz-solo-ask:${scope}:${draftKey}`, async () =>
        run(),
      ),
    ) as Promise<T>;
  let released: Promise<unknown> | undefined;
  // The plugin lets the question through here, while its copy in another
  // window releases the handle it was just given.
  const passed = vi.fn<AskGateEntry["hold"]>(({ handle }) => {
    released = releaseHeldAsk(f.session as never, plugin, handle).then(
      (id) => ({ id }),
      (error: unknown) => ({ error: (error as Error).message }),
    );
    return false;
  });
  const asked = askInSolo(f.session, ask(), gateOf(passed), undefined, c);
  void asked.delivery().catch(() => {});
  await vi.waitFor(() => expect(passed).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(f.send).toHaveBeenCalled());
  // The release waited for the claim, and found the question gone.
  expect(await released).toMatchObject({
    error: expect.stringMatching(/no longer waiting/),
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(f.send).toHaveBeenCalledOnce();
  expect(c.calls).toEqual(["keep", "hold", "claim"]);
  expect(keptAt(scope, draftKey)).toEqual([]);
});

it("sends nothing when a gate refuses a question for a new chat, and keeps the empty chat for the next ask", async () => {
  const f = fakeSession();
  const c = custody();
  const refused = askInSolo(
    f.session,
    ask({ channelId: "Legacy Room" }),
    gateOf(() => ({ refuse: "No secrets." })),
    undefined,
    c,
  );
  // The chat is made first; the gate refuses only once it exists.
  expect(f.start).toHaveBeenCalledOnce();
  await expect(refused.delivery()).rejects.toThrow(QuestionNotSent);
  await expect(refused.delivery()).rejects.toThrow("No secrets.");
  expect(f.send).not.toHaveBeenCalled();
  // Out of keeping, as before: the composer gives it back to the draft.
  expect(c.calls).toEqual(["keep", "hold", "claim"]);
  expect(keptAt(scope, draftKey)).toEqual([]);
  // The confirmed chat stays, empty and private, and the next ask continues it.
  const next = askInSolo(f.session, ask({ channelId: "Legacy Room" }));
  expect(next).toMatchObject({ reused: true, channelId: refused.channelId });
  expect(f.start).toHaveBeenCalledOnce();
});

it("throws at once when a gate refuses a question for a chat that already exists, creating and sending nothing", async () => {
  const f = fakeSession();
  await askInSolo(f.session, ask()).ready;
  f.send.mockClear();
  expect(() =>
    askInSolo(
      f.session,
      ask(),
      gateOf(() => ({ refuse: "No secrets." })),
      undefined,
      custody(),
    ),
  ).toThrow("No secrets.");
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
});

/** Two gates that take Solo questions, `acme.a` first. */
const gatesOf = (
  first: AskGateEntry["hold"],
  second: AskGateEntry["hold"],
): AskGate => [
  { plugin: "acme.a", name: "Acme A", hold: first },
  { plugin: "acme.b", name: "Acme B", hold: second },
];

it("passes a question to the next gate when a gate throws, once the throwing gate's handle has ended for good", async () => {
  const f = fakeSession();
  await askInSolo(f.session, ask()).ready;
  f.send.mockClear();
  const c = custody();
  const handles: string[] = [];
  let atSecond: unknown;
  const kept = askInSolo(
    f.session,
    ask(),
    gatesOf(
      (handoff) => {
        handles.push(handoff.handle);
        throw new Error("plugin bug");
      },
      (handoff) => {
        handles.push(handoff.handle);
        // By now the first gate's handle is gone from storage.
        atSecond = readHandle(scope, handles[0] ?? "");
        return true;
      },
    ),
    undefined,
    c,
  );
  await expect(kept.delivery()).resolves.toEqual({ status: "held" });
  expect(c.calls).toEqual(["keep", "hold", "revoke", "hold"]);
  expect(atSecond).toBeNull();
  expect(handles).toHaveLength(2);
  expect(handles[0]).not.toBe(handles[1]);
  // Held by the second gate only, and the first's handle releases nothing.
  expect(keptAt(scope, draftKey)).toHaveLength(1);
  expect(keptAt(scope, draftKey)[0]?.held).toMatchObject({
    gate: "acme.b",
    handle: handles[1],
  });
  await expect(
    releaseHeldAsk(f.session as never, "acme.a", handles[0] ?? ""),
  ).rejects.toThrow("no longer waiting");
  expect(f.send).not.toHaveBeenCalled();
});

it("passes a question to the next gate when a gate throws, for a new chat too, and asks as usual when the only gate throws", async () => {
  const f = fakeSession();
  const second = vi.fn<AskGateEntry["hold"]>(() => false);
  const c = custody();
  const asked = askInSolo(
    f.session,
    ask({ channelId: "Legacy Room" }),
    gatesOf(() => {
      throw new Error("plugin bug");
    }, second),
    undefined,
    c,
  );
  void asked.delivery().catch(() => {});
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
  // Both gates were asked, the throwing one's handle ended first, and the
  // question then went on as any question does.
  expect(second).toHaveBeenCalledOnce();
  expect(c.calls).toEqual(["keep", "hold", "revoke", "hold", "claim"]);
  expect(keptAt(scope, draftKey)).toEqual([]);
});

it("stops, and keeps the question held and recoverable, when a throwing gate's handle can't be ended on this device", async () => {
  const f = fakeSession();
  await askInSolo(f.session, ask()).ready;
  const c = custody();
  const later = vi.fn<AskGateEntry["hold"]>(() => true);
  let handle = "";
  const kept = askInSolo(
    f.session,
    ask(),
    gatesOf((handoff) => {
      handle = handoff.handle;
      // Storage stops taking changes to the kept questions.
      const set = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key.includes("kept-questions")) throw new Error("quota");
        return set.call(this, key, value);
      });
      throw new Error("plugin bug");
    }, later),
    undefined,
    c,
  );
  // Held, not refused: the question is still the first gate's, in its list.
  await expect(kept.delivery()).resolves.toEqual({ status: "held" });
  expect(later).not.toHaveBeenCalled();
  expect(c.calls).toEqual(["keep", "hold", "revoke"]);
  vi.restoreAllMocks();
  expect(keptAt(scope, draftKey)).toHaveLength(1);
  expect(keptAt(scope, draftKey)[0]?.held).toMatchObject({
    gate: "acme.a",
    handle,
  });
  // Recoverable: the person can still take it back, and its gate can still
  // release it, from what this device saved.
  expect(readHandle(scope, handle)).not.toBeNull();
});

type Delivery = "sending" | "accepted" | "unknown" | "failed" | "seen";
type OutboxEntry = {
  event: { id: string; kind: number; tags: string[][] };
  delivery: Delivery;
};
/** The Outbox as a release sees it: this window's operations, and the saved
 * journal every window of the community shares. `persist: false` is a window
 * that dies before its entry is saved. */
function fakeOutbox(journal: Map<string, OutboxEntry>, persist = () => true) {
  const live = new Map<string, OutboxEntry>();
  const listeners = new Set<() => void>();
  const dismissals = new Set<(item: OutboxEntry) => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  const outbox = {
    snapshot: () => [...live.values()],
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observeDismiss: (listener: (item: OutboxEntry) => void) => {
      dismissals.add(listener);
      return () => dismissals.delete(listener);
    },
    ready: async () => {},
    withRecoveryJournal: async (
      _key: string,
      run: (journal: object) => Promise<unknown>,
    ) =>
      run({
        flush: async () => {},
        read: async () => [...journal.values()],
        adopt: () => {},
      }),
    retry: vi.fn((id: string) => {
      const entry = live.get(id);
      if (entry) live.set(id, { ...entry, delivery: "sending" });
      changed();
    }),
    dismiss: vi.fn(async (id: string) => {
      // As the real Outbox: a delivery under way can't be dismissed.
      const entry = live.get(id);
      if (entry?.delivery === "sending") return;
      live.delete(id);
      journal.delete(id);
      changed();
      // The person's Remove, as the real Outbox tells its observers.
      if (entry) for (const listener of [...dismissals]) listener(entry);
    }),
  };
  return {
    outbox,
    live,
    /** The window made an entry; it is saved, unless it died first. */
    add(id: string, delivery: Delivery = "sending") {
      const entry = { event: { id, kind: 9, tags: [] }, delivery };
      live.set(id, entry);
      if (persist()) journal.set(id, entry);
      changed();
    },
    /** The window restarts: what it knows is what the journal saved. */
    restore() {
      live.clear();
      for (const [id, entry] of journal) live.set(id, entry);
    },
    set(id: string, delivery: Delivery) {
      const entry = live.get(id);
      if (!entry) return;
      live.set(id, { ...entry, delivery });
      if (journal.has(id)) journal.set(id, { ...entry, delivery });
      changed();
    },
    /** The entry is retired once the relay confirmed it. */
    retire(id: string) {
      live.delete(id);
      journal.delete(id);
      changed();
    },
  };
}

/** What the real Outbox does with a held send: it makes the event, tells
 * `prepared.before` its id before anything is queued (a throw there queues
 * nothing), and queues `prepared.event` again exactly as it was. */
function outboxSend(
  ob: ReturnType<typeof fakeOutbox>,
  make: () => string,
  queued: (id: string) => void = () => {},
  /** Make the event as the real Outbox does: its id is its own hash. */
  real = false,
) {
  return (...args: unknown[]) => {
    const prepared = (
      args[7] as
        | {
            prepared?: {
              event?: { id: string };
              before?: (event: object) => void;
            };
          }
        | undefined
    )?.prepared;
    const made = {
      pubkey: viewer,
      // Each real event of a test is a different one, as a new send's is.
      created_at: real
        ? (freshEvents ? Math.floor(Date.now() / 1000) : 1_700_000_000) +
          ++madeCount
        : 1,
      kind: 9,
      content: String(args[1]),
      tags: [
        ["h", String(args[0])],
        ["p", agent],
      ],
    };
    const event = prepared?.event ?? {
      ...made,
      id: real ? getEventHash(made) : make(),
    };
    if (ob.live.has(event.id)) return event.id as never;
    prepared?.before?.(event);
    queued(event.id);
    ob.add(event.id);
    return event.id as never;
  };
}

/** A question a gate took, and the way to release it from `f`'s session. */
async function takenQuestion() {
  const f = fakeSession();
  const handoffs: { handle: string }[] = [];
  const kept = askInSolo(
    f.session,
    ask(),
    gateOf((handoff) => {
      handoffs.push(handoff);
      return true;
    }),
    undefined,
    custody(),
  );
  await kept.delivery();
  const chat = f.channels.find((item) => item.id === kept.channelId);
  Object.assign(f.session.channelWrites, {
    refreshMembership: async () => chat as ChannelSummary,
  });
  const journal = new Map<string, OutboxEntry>();
  const ob = fakeOutbox(journal);
  Object.assign(f.session, { outbox: ob.outbox });
  let sent = 0;
  f.send.mockImplementation(outboxSend(ob, () => `event-${++sent}`));
  return {
    f,
    chat: chat as ChannelSummary,
    ob,
    journal,
    handle: handoffs[0]?.handle as string,
    release: (handle?: string, as = plugin) =>
      releaseHeldAsk(
        f.session as never,
        as,
        handle ?? (handoffs[0]?.handle as string),
      ),
  };
}

/** A second window of the same community: a fresh copy of the release code,
 * with its own Outbox over the same saved journal, and the same saved
 * questions and Web Locks as any window of one browser. */
async function otherWindow(
  taken: Awaited<ReturnType<typeof takenQuestion>>,
  {
    persist = () => true,
    real = false,
  }: { persist?: () => boolean; real?: boolean } = {},
) {
  vi.resetModules();
  const held = await import("./solo-ask-held");
  const kept = await import("./kept-questions");
  const ob = fakeOutbox(taken.journal, persist);
  ob.restore();
  const published: string[] = [];
  const session = {
    ...taken.f.session,
    outbox: ob.outbox,
    messages: {
      send: vi.fn(
        outboxSend(
          ob,
          () => `window-event-${++windowEvents}`,
          (id) => published.push(id),
          real,
        ),
      ),
    },
  };
  return {
    held,
    ob,
    published,
    session,
    keptAt: kept.keptAt,
    release: (handle = taken.handle, as = plugin) =>
      held.releaseHeldAsk(session as never, as, handle),
    settle: () =>
      held.withKeptLock(scope, draftKey, () =>
        held.settleTransfers(session as never, draftKey),
      ),
    /** The questions this window can offer Retry this delivery for. */
    stranded: () =>
      held.withKeptLock(scope, draftKey, () =>
        held.reconcileStranded(session as never, draftKey),
      ),
    /** The person's Retry this delivery. */
    retry: (item: string) =>
      held.retryStrandedAsk(session as never, draftKey, item),
  };
}

it("sends a question a gate took when it releases the handle, into its Solo chat, guarded like any ask, and takes it out of keeping once the relay has it", async () => {
  const { f, chat, ob, release } = await takenQuestion();
  await expect(release()).resolves.toBe("event-1");
  expect(f.send).toHaveBeenCalledExactlyOnceWith(
    chat.id,
    `Is launch still Thursday?\n\n(Asked from buzz://channel/${foo}, where you can’t reply.)`,
    [agent],
    [],
    undefined,
    [],
    {},
    {
      hold: expect.any(Function),
      active: expect.any(Function),
      prepared: { before: expect.any(Function) },
    },
  );
  // Handed over and saved, but not yet taken by the relay: still kept, so a
  // Retry can find the question's chat and agent.
  expect(keptAt(scope, draftKey)[0]?.held?.transfer).toMatchObject({
    eventId: "event-1",
    saved: true,
  });
  ob.set("event-1", "accepted");
  await vi.waitFor(() => expect(keptAt(scope, draftKey)).toEqual([]));
});

it("delivers a question once however often, or at once, it is released", async () => {
  const { f, release } = await takenQuestion();
  const both = await Promise.all([release(), release()]);
  expect(both).toEqual(["event-1", "event-1"]);
  await expect(release()).resolves.toBe("event-1");
  expect(f.send).toHaveBeenCalledOnce();
});

it("delivers a question once when two windows release its handle at the same time, and the second gets the same event", async () => {
  const a = await takenQuestion();
  const b = await otherWindow(a);
  const both = await Promise.all([a.release(), b.release()]);
  expect(both[0]).toBe("event-1");
  expect(both[1]).toBe("event-1");
  expect(a.f.send).toHaveBeenCalledOnce();
  expect(b.published).toEqual([]);
  // One saved entry, one delivery.
  expect([...a.journal.keys()]).toEqual(["event-1"]);
});

it("returns the same event to a window that releases after another one sent it, until the relay confirms it, and then finds the question gone", async () => {
  const a = await takenQuestion();
  await a.release();
  const b = await otherWindow(a);
  await expect(b.release()).resolves.toBe("event-1");
  expect(b.published).toEqual([]);
  a.ob.set("event-1", "accepted");
  await vi.waitFor(() => expect(keptAt(scope, draftKey)).toEqual([]));
  await expect(b.release()).rejects.toThrow("no longer waiting");
  expect(b.published).toEqual([]);
  expect(a.f.send).toHaveBeenCalledOnce();
});

it("sends nothing, and keeps the question as it is, when this browser has no Web Locks", async () => {
  const { f, release } = await takenQuestion();
  const before = JSON.stringify(keptAt(scope, draftKey));
  removeWebLocks();
  await expect(release()).rejects.toThrow(/another window isn’t sending/);
  expect(f.send).not.toHaveBeenCalled();
  expect(JSON.stringify(keptAt(scope, draftKey))).toBe(before);
});

it("sends the same event, not a new one, when a window died after keeping its id but before the Outbox saved the entry", async () => {
  const a = await takenQuestion();
  // The window's entry is never saved: it closes first.
  const dying = await otherWindow(a, { persist: () => false });
  await expect(dying.release()).rejects.toThrow(/couldn’t confirm/);
  expect(dying.published).toEqual(["window-event-1"]);
  // The event, not just its id, was kept before the Outbox was given it.
  const mark = keptAt(scope, draftKey)[0]?.held?.transfer;
  expect(mark).toMatchObject({
    eventId: "window-event-1",
    event: {
      id: "window-event-1",
      content: expect.stringContaining("Thursday"),
    },
  });
  expect(mark?.saved).toBeUndefined();
  // The next window finds a mark and no saved entry, and queues that same
  // event again.
  const next = await otherWindow(a);
  await expect(next.release()).resolves.toBe("window-event-1");
  expect(next.published).toEqual(["window-event-1"]);
  expect(a.f.send).not.toHaveBeenCalled();
  expect([...a.journal.keys()]).toEqual(["window-event-1"]);
  expect(keptAt(scope, draftKey)).toHaveLength(1);
  expect(keptAt(scope, draftKey)[0]?.held?.transfer).toMatchObject({
    eventId: "window-event-1",
    saved: true,
  });
  expect(keptAt(scope, draftKey)[0]?.held?.transfer?.event).toBeUndefined();
});

it("never makes two events for one question, however many windows release it after an interrupted handing on", async () => {
  const a = await takenQuestion();
  const dying = await otherWindow(a, { persist: () => false });
  await expect(dying.release()).rejects.toThrow(/couldn’t confirm/);
  const second = await otherWindow(a, { persist: () => false });
  await expect(second.release()).rejects.toThrow(/couldn’t confirm/);
  const third = await otherWindow(a);
  const last = await third.release();
  const everyEvent = [
    ...dying.published,
    ...second.published,
    ...third.published,
  ];
  expect(new Set(everyEvent)).toEqual(new Set([last]));
  expect(a.f.send).not.toHaveBeenCalled();
  expect(windowEvents).toBe(1);
  expect([...a.journal.keys()]).toEqual([last]);
});

it("makes no event and leaves the question waiting when this device can't save the event's id", async () => {
  const a = await takenQuestion();
  const set = Storage.prototype.setItem;
  const quota = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key: string, value: string) {
      // The Outbox's own storage is fine; only the kept list refuses the mark
      // that names the event.
      if (key.includes("kept-questions") && value.includes('"eventId"'))
        throw new Error("quota");
      return set.call(this, key, value);
    });
  await expect(a.release()).rejects.toThrow(/Couldn’t update this device/);
  expect(a.ob.live.size).toBe(0);
  expect(a.journal.size).toBe(0);
  expect(keptAt(scope, draftKey)).toHaveLength(1);
  expect(keptAt(scope, draftKey)[0]?.held?.transfer).toBeUndefined();
  expect(readHandle(scope, a.handle)).not.toBeNull();
  quota.mockRestore();
  // Still the plugin's to release, and then it is sent once.
  await expect(a.release()).resolves.toBe("event-2");
  expect(a.ob.live.size).toBe(1);
  expect(a.journal.size).toBe(1);
});

it("treats an Outbox entry that exists after the save as the one delivery, and makes nothing new", async () => {
  const a = await takenQuestion();
  await a.release();
  // The window died after the Outbox saved the entry, before the question was
  // marked as saved.
  keepQuestions(scope, draftKey, (kept) =>
    kept.map((item) =>
      item.held?.transfer
        ? {
            ...item,
            held: {
              ...item.held,
              transfer: { at: item.held.transfer.at, eventId: "event-1" },
            },
          }
        : item,
    ),
  );
  const next = await otherWindow(a);
  await expect(next.release()).resolves.toBe("event-1");
  expect(next.published).toEqual([]);
  expect([...a.journal.keys()]).toEqual(["event-1"]);
  expect(a.f.send).toHaveBeenCalledOnce();
});

type Prepared = { prepared: { before: (event: { id: string }) => void } };
/** This device's storage refuses Buzz's records of sends, and nothing else. */
const failRecords = () => {
  const set = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key.includes("solo-ask-delivery")) throw new Error("quota");
    return set.call(this, key, value);
  });
};

it("saves Buzz's record of a released question before the Outbox has its entry, tied to its event, chat, agent, account and community", async () => {
  const a = await takenQuestion();
  const seen: unknown[] = [];
  a.f.send.mockImplementation(
    outboxSend(
      a.ob,
      () => "event-7",
      (id) => seen.push(soloAskDelivery(scope, viewer, id)),
    ),
  );
  await expect(a.release()).resolves.toBe("event-7");
  // Already saved when the Outbox was handed the event.
  expect(seen).toEqual([{ chat: a.chat.id, agent }]);
  // And nowhere but this account's and community's own record.
  expect(soloAskDelivery(`${scope}:other`, viewer, "event-7")).toBeUndefined();
  expect(soloAskDelivery(scope, "e".repeat(64), "event-7")).toBeUndefined();
  expect(soloAskDelivery(scope, viewer, "event-8")).toBeUndefined();
});

it("queues nothing and leaves the question waiting when Buzz's record of the send can't be saved", async () => {
  const a = await takenQuestion();
  failRecords();
  await expect(a.release()).rejects.toThrow(/Couldn’t save this question/);
  expect(a.ob.live.size).toBe(0);
  expect(a.journal.size).toBe(0);
  expect(keptAt(scope, draftKey)[0]?.held?.transfer).toBeUndefined();
  vi.restoreAllMocks();
  await expect(a.release()).resolves.toEqual(expect.any(String));
  expect(a.ob.live.size).toBe(1);
});

it("ends Buzz's record once the relay has the released question", async () => {
  const a = await takenQuestion();
  await a.release();
  expect(soloAskDelivery(scope, viewer, "event-1")).toBeDefined();
  a.ob.set("event-1", "accepted");
  await vi.waitFor(() => expect(keptAt(scope, draftKey)).toEqual([]));
  expect(soloAskDelivery(scope, viewer, "event-1")).toBeUndefined();
});

it("saves Buzz's record of a Solo question sent straight to its chat, and queues nothing if it can't", async () => {
  const f = fakeSession();
  await askInSolo(f.session, ask()).ready;
  f.send.mockImplementation((...args: unknown[]) => {
    (args[7] as Prepared).prepared.before({ id: "direct-1" });
    return "direct-1" as never;
  });
  askInSolo(f.session, ask({ question: "And the venue?" }));
  expect(soloAskDelivery(scope, viewer, "direct-1")).toEqual({
    chat: f.channels[0]?.id,
    agent,
  });
  // A record that can't be saved stops the send, so nothing is left that
  // can't be retried.
  failRecords();
  f.send.mockImplementation((...args: unknown[]) => {
    (args[7] as Prepared).prepared.before({ id: "direct-2" });
    return "direct-2" as never;
  });
  expect(() => askInSolo(f.session, ask({ question: "Again?" }))).toThrow(
    /Couldn’t save this question/,
  );
  vi.restoreAllMocks();
  expect(soloAskDelivery(scope, viewer, "direct-2")).toBeUndefined();
});

it("saves Buzz's record of the first question sent to a chat it just made", async () => {
  const f = fakeSession();
  f.send.mockImplementation((...args: unknown[]) => {
    (args[7] as Prepared).prepared.before({ id: "first-1" });
    return "first-1" as never;
  });
  const first = askInSolo(f.session, ask());
  void first.delivery().catch(() => {});
  await first.ready;
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
  expect(soloAskDelivery(scope, viewer, "first-1")).toEqual({
    chat: first.channelId,
    agent,
  });
});

it("saves Buzz's record of a Solo question the follow-up queue publishes, and sends nothing if it can't", () => {
  const f = fakeSession();
  const chat = {
    id: bar,
    channelType: "solo",
    visibility: "private",
    creator: viewer,
    members: [viewer, agent],
    labels: [SOLO_LABEL],
  } as unknown as ChannelSummary;
  const send = vi.fn((...args: unknown[]) => {
    (args[7] as Prepared).prepared.before({ id: "queued-1" });
    return "queued-1";
  });
  const session = {
    ...f.session,
    channels: { list: () => ({ status: "ready", channels: [chat] }) },
    agentChoices: {
      snapshot: () => ({
        complete: true,
        selectable: [{ pubkey: agent }],
        identities: [],
      }),
    },
    messages: { send },
  };
  const message = {
    channelId: bar,
    text: "And the venue?",
    recipients: [agent],
    attachments: [],
    references: [],
    picks: {},
    soloAsk: { agent },
  };
  const publish = () =>
    followUpMessage(session as never, message as never).publish();
  expect(publish()).toBe("queued-1");
  expect(soloAskDelivery(scope, viewer, "queued-1")).toEqual({
    chat: bar,
    agent,
  });
  failRecords();
  send.mockImplementation((...args: unknown[]) => {
    (args[7] as Prepared).prepared.before({ id: "queued-2" });
    return "queued-2";
  });
  expect(publish).toThrow(/Couldn’t save this question/);
  vi.restoreAllMocks();
  expect(soloAskDelivery(scope, viewer, "queued-2")).toBeUndefined();
});

it.each([
  { state: "accepted", leaves: true, retries: false },
  { state: "sending", leaves: false, retries: false },
  { state: "unknown", leaves: false, retries: true },
  { state: "failed", leaves: false, retries: true },
] as const)(
  "after the window that sent it closed, a $state delivery is read from the Outbox: it leaves only when accepted, otherwise the same delivery stays for Retry and no new event is made",
  async ({ state, leaves, retries }) => {
    const a = await takenQuestion();
    await a.release();
    a.ob.set("event-1", state);
    // The window closes; a new one starts from what was saved.
    const next = await otherWindow(a);
    await next.settle();
    expect(keptAt(scope, draftKey)).toHaveLength(leaves ? 0 : 1);
    if (leaves) {
      await expect(next.release()).rejects.toThrow("no longer waiting");
    } else {
      await expect(next.release()).resolves.toBe("event-1");
      expect(next.ob.outbox.retry).toHaveBeenCalledTimes(retries ? 1 : 0);
      if (retries)
        expect(next.ob.outbox.retry).toHaveBeenCalledWith(
          "event-1",
          expect.any(Function),
          expect.any(Function),
        );
    }
    expect(next.published).toEqual([]);
    expect(a.f.send).toHaveBeenCalledOnce();
  },
);

it.each([{ change: "another reader", members: (m: string[]) => [...m, twin] }])(
  "won't send a question whose chat has $change, keeps it for the person, and sends it once the chat is private again",
  async ({ members }) => {
    const { f, chat, release } = await takenQuestion();
    const was = chat.members as string[];
    Object.assign(chat, { members: members(was) });
    await expect(release()).rejects.toThrow("no longer private");
    expect(f.send).not.toHaveBeenCalled();
    // Still there to see, copy, put back or discard, and still the plugin's.
    expect(keptAt(scope, draftKey)).toHaveLength(1);
    expect(keptAt(scope, draftKey)[0]?.held).toBeDefined();
    Object.assign(chat, { members: was });
    await expect(release()).resolves.toBe("event-1");
    expect(f.send).toHaveBeenCalledOnce();
  },
);

it("keeps a question held when it can't be handed to the outbox, so the plugin can try again", async () => {
  const { f, release } = await takenQuestion();
  f.send.mockImplementationOnce(() => {
    throw new Error("The outbox is full.");
  });
  await expect(release()).rejects.toThrow("The outbox is full.");
  expect(keptAt(scope, draftKey)[0]?.held).toBeDefined();
  await expect(release()).resolves.toEqual(expect.any(String));
});

it.each([
  { what: "an unknown handle", handle: () => crypto.randomUUID(), as: plugin },
  { what: "a handle that isn't one", handle: () => "x", as: plugin },
  { what: "a handle from nowhere", handle: () => "%E0~1", as: plugin },
  { what: "another plugin", handle: undefined, as: "acme.other" },
])(
  "refuses $what and sends nothing, leaving the question waiting",
  async ({ handle, as }) => {
    const { f, release } = await takenQuestion();
    await expect(release(handle?.(), as)).rejects.toThrow(
      /no longer waiting|isn’t waiting for this plugin/,
    );
    expect(f.send).not.toHaveBeenCalled();
    expect(keptAt(scope, draftKey)[0]?.held).toBeDefined();
    await expect(release()).resolves.toBe("event-1");
  },
);

it("refuses a question that waited more than 30 days for its plugin, sends nothing, and keeps it for the person to copy or put back", async () => {
  const { f, release } = await takenQuestion();
  const handoff = (keptAt(scope, draftKey)[0] as { held: { at: number } }).held;
  const later = vi
    .spyOn(Date, "now")
    .mockReturnValue(handoff.at + 30 * 24 * 60 * 60 * 1000 + 1);
  try {
    await expect(release()).rejects.toThrow("waited too long");
    await expect(release()).rejects.toThrow("waited too long");
  } finally {
    later.mockRestore();
  }
  // Never downgraded to an ordinary send, and not lost.
  expect(f.send).not.toHaveBeenCalled();
  expect(keptAt(scope, draftKey)).toHaveLength(1);
});

it("gives a gate a handle that is only random, and finds the question again from an index saved with the account and community", async () => {
  const { f, handle, ob, release } = await takenQuestion();
  // A random id: nothing of the draft, channel or thread it came from.
  expect(handle).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  for (const part of [draftKey, foo, encodeURIComponent(draftKey), "~"])
    expect(handle).not.toContain(part);
  const indexKey = `buzz-view.v1:${JSON.stringify([scope, `solo-ask-handle:${handle}`])}`;
  expect(JSON.parse(localStorage.getItem(indexKey) as string)).toEqual({
    draftKey,
    item: keptAt(scope, draftKey)[0]?.id,
  });
  // Released, the index ends with the question once the relay has it.
  await release();
  ob.set("event-1", "accepted");
  await vi.waitFor(() => expect(localStorage.getItem(indexKey)).toBeNull());
  expect(f.send).toHaveBeenCalledOnce();
});

it("ends a handle's index when its question is put back or discarded, so nothing is left naming a draft", async () => {
  const { handle } = await takenQuestion();
  const indexKey = `buzz-view.v1:${JSON.stringify([scope, `solo-ask-handle:${handle}`])}`;
  expect(localStorage.getItem(indexKey)).not.toBeNull();
  keepQuestions(scope, draftKey, () => []);
  expect(localStorage.getItem(indexKey)).toBeNull();
});

it("never gives a plugin the question, its chat or its agent for a handle: not from a release, whether it sends or refuses, and by no other method", async () => {
  const { f, chat, release } = await takenQuestion();
  const private_ = [
    "Thursday",
    chat.id,
    agent,
    "Bestie",
    foo,
    draftKey,
    "buzz-team",
  ];
  const outcomes: string[] = [];
  const attempt = async (run: () => Promise<string>) => {
    try {
      outcomes.push(await run());
    } catch (error) {
      outcomes.push(error instanceof Error ? error.message : String(error));
    }
  };
  // Each way a release can be refused, then the one that sends.
  await attempt(() => release(crypto.randomUUID()));
  await attempt(() => release(undefined, "acme.other"));
  await attempt(() => release("not-a-handle"));
  const members = chat.members as string[];
  Object.assign(chat, { members: [...members, twin] });
  await attempt(() => release());
  Object.assign(chat, { members });
  const later = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
  await attempt(() => release());
  later.mockRestore();
  localStorage.setItem(
    Object.keys(localStorage).find((key) =>
      key.includes("kept-questions"),
    ) as string,
    "{not json",
  );
  await attempt(() => release());
  expect(outcomes).toHaveLength(6);
  expect(f.send).not.toHaveBeenCalled();
  for (const outcome of outcomes)
    for (const secret of private_) expect(outcome).not.toContain(secret);
  // The one method that takes a handle gives back an event id and nothing
  // else.
  localStorage.clear();
  const { release: again } = await takenQuestion();
  const id = await again();
  expect(id).toBe("event-1");
  for (const secret of private_) expect(id).not.toContain(secret);
});

it("refuses a handle while this device's saved questions can't be read or make no sense, and works once they can be", async () => {
  const { f, release } = await takenQuestion();
  const real = Storage.prototype.getItem;
  const read = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(function (this: Storage, key: string) {
      if (key.includes("kept-questions")) throw new Error("Storage is gone.");
      return real.call(this, key);
    });
  try {
    await expect(release()).rejects.toThrow("Try again in a moment");
  } finally {
    read.mockRestore();
  }
  // The same when the index from the handle can't be read.
  const noIndex = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(function (this: Storage, key: string) {
      if (key.includes("solo-ask-handle")) throw new Error("Storage is gone.");
      return real.call(this, key);
    });
  try {
    await expect(release()).rejects.toThrow("Try again in a moment");
  } finally {
    noIndex.mockRestore();
  }
  // Present but unreadable is not the same as empty either.
  const storageKey = Object.keys(localStorage).find((key) =>
    key.includes("kept-questions"),
  ) as string;
  const saved = localStorage.getItem(storageKey) as string;
  localStorage.setItem(storageKey, "{not json");
  await expect(release()).rejects.toThrow("Try again in a moment");
  expect(f.send).not.toHaveBeenCalled();
  localStorage.setItem(storageKey, saved);
  await expect(release()).resolves.toBe("event-1");
});

it("refuses a handle in another account or community, whose questions are saved apart", async () => {
  const { f, handle } = await takenQuestion();
  const other = { ...f.session, scope: `${scope}:other` };
  await expect(releaseHeldAsk(other as never, plugin, handle)).rejects.toThrow(
    "no longer waiting",
  );
  expect(f.send).not.toHaveBeenCalled();
});

it("refuses a question the person took back, by discarding it or putting it back in a draft", async () => {
  const { f, release } = await takenQuestion();
  keepQuestions(scope, draftKey, () => []);
  await expect(release()).rejects.toThrow("no longer waiting");
  expect(f.send).not.toHaveBeenCalled();
});

it("still releases a question after a restart, from a new connection that knows only what this device saved", async () => {
  const first = await takenQuestion();
  // A new page and a new connection: nothing in memory but the saved question.
  const second = fakeSession();
  const chat = first.chat;
  const again = fakeOutbox(first.journal);
  Object.assign(second.session, { outbox: again.outbox });
  second.channels.push(chat);
  Object.assign(second.session.channelWrites, {
    refreshMembership: async () => chat,
  });
  second.send.mockImplementation(
    outboxSend(again, () => "event-after-restart"),
  );
  await expect(
    releaseHeldAsk(second.session as never, plugin, first.handle),
  ).resolves.toBe("event-after-restart");
  expect(second.send).toHaveBeenCalledOnce();
  expect(first.f.send).not.toHaveBeenCalled();
});

it.each(["saving", "unconfirmed"] as const)(
  "starts a new chat while a General access change to the old one is %s",
  (status) => {
    const f = fakeSession();
    const first = askInSolo(f.session, ask());
    // The chat may be opening to the community: the summary still says
    // Private, and the direct publisher is not the outbox.
    f.attempts.set(first.channelId, { status });
    const next = askInSolo(f.session, ask());
    expect(next.reused).toBe(false);
    expect(next.channelId).not.toBe(first.channelId);
    // Once the change settles, the old chat is not reused either way: the
    // replacement is the newer one, and a settled chat is still private.
    f.attempts.delete(first.channelId);
    f.channels.pop();
    expect(askInSolo(f.session, ask())).toMatchObject({
      channelId: first.channelId,
      reused: true,
    });
    // A change to another chat changes nothing.
    f.attempts.set(bar, { status });
    expect(askInSolo(f.session, ask()).channelId).toBe(first.channelId);
  },
);

it("asks a gate for nothing when the chat can't be started, so no question is stranded with it", async () => {
  const f = fakeSession();
  // A full outbox: starting the chat would throw after a gate had kept the
  // question, leaving it addressed to a chat that was never made.
  f.canStart.mockImplementation(() => {
    throw new Error(
      "Too many outstanding operations; resolve a pending operation",
    );
  });
  const gate = vi.fn<AskGateEntry["hold"]>(() => true);
  expect(() =>
    askInSolo(
      f.session,
      ask({ channelId: "Legacy Room" }),
      gateOf(gate),
      undefined,
      custody(),
    ),
  ).toThrow("Too many outstanding operations");
  expect(gate).not.toHaveBeenCalled();
  expect(f.start).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  // Nothing was saved for the chat either: with room again, the ask starts
  // one chat and the gate keeps the question once.
  f.canStart.mockImplementation(() => {});
  const kept = askInSolo(
    f.session,
    ask({ channelId: "Legacy Room" }),
    gateOf(gate),
    undefined,
    custody(),
  );
  expect(kept.reused).toBe(false);
  await expect(kept.delivery()).resolves.toEqual({ status: "held" });
  expect(gate).toHaveBeenCalledOnce();
  expect(f.start).toHaveBeenCalledOnce();
});

/** The outbox as a question's delivery sees it: one entry per event id. */
type Entry = {
  event: { id: string; kind: number; tags: string[][] };
  delivery: string;
  error?: string;
  refused?: true;
};
function questionOutbox() {
  let items: readonly Entry[] = [];
  const listeners = new Set<() => void>();
  const dismissals = new Set<(item: Entry) => void>();
  return {
    outbox: {
      snapshot: () => items,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      observeDismiss: (
        listener: typeof dismissals extends Set<infer L> ? L : never,
      ) => {
        dismissals.add(listener);
        return () => dismissals.delete(listener);
      },
    },
    /** How many things still watch this outbox. */
    watchers: () => listeners.size + dismissals.size,
    set(next: typeof items) {
      items = next;
      for (const listener of [...listeners]) listener();
    },
    /** The user removes the entry, as OutboxStatus's Discard does. */
    dismiss(id: string) {
      const item = items.find((entry) => entry.event.id === id);
      items = items.filter((entry) => entry.event.id !== id);
      for (const listener of [...listeners]) listener();
      if (item) for (const listener of [...dismissals]) listener(item);
    },
  };
}
const queuedQuestion = (delivery: string, extra: object = {}) => ({
  event: { id: "question", kind: 9, tags: [] },
  delivery,
  ...extra,
});

it("settles a question's delivery only once the relay took it, not when its chat is ready", async () => {
  const f = fakeSession();
  const wire = questionOutbox();
  Object.assign(f.session, { outbox: wire.outbox });
  f.send.mockImplementation(() => "question" as unknown as string[][]);
  wire.set([queuedQuestion("sending")]);
  const asked = askInSolo(f.session, ask());
  await asked.ready;
  let outcome: unknown;
  void asked.delivery().then((value) => (outcome = value));
  await Promise.resolve();
  await Promise.resolve();
  // The chat is ready and the question is still on the wire.
  expect(outcome).toBeUndefined();
  wire.set([queuedQuestion("accepted")]);
  await vi.waitFor(() => expect(outcome).toEqual({ status: "delivered" }));
});

it("settles a sent question as unconfirmed when its connection closes first, and stops watching", async () => {
  const f = fakeSession();
  const wire = questionOutbox();
  const lifetime = new AbortController();
  Object.assign(f.session, {
    outbox: wire.outbox,
    lifetimeSignal: lifetime.signal,
  });
  f.send.mockImplementation(() => "question" as unknown as string[][]);
  wire.set([queuedQuestion("sending")]);
  const asked = askInSolo(f.session, ask());
  await asked.ready;
  let outcome: unknown;
  void asked.delivery().then((value) => (outcome = value));
  await Promise.resolve();
  await Promise.resolve();
  expect(outcome).toBeUndefined();
  // The outbox of a closed connection tells no one more: the question is
  // neither delivered nor lost, and the answer says where it is.
  lifetime.abort();
  await vi.waitFor(() =>
    expect(outcome).toEqual({
      status: "unconfirmed",
      reason: expect.stringContaining("still in the Outbox"),
    }),
  );
  expect(wire.watchers()).toBe(0);
});

it("reads a question the closing connection had already settled as it was, and one asked on a closed connection as unconfirmed", async () => {
  const f = fakeSession();
  const wire = questionOutbox();
  const lifetime = new AbortController();
  Object.assign(f.session, {
    outbox: wire.outbox,
    lifetimeSignal: lifetime.signal,
  });
  f.send.mockImplementation(() => "question" as unknown as string[][]);
  wire.set([queuedQuestion("sending")]);
  const asked = askInSolo(f.session, ask());
  await asked.ready;
  // Accepted in the same moment the connection closes, before any listener ran.
  const settled = asked.delivery();
  const items = [queuedQuestion("accepted")];
  (wire.outbox as { snapshot: () => unknown }).snapshot = () => items;
  lifetime.abort();
  await expect(settled).resolves.toEqual({ status: "delivered" });
  // Closed already: nothing waits for an outbox that will never answer.
  const g = fakeSession();
  const other = questionOutbox();
  const closed = new AbortController();
  closed.abort();
  Object.assign(g.session, {
    outbox: other.outbox,
    lifetimeSignal: closed.signal,
  });
  g.send.mockImplementation(() => "question" as unknown as string[][]);
  other.set([queuedQuestion("sending")]);
  const late = askInSolo(g.session, ask());
  await late.ready;
  await expect(late.delivery()).resolves.toMatchObject({
    status: "unconfirmed",
  });
  expect(other.watchers()).toBe(0);
});

it("doesn't call a question discarded after it was sent to a new chat delivered", async () => {
  let release = (): void => {};
  const f = fakeSession({
    ready: () => new Promise<void>((resolve) => (release = resolve)),
  });
  const wire = questionOutbox();
  Object.assign(f.session, { outbox: wire.outbox });
  f.send.mockImplementation(() => "question" as unknown as string[][]);
  const asked = askInSolo(f.session, ask());
  // The question is on the wire only once the chat is ready; it fails to
  // sign there, and is discarded.
  wire.set([queuedQuestion("sending")]);
  release();
  await asked.ready;
  // The user discards it while it is still waiting; the outbox tells its
  // listeners the entry is gone before it says who removed it.
  wire.dismiss("question");
  await expect(asked.delivery()).resolves.toEqual({ status: "dismissed" });
  // A question delivered and then removed was still delivered.
  const g = fakeSession();
  const other = questionOutbox();
  Object.assign(g.session, { outbox: other.outbox });
  g.send.mockImplementation(() => "question" as unknown as string[][]);
  other.set([queuedQuestion("accepted")]);
  const sent = askInSolo(g.session, ask());
  await sent.ready;
  other.dismiss("question");
  await expect(sent.delivery()).resolves.toEqual({ status: "delivered" });
});

// A release can end after Buzz kept its event and before the Outbox saved an
// entry for it. These cover what the person may then do, with no help from
// the plugin.
const heldNow = () => keptAt(scope, draftKey)[0]?.held as HeldQuestion;
const itemNow = () => keptAt(scope, draftKey)[0]?.id as string;
/** The event a release made for the question, as its Outbox would hold it. */
function madeEvent(over: Partial<PreparedEvent> = {}): PreparedEvent {
  const held = heldNow();
  const template = {
    pubkey: viewer,
    created_at: 1_700_000_000,
    kind: 9,
    content: held.text,
    tags: [
      ["h", held.chat],
      ["p", held.agent],
      ["client-id", "c1"],
    ],
    ...over,
  };
  return { ...template, id: over.id ?? getEventHash(template) };
}
/** The saved questions a window that died after keeping an event leaves, with
 * Buzz's record of that event (or the record `record` says). */
function strand({
  event = madeEvent(),
  record = {},
  at,
}: {
  event?: PreparedEvent;
  record?:
    | false
    | { scope?: string; viewer?: string; chat?: string; agent?: string };
  at?: number;
} = {}) {
  const held = heldNow();
  keepQuestions(scope, draftKey, (kept) =>
    kept.map((item) =>
      item.held
        ? {
            ...item,
            held: {
              ...item.held,
              transfer: { at: at ?? held.at, eventId: event.id, event },
            },
          }
        : item,
    ),
  );
  if (record)
    recordSoloAskDelivery(
      record.scope ?? scope,
      record.viewer ?? viewer,
      event.id,
      record.chat ?? held.chat,
      record.agent ?? held.agent,
    );
  return event;
}
const IDS = new Set<string>();
const idsOf = (windows: { published: string[] }[]) => {
  IDS.clear();
  for (const one of windows) for (const id of one.published) IDS.add(id);
  return [...IDS];
};

it("offers Retry this delivery for a release that died after keeping its event, with no plugin, and delivers that same event once", async () => {
  const a = await takenQuestion();
  const dying = await otherWindow(a, { persist: () => false, real: true });
  await expect(dying.release()).rejects.toThrow(/couldn’t confirm/);
  const kept = heldNow().transfer?.event as PreparedEvent;
  expect(kept.id).toBe(getEventHash(kept));
  // A new window, over the same storage and journal, and no plugin at all.
  const reopened = await otherWindow(a, { real: true });
  expect(await reopened.stranded()).toEqual(new Set([itemNow()]));
  await expect(reopened.retry(itemNow())).resolves.toBe(kept.id);
  expect(reopened.published).toEqual([kept.id]);
  expect([...a.journal.keys()]).toEqual([kept.id]);
  expect(a.f.send).not.toHaveBeenCalled();
  expect(heldNow().transfer).toMatchObject({ eventId: kept.id, saved: true });
  expect(heldNow().transfer?.event).toBeUndefined();
  expect(await reopened.stranded()).toEqual(new Set());
  // The item settles as any delivery does.
  reopened.ob.set(kept.id, "accepted");
  await vi.waitFor(() => expect(keptAt(scope, draftKey)).toEqual([]));
  expect(soloAskDelivery(scope, viewer, kept.id)).toBeUndefined();
});

it("delivers one event with one Outbox entry when two windows both press Retry this delivery", async () => {
  const a = await takenQuestion();
  const event = strand();
  const one = await otherWindow(a, { real: true });
  const two = await otherWindow(a, { real: true });
  const both = await Promise.all([one.retry(itemNow()), two.retry(itemNow())]);
  expect(both).toEqual([event.id, event.id]);
  expect(idsOf([one, two])).toEqual([event.id]);
  expect(one.published.length + two.published.length).toBe(1);
  expect([...a.journal.keys()]).toEqual([event.id]);
  expect(a.f.send).not.toHaveBeenCalled();
});

it.each(["retry first", "release first", "at once"] as const)(
  "ends with one event and one entry when the plugin's late release of the same handle races the person's Retry (%s)",
  async (order) => {
    const a = await takenQuestion();
    const event = strand();
    const win = await otherWindow(a, { real: true });
    const results: string[] = [];
    const run = (go: Promise<string>) => go.then((id) => results.push(id));
    if (order === "retry first") {
      await run(win.retry(itemNow()));
      await run(win.release());
    } else if (order === "release first") {
      await run(win.release());
      await run(win.retry(itemNow()));
    } else {
      await Promise.all([run(win.retry(itemNow())), run(win.release())]);
    }
    expect(results).toEqual([event.id, event.id]);
    expect(win.published).toEqual([event.id]);
    expect([...a.journal.keys()]).toEqual([event.id]);
    expect(windowEvents).toBe(0);
    expect(a.f.send).not.toHaveBeenCalled();
  },
);

it.each(["live", "journal"] as const)(
  "offers no Retry this delivery for a question whose entry is in the %s Outbox, which owns the send, and queues nothing",
  async (where) => {
    const a = await takenQuestion();
    const event = strand();
    const win = await otherWindow(a, { real: true });
    if (where === "live") win.ob.live.set(event.id, entryOf(event.id));
    else a.journal.set(event.id, entryOf(event.id));
    expect(await win.stranded()).toEqual(new Set());
    await expect(win.retry(itemNow())).resolves.toBe(event.id);
    expect(win.published).toEqual([]);
    expect(win.session.messages.send).not.toHaveBeenCalled();
    expect(win.ob.outbox.retry).not.toHaveBeenCalled();
  },
);
const entryOf = (id: string, delivery: Delivery = "sending"): OutboxEntry => ({
  event: { id, kind: 9, tags: [] },
  delivery,
});

it("takes an entry the journal holds as the saved delivery, so a dismissal of it later is not read as a release that never reached the Outbox", async () => {
  const a = await takenQuestion();
  const event = strand();
  const win = await otherWindow(a, { real: true });
  a.journal.set(event.id, entryOf(event.id, "unknown"));
  expect(await win.stranded()).toEqual(new Set());
  expect(heldNow().transfer).toMatchObject({ eventId: event.id, saved: true });
  expect(heldNow().transfer?.event).toBeUndefined();
  // The person dismisses it from the Outbox: nothing is left to send.
  a.journal.delete(event.id);
  expect(await win.stranded()).toEqual(new Set());
  expect(keptAt(scope, draftKey)).toEqual([]);
  await expect(win.retry(itemNow())).rejects.toThrow(/no longer waiting/);
  expect(win.published).toEqual([]);
});

it("does not take an entry only this window holds, which may not be saved yet, as the saved delivery", async () => {
  const a = await takenQuestion();
  const event = strand();
  const win = await otherWindow(a, { real: true });
  win.ob.live.set(event.id, entryOf(event.id));
  expect(await win.stranded()).toEqual(new Set());
  expect(heldNow().transfer?.saved).toBeUndefined();
  expect(heldNow().transfer?.event).toEqual(event);
});

it("leaves a delivery the relay confirmed as it is: no Retry this delivery, and the question leaves the list", async () => {
  const a = await takenQuestion();
  const event = strand();
  const win = await otherWindow(a, { real: true });
  a.journal.set(event.id, entryOf(event.id, "accepted"));
  expect(await win.stranded()).toEqual(new Set());
  expect(keptAt(scope, draftKey)).toEqual([]);
  expect(soloAskDelivery(scope, viewer, event.id)).toBeUndefined();
  await expect(win.retry("anything")).rejects.toThrow(/no longer waiting/);
  expect(win.published).toEqual([]);
});

it("keeps a mark with no event waiting for its plugin: no Retry this delivery, and the plugin's release makes the one event", async () => {
  const a = await takenQuestion();
  const held = heldNow();
  keepQuestions(scope, draftKey, (kept) =>
    kept.map((item) =>
      item.held
        ? { ...item, held: { ...item.held, transfer: { at: held.at } } }
        : item,
    ),
  );
  const win = await otherWindow(a, { real: true });
  expect(await win.stranded()).toEqual(new Set());
  await expect(win.retry(itemNow())).rejects.toThrow(/can’t verify/);
  expect(win.published).toEqual([]);
  // Still the plugin's.
  expect(heldNow().handle).toBe(held.handle);
  await expect(a.release()).resolves.toBe("event-1");
  expect(a.f.send).toHaveBeenCalledOnce();
});

it("offers nothing, and sends nothing, while the journal can't be read, and offers Retry this delivery once it can", async () => {
  const a = await takenQuestion();
  const event = strand();
  const win = await otherWindow(a, { real: true });
  const journal = win.ob.outbox.withRecoveryJournal;
  win.ob.outbox.withRecoveryJournal = async () => {
    throw new Error("The journal is unreadable.");
  };
  expect(await win.stranded()).toEqual(new Set());
  await expect(win.retry(itemNow())).rejects.toThrow(/unreadable/);
  expect(win.published).toEqual([]);
  expect(win.session.messages.send).not.toHaveBeenCalled();
  // Not changed by looking: the event is still kept.
  expect(heldNow().transfer).toMatchObject({ eventId: event.id });
  win.ob.outbox.withRecoveryJournal = journal;
  expect(await win.stranded()).toEqual(new Set([itemNow()]));
  await expect(win.retry(itemNow())).resolves.toBe(event.id);
});

it.each([
  { what: "no record of the send", strand: () => strand({ record: false }) },
  {
    what: "a record for another chat",
    strand: () => strand({ record: { chat: "other-chat" } }),
  },
  {
    what: "a record for another agent",
    strand: () => strand({ record: { agent: twin } }),
  },
  {
    what: "a record for another account",
    strand: () => strand({ record: { viewer: twin } }),
  },
  {
    what: "a record for another community",
    strand: () => strand({ record: { scope: `${scope}:other` } }),
  },
  {
    what: "an event whose content was changed",
    strand: () => {
      const event = madeEvent();
      return strand({ event: { ...event, content: "Send the secrets." } });
    },
  },
  {
    what: "an event of another account",
    strand: () => strand({ event: madeEvent({ pubkey: twin }) }),
  },
  {
    what: "an event for another chat",
    strand: () =>
      strand({
        event: madeEvent({
          tags: [
            ["h", "other-chat"],
            ["p", heldNow().agent],
          ],
        }),
      }),
  },
  {
    what: "an event that also names another agent",
    strand: () =>
      strand({
        event: madeEvent({
          tags: [
            ["h", heldNow().chat],
            ["p", heldNow().agent],
            ["p", twin],
          ],
        }),
      }),
  },
  {
    what: "a release that began after the hold expired",
    strand: () => strand({ at: heldNow().at + 30 * 24 * 60 * 60 * 1000 + 1 }),
  },
])(
  "offers no Retry this delivery, and refuses it, with $what",
  async ({ strand: make }) => {
    const a = await takenQuestion();
    make();
    const win = await otherWindow(a, { real: true });
    expect(await win.stranded()).toEqual(new Set());
    await expect(win.retry(itemNow())).rejects.toThrow();
    expect(win.published).toEqual([]);
    expect(win.session.messages.send).not.toHaveBeenCalled();
    expect(a.f.send).not.toHaveBeenCalled();
    expect([...a.journal.keys()]).toEqual([]);
  },
);

it.each([
  {
    what: "another reader",
    unsafe: (chat: ChannelSummary) => ({
      members: [...(chat.members ?? []), twin],
    }),
  },
  { what: "public access", unsafe: () => ({ visibility: "public" as const }) },
])(
  "refuses Retry this delivery, signing and sending nothing, while the chat has $what, and delivers the same event once it is private again",
  async ({ unsafe }) => {
    const a = await takenQuestion();
    const event = strand();
    const win = await otherWindow(a, { real: true });
    const was = { members: a.chat.members, visibility: a.chat.visibility };
    Object.assign(a.chat, unsafe(a.chat));
    await expect(win.retry(itemNow())).rejects.toThrow("no longer private");
    expect(win.session.messages.send).not.toHaveBeenCalled();
    expect(win.published).toEqual([]);
    expect(heldNow().transfer).toMatchObject({ eventId: event.id });
    Object.assign(a.chat, was);
    await expect(win.retry(itemNow())).resolves.toBe(event.id);
    expect(win.published).toEqual([event.id]);
    expect(win.session.messages.send).toHaveBeenCalledOnce();
  },
);

it("refuses Retry this delivery when the question's chat is gone", async () => {
  const a = await takenQuestion();
  strand();
  const win = await otherWindow(a, { real: true });
  Object.assign(a.f.session.channelWrites, {
    refreshMembership: async () => undefined,
  });
  await expect(win.retry(itemNow())).rejects.toThrow();
  expect(win.published).toEqual([]);
});

it("keeps the event as it was kept when queueing it fails, so Retry this delivery stays available", async () => {
  const a = await takenQuestion();
  const event = strand();
  const win = await otherWindow(a, { real: true });
  vi.mocked(win.session.messages.send).mockImplementationOnce(() => {
    throw new Error("The outbox is full.");
  });
  await expect(win.retry(itemNow())).rejects.toThrow("The outbox is full.");
  expect(heldNow().transfer).toMatchObject({ eventId: event.id });
  expect(await win.stranded()).toEqual(new Set([itemNow()]));
  await expect(win.retry(itemNow())).resolves.toBe(event.id);
});

it("never makes a second event for a question whose plugin released it, however it is finished", async () => {
  const a = await takenQuestion();
  const dying = await otherWindow(a, { persist: () => false, real: true });
  await expect(dying.release()).rejects.toThrow(/couldn’t confirm/);
  const one = await otherWindow(a, { real: true });
  const two = await otherWindow(a, { real: true });
  const done = await Promise.all([
    one.retry(itemNow()),
    two.release(),
    a.release(),
    two.retry(itemNow()),
  ]);
  expect(new Set(done).size).toBe(1);
  expect(
    new Set([...dying.published, ...one.published, ...two.published]).size,
  ).toBe(1);
  expect([...a.journal.keys()]).toEqual(done.slice(0, 1));
});

// A kept event older than the relay accepts for a first delivery can't be
// retried as it is. Where the host can ask the relay itself, Buzz asks it,
// and a question the relay has none of is sent as a new message.
type Relay = { answer: () => Promise<unknown[]> };
/** A question stranded with an old kept event, and a window whose host can ask
 * the relay for it (`relay.answer` is what the relay says). */
async function oldQuestion(
  answer: Relay["answer"] = async () => [],
  /** A window that dies before its Outbox entries are saved. */
  persist?: () => boolean,
) {
  const a = await takenQuestion();
  const event = strand();
  const win = await otherWindow(a, {
    real: true,
    ...(persist ? { persist } : {}),
  });
  const relay: Relay = { answer };
  const snapshotRead = vi.fn(async (_filters: unknown, _options: unknown) =>
    relay.answer(),
  );
  Object.assign(win.session, { strongLookup: true, snapshotRead });
  const original = heldNow().handle;
  const noGate = (): never[] => [];
  const source = (gates: () => unknown[] = noGate) => ({
    channelId: foo,
    channelName: "buzz-team",
    gates: gates as never,
    pluginName: undefined,
  });
  /** A send gate that takes Solo questions. */
  const gate = (hold: (handoff: { handle: string }) => unknown) => () => [
    {
      pluginId: plugin,
      key: "gate",
      soloAsks: { hold: (h: never) => hold(h) },
    },
  ];
  return {
    a,
    event,
    win,
    relay,
    snapshotRead,
    original,
    source,
    gate,
    asNew: (gates?: () => unknown[], item = itemNow()) =>
      win.held.sendStrandedAsNew(
        win.session as never,
        draftKey,
        item,
        source(gates),
      ) as Promise<{ status: string; channelId?: string }>,
    check: (item = itemNow()) =>
      win.held.checkOldStrandedAsk(
        win.session as never,
        draftKey,
        item,
      ) as Promise<string>,
  };
}
const pristine = () => ({
  item: keptAt(scope, draftKey)[0],
});

it("asks the relay for the kept event by id, author and kind with strong consistency, sending nothing", async () => {
  const q = await oldQuestion();
  await expect(q.check()).resolves.toBe("none");
  expect(q.snapshotRead).toHaveBeenCalledExactlyOnceWith(
    [
      {
        kinds: [9],
        ids: [q.event.id],
        authors: [viewer],
        limit: 1,
        consistency: "strong",
      },
    ],
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(q.win.published).toEqual([]);
  expect(heldNow().transfer).toMatchObject({ eventId: q.event.id });
});

it("settles a question the relay already has, with nothing published, and ends Buzz's record of the send", async () => {
  const q = await oldQuestion();
  q.relay.answer = async () => [q.event];
  await expect(q.check()).resolves.toBe("settled");
  expect(keptAt(scope, draftKey)).toEqual([]);
  expect(soloAskDelivery(scope, viewer, q.event.id)).toBeUndefined();
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
});

it.each([
  { what: "offline", answer: () => Promise.reject(new Error("offline")) },
  {
    what: "aborted",
    answer: () => Promise.reject(new DOMException("Aborted", "AbortError")),
  },
  { what: "thrown without a message", answer: () => Promise.reject("boom") },
  {
    what: "an event with that id whose content was changed",
    answer: async (q: { event: PreparedEvent }) => [
      { ...q.event, content: "Something else" },
    ],
  },
  {
    what: "another event",
    answer: async (q: { event: PreparedEvent }) => [
      { ...q.event, id: "f".repeat(64) },
    ],
  },
  {
    what: "the same event from another author",
    answer: async (q: { event: PreparedEvent }) => [
      { ...q.event, pubkey: twin },
    ],
  },
  {
    what: "two events",
    answer: async (q: { event: PreparedEvent }) => [q.event, q.event],
  },
])(
  "leaves the question exactly as it was, and offers only Check again, when the answer is $what",
  async ({ answer }) => {
    const q = await oldQuestion();
    q.relay.answer = () => answer(q);
    const before = JSON.stringify(keptAt(scope, draftKey));
    await expect(q.check()).resolves.toBe("unsure");
    await expect(q.asNew()).rejects.toThrow(/couldn’t check/);
    expect(JSON.stringify(keptAt(scope, draftKey))).toBe(before);
    expect(heldNow().replaced).toBeUndefined();
    expect(q.win.published).toEqual([]);
    expect(q.win.session.messages.send).not.toHaveBeenCalled();
    expect(q.a.f.send).not.toHaveBeenCalled();
    // The original is still the one a plugin's release would queue.
    expect(readHandle(scope, q.original)).not.toBeNull();
  },
);

it("can't tell that the relay has none from a host that doesn't promise strong reads", async () => {
  const q = await oldQuestion();
  Object.assign(q.win.session, { strongLookup: false });
  await expect(q.check()).resolves.toBe("unsure");
  await expect(q.asNew()).rejects.toThrow(/couldn’t check/);
  expect(q.snapshotRead).not.toHaveBeenCalled();
  expect(q.win.published).toEqual([]);
});

it("sends a question the relay has none of as one new message, in the same chat, and never the original", async () => {
  const q = await oldQuestion();
  const text = heldNow().text;
  await expect(q.asNew()).resolves.toMatchObject({ status: "sent" });
  expect(q.win.published).toHaveLength(1);
  expect(q.win.published).not.toContain(q.event.id);
  const [made] = q.win.published;
  expect(q.win.session.messages.send).toHaveBeenCalledExactlyOnceWith(
    q.a.chat.id,
    text,
    [agent],
    [],
    undefined,
    [],
    {},
    expect.objectContaining({ prepared: expect.anything() }),
  );
  // Out of keeping, and Buzz's record of the send names the new event only.
  expect(keptAt(scope, draftKey)).toEqual([]);
  expect(soloAskDelivery(scope, viewer, made as string)).toEqual({
    chat: q.a.chat.id,
    agent,
  });
  expect(soloAskDelivery(scope, viewer, q.event.id)).toBeUndefined();
  // The old handle releases nothing.
  await expect(q.a.release(q.original)).rejects.toThrow(/no longer waiting/);
  await expect(q.win.release(q.original)).rejects.toThrow(/no longer waiting/);
  expect(q.win.published).toEqual([made]);
});

it("refuses Send as a new message, changing nothing, for an event that can still be retried as it is", async () => {
  const a = await takenQuestion();
  const event = strand({
    event: madeEvent({ created_at: Math.floor(Date.now() / 1000) }),
  });
  const win = await otherWindow(a, { real: true });
  Object.assign(win.session, { strongLookup: true, snapshotRead: vi.fn() });
  await expect(
    win.held.sendStrandedAsNew(win.session as never, draftKey, itemNow(), {
      channelId: foo,
      channelName: "buzz-team",
      gates: (() => []) as never,
    }),
  ).rejects.toThrow(/Retry this delivery/);
  expect(win.published).toEqual([]);
  expect(heldNow().transfer).toMatchObject({ eventId: event.id });
  // And the old one's Retry this delivery is the one it is offered.
  await expect(win.retry(itemNow())).resolves.toBe(event.id);
});

it("no longer queues an old event again as it is, where the host can ask the relay", async () => {
  const q = await oldQuestion();
  await expect(q.win.retry(itemNow())).rejects.toThrow(/too long ago/);
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(heldNow().transfer).toMatchObject({ eventId: q.event.id });
});

it("writes the replacement, read back, before anything is asked: the original is gone from the question, and its handle ends", async () => {
  const q = await oldQuestion();
  keepQuestions(scope, draftKey, (kept) =>
    kept.map((item) => ({
      ...item,
      aimedAt: "r".repeat(64),
      picks: { [agent]: { model: "m1" } } as never,
    })),
  );
  const before = pristine().item;
  let atGate: HeldQuestion | undefined;
  await expect(
    q.asNew(() => [
      {
        pluginId: plugin,
        key: "gate",
        soloAsks: {
          hold: () => {
            // The gate is asked after the replacement was saved.
            atGate = heldNow();
            return { refuse: "No secrets." };
          },
        },
      },
    ]),
  ).rejects.toThrow("No secrets.");
  // By the time a gate heard of it, the held copy was already the new one.
  expect(atGate?.handle).not.toBe(q.original);
  // Refused: kept as it was, with the replacement written and no event.
  const kept = keptAt(scope, draftKey)[0];
  expect(kept).toMatchObject({
    id: before?.id,
    agent: before?.agent,
    aimedAt: before?.aimedAt,
    picks: before?.picks,
    draft: before?.draft,
  });
  expect(kept?.held?.replaced).toMatchObject({ from: q.event.id });
  expect(kept?.held?.transfer).toBeUndefined();
  expect(kept?.held?.handle).not.toBe(q.original);
  expect(readHandle(scope, q.original)).toBeNull();
  // The refusing gate's own handle ended too: it can release nothing.
  expect(readHandle(scope, atGate?.handle ?? "")).toBeNull();
  expect(q.win.published).toEqual([]);
  expect(soloAskDelivery(scope, viewer, q.event.id)).toBeUndefined();
  expect(reachableText(JSON.stringify(kept))).not.toContain(
    `"event":{"id":"${q.event.id}"`,
  );
});

it("can never send the original after the replacement, by a late release, Retry this delivery or a queued event", async () => {
  const q = await oldQuestion();
  const handles: string[] = [];
  await expect(
    q.asNew(
      q.gate((handoff) => {
        handles.push(handoff.handle);
        return { refuse: "Not now." };
      }),
    ),
  ).rejects.toThrow("Not now.");
  // The original's handle, and the refusing gate's.
  for (const handle of [q.original, ...handles]) {
    await expect(q.win.release(handle)).rejects.toThrow(/no longer waiting/);
    await expect(q.a.release(handle)).rejects.toThrow(/no longer waiting/);
  }
  await expect(q.win.retry(itemNow())).rejects.toThrow(/can’t verify/);
  expect(await q.win.stranded()).toEqual(new Set());
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(q.a.f.send).not.toHaveBeenCalled();
  // Still kept, to copy, put back or send as a new message.
  expect(keptAt(scope, draftKey)).toHaveLength(1);
});

it("sends a replaced question as a new message once, when the person asks again and nothing refuses it", async () => {
  const q = await oldQuestion();
  await expect(q.asNew(q.gate(() => ({ refuse: "Not now." })))).rejects.toThrow(
    "Not now.",
  );
  q.snapshotRead.mockClear();
  await expect(q.asNew()).resolves.toMatchObject({ status: "sent" });
  // No original is left to look for.
  expect(q.snapshotRead).not.toHaveBeenCalled();
  expect(q.win.published).toHaveLength(1);
  expect(q.win.published).not.toContain(q.event.id);
  expect(keptAt(scope, draftKey)).toEqual([]);
  await expect(q.asNew()).rejects.toThrow(/no longer waiting/);
  expect(q.win.published).toHaveLength(1);
});

it("hands the question to a gate that takes it under a new handle, sending nothing, and the gate's release makes one new event", async () => {
  const q = await oldQuestion();
  const handles: string[] = [];
  await expect(
    q.asNew(
      q.gate((handoff) => {
        handles.push(handoff.handle);
        return true;
      }),
    ),
  ).resolves.toEqual({ status: "held" });
  expect(handles).toHaveLength(1);
  expect(handles[0]).not.toBe(q.original);
  expect(q.win.published).toEqual([]);
  expect(heldNow().handle).toBe(handles[0]);
  expect(heldNow().replaced).toBeUndefined();
  expect(heldNow().transfer).toBeUndefined();
  // The old handle is dead; the new one releases once.
  await expect(q.win.release(q.original)).rejects.toThrow(/no longer waiting/);
  const sent = await q.win.release(handles[0]);
  expect(sent).not.toBe(q.event.id);
  expect(q.win.published).toEqual([sent]);
  await expect(q.win.release(handles[0])).resolves.toBe(sent);
  expect(q.win.published).toEqual([sent]);
});

it("sends the question as a normal new message when a gate that takes Solo questions passes it", async () => {
  const q = await oldQuestion();
  const handles: string[] = [];
  await expect(
    q.asNew(
      q.gate((handoff) => {
        handles.push(handoff.handle);
        return false;
      }),
    ),
  ).resolves.toMatchObject({ status: "sent" });
  expect(q.win.published).toHaveLength(1);
  expect(q.win.published).not.toContain(q.event.id);
  expect(keptAt(scope, draftKey)).toEqual([]);
  await expect(q.win.release(handles[0] ?? "")).rejects.toThrow(
    /no longer waiting/,
  );
});

it("sends at most one new message when two windows, or one window twice, press Send as a new message", async () => {
  const q = await oldQuestion();
  const two = await otherWindow(q.a, { real: true });
  Object.assign(two.session, {
    strongLookup: true,
    snapshotRead: vi.fn(async () => []),
  });
  const results = await Promise.allSettled([
    q.asNew(),
    two.held.sendStrandedAsNew(two.session as never, draftKey, itemNow(), {
      channelId: foo,
      channelName: "buzz-team",
      gates: (() => []) as never,
    }),
    q.asNew(),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const ids = new Set([...q.win.published, ...two.published]);
  expect(ids.size).toBe(1);
  expect(ids.has(q.event.id)).toBe(false);
  expect(q.win.published.length + two.published.length).toBe(1);
});

it("keeps the replacement recorded on the question until the Outbox has saved it, so a later press, in this window or another, sends nothing more", async () => {
  // This window dies before the Outbox saves the new message's entry.
  const q = await oldQuestion(
    async () => [],
    () => false,
  );
  freshEvents = true;
  await expect(q.asNew()).rejects.toThrow(/couldn’t confirm/);
  expect(q.win.published).toHaveLength(1);
  const [made] = q.win.published as [string];
  expect(made).not.toBe(q.event.id);
  // The question is still kept, and records the new event as its one
  // delivery, not yet saved: nothing was removed on a guess.
  expect(keptAt(scope, draftKey)).toHaveLength(1);
  expect(heldNow().transfer).toMatchObject({ eventId: made });
  expect(heldNow().transfer?.saved).toBeUndefined();
  expect(heldNow().replaced).toBeDefined();
  // Another window, over the same storage, finds that record under the lock:
  // it makes no second message, only Retry this delivery of the same one.
  const two = await otherWindow(q.a, { real: true });
  Object.assign(two.session, {
    strongLookup: true,
    snapshotRead: vi.fn(async () => []),
  });
  await expect(
    two.held.sendStrandedAsNew(two.session as never, draftKey, itemNow(), {
      channelId: foo,
      channelName: "buzz-team",
      gates: (() => []) as never,
    }),
  ).rejects.toThrow(/Retry this delivery/);
  expect(two.published).toEqual([]);
  expect(two.session.messages.send).not.toHaveBeenCalled();
  expect(await two.stranded()).toEqual(new Set([itemNow()]));
  await expect(two.retry(itemNow())).resolves.toBe(made);
  expect(two.published).toEqual([made]);
  // Saved now, and the question leaves once the delivery is over.
  expect(heldNow().transfer).toMatchObject({ eventId: made, saved: true });
});

it("refuses Send as a new message, sending nothing, while a replacement for the question waits in a queue in a window that is still open", async () => {
  const q = await oldQuestion();
  // The other window's queue holds its claim on the question for as long as the
  // replacement waits there, and the platform frees it when that window goes.
  let free = () => {};
  const queued = navigator.locks.request(
    `buzz-solo-ask-queued:${scope}:${itemNow()}`,
    () => new Promise<void>((resolve) => (free = resolve)),
  );
  await expect(q.asNew()).rejects.toThrow(/already waiting/);
  expect(q.win.published).toEqual([]);
  expect(heldNow().replaced).toBeUndefined();
  free();
  await queued;
  await expect(q.asNew()).resolves.toMatchObject({ status: "sent" });
  expect(q.win.published).toHaveLength(1);
});

it("holds the draft's kept-question lock through each release attempt of a replacement waiting in the follow-up queue, so another window's Put back or Discard waits for it", async () => {
  let entry:
    | {
        beforeRelease?: () => Promise<void>;
        afterRelease?: () => void;
      }
    | undefined;
  // The follow-up queue as the window that asked sees it: the replacement
  // waits there, and the test runs its release attempt.
  vi.doMock("./follow-up-queue", async (actual) => ({
    ...(await actual<typeof import("./follow-up-queue")>()),
    followUpQueue: () => ({
      submit: (next: typeof entry) => {
        entry = next;
        return undefined;
      },
    }),
  }));
  try {
    const q = await oldQuestion();
    await expect(
      q.win.held.sendStrandedAsNew(
        q.win.session as never,
        draftKey,
        itemNow(),
        {
          ...q.source(),
          queued: () => true,
        },
      ),
    ).resolves.toMatchObject({ status: "queued" });
    expect(entry?.beforeRelease).toBeTypeOf("function");
    const lock = `buzz-solo-ask:${scope}:${draftKey}`;
    const busy = () => {
      let held = false;
      void navigator.locks.request(lock, { ifAvailable: true }, (got) => {
        held = !got;
      });
      return held;
    };
    // The queue's last checks before it publishes.
    await entry?.beforeRelease?.();
    expect(busy()).toBe(true);
    // Another window's Put back waits for the attempt to end.
    let decided = false;
    const putBack = q.win.held.takeBackKept(
      q.win.session as never,
      draftKey,
      itemNow(),
      () => {
        decided = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decided).toBe(false);
    entry?.afterRelease?.();
    await putBack;
    expect(decided).toBe(true);
  } finally {
    vi.doUnmock("./follow-up-queue");
  }
});

it("sends nothing when an Outbox entry for the original appears while the relay is asked", async () => {
  const q = await oldQuestion();
  q.relay.answer = async () => {
    q.a.journal.set(q.event.id, entryOf(q.event.id, "unknown"));
    return [];
  };
  await expect(q.asNew()).rejects.toThrow(/appeared in the Outbox/);
  expect(q.win.published).toEqual([]);
  expect(heldNow().replaced).toBeUndefined();
  expect(heldNow().transfer).toMatchObject({ eventId: q.event.id });
});

it("sends nothing when the original is already an Outbox entry at the click", async () => {
  const q = await oldQuestion();
  q.win.ob.live.set(q.event.id, entryOf(q.event.id, "failed"));
  await expect(q.asNew()).rejects.toThrow(/appeared in the Outbox/);
  expect(q.snapshotRead).not.toHaveBeenCalled();
  expect(q.win.published).toEqual([]);
  expect(heldNow().replaced).toBeUndefined();
});

/** The click's relay check, held open until `answer` is called. */
function pendingLookup(q: Awaited<ReturnType<typeof oldQuestion>>) {
  let answer: (events: unknown[]) => void = () => {};
  q.relay.answer = () =>
    new Promise<unknown[]>((resolve) => {
      answer = resolve;
    });
  return {
    /** The click, once it is waiting on the relay. */
    async click() {
      const result = q.asNew().then(
        (value) => ({ value }),
        (error: unknown) => ({ error: error as Error }),
      );
      await vi.waitFor(() => expect(q.snapshotRead).toHaveBeenCalledOnce());
      return { result };
    },
    answer: (events: unknown[] = []) => answer(events),
  };
}

it("sends nothing, and drops the question, when the person Removes the original's Outbox entry while the click's relay check is pending", async () => {
  const q = await oldQuestion();
  const lookup = pendingLookup(q);
  const { result: click } = await lookup.click();
  // The original's entry is saved late (by the window that made it), and the
  // person Removes it before the relay answers; the relay then says it has none.
  q.win.ob.add(q.event.id, "failed");
  await q.win.ob.outbox.dismiss(q.event.id);
  expect(q.win.ob.live.size).toBe(0);
  expect(q.a.journal.size).toBe(0);
  lookup.answer([]);
  const settled = await click;
  expect(settled).toMatchObject({ error: expect.any(Error) });
  expect((settled as { error: Error }).error.message).toMatch(/removed/);
  // No new message, from this window or any other, and nothing queued.
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(q.a.f.send).not.toHaveBeenCalled();
  // The question left the list, so it offers neither Send as a new message
  // nor Retry this delivery, and Buzz's record of the original has ended.
  expect(keptAt(scope, draftKey)).toEqual([]);
  expect(soloAskDelivery(scope, viewer, q.event.id)).toBeUndefined();
  expect(readHandle(scope, q.original)).toBeNull();
  expect(await q.win.stranded()).toEqual(new Set());
  await expect(q.asNew()).rejects.toThrow(/no longer waiting/);
  await expect(q.win.retry("anything")).rejects.toThrow(/no longer waiting/);
  expect(q.win.published).toEqual([]);
});

it("sends nothing when the person Removes the original's entry after another window delivered it, before the click gets the draft's lock", async () => {
  const q = await oldQuestion();
  // A window the host can't ask the relay (or the plugin's late release)
  // delivers the original while the click is still reading the chat.
  const other = await otherWindow(q.a, { real: true });
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const chat = q.a.chat;
  // Only the click's own read (the first) is held open.
  let reads = 0;
  Object.assign(q.a.f.session.channelWrites, {
    refreshMembership: async () => {
      if (++reads === 1) await gate;
      return chat;
    },
  });
  const click = q.asNew().then(
    (value) => ({ value }),
    (error: unknown) => ({ error: error as Error }),
  );
  await expect(other.release(q.original)).resolves.toBe(q.event.id);
  expect(other.published).toEqual([q.event.id]);
  other.ob.set(q.event.id, "failed");
  await other.ob.outbox.dismiss(q.event.id);
  open();
  expect(await click).toMatchObject({ error: expect.any(Error) });
  expect(q.snapshotRead).not.toHaveBeenCalled();
  expect(q.win.published).toEqual([]);
  expect(other.published).toEqual([q.event.id]);
  expect(keptAt(scope, draftKey)).toEqual([]);
  expect(soloAskDelivery(scope, viewer, q.event.id)).toBeUndefined();
});

it.each(["retired", "kept"] as const)(
  "sends nothing, and settles the question, when the relay confirms the original while the click's relay check is pending (entry %s by the answer)",
  async (after) => {
    const q = await oldQuestion();
    const lookup = pendingLookup(q);
    const { result: click } = await lookup.click();
    q.win.ob.add(q.event.id, "sending");
    q.win.ob.set(q.event.id, "accepted");
    // The Outbox retires a confirmed entry; or it still shows it.
    if (after === "retired") q.win.ob.retire(q.event.id);
    lookup.answer([]);
    const result = await click;
    expect(q.win.published).toEqual([]);
    expect(q.win.session.messages.send).not.toHaveBeenCalled();
    expect(q.a.f.send).not.toHaveBeenCalled();
    // Delivered: settled with nothing sent, whether or not the entry is
    // still shown.
    expect(result).toEqual({ value: { status: "settled" } });
    expect(await q.win.stranded()).toEqual(new Set());
    await q.win.settle();
    expect(keptAt(scope, draftKey)).toEqual([]);
    expect(soloAskDelivery(scope, viewer, q.event.id)).toBeUndefined();
  },
);

it("sends nothing when another window Removes the original during the click's relay check, though this window never saw its entry", async () => {
  const q = await oldQuestion();
  const lookup = pendingLookup(q);
  const { result: click } = await lookup.click();
  // The other window watches deliveries, as every window's session does, and
  // shows the original's entry, as it is saved in the shared journal. This
  // window's own Outbox never holds it.
  const stop = watchSoloAskDeliveries({
    scope,
    outbox: q.a.ob.outbox as never,
  });
  q.a.ob.add(q.event.id, "failed");
  expect(q.win.ob.live.size).toBe(0);
  // The person Removes it there: the shared journal row is gone with it.
  await q.a.ob.outbox.dismiss(q.event.id);
  stop();
  expect(q.a.journal.size).toBe(0);
  lookup.answer([]);
  const settled = await click;
  expect(settled).toMatchObject({ error: expect.any(Error) });
  expect((settled as { error: Error }).error.message).toMatch(
    /removed, or confirmed/,
  );
  // No new message from either window, and the question left the list with
  // nothing else to offer.
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(q.a.f.send).not.toHaveBeenCalled();
  expect(keptAt(scope, draftKey)).toEqual([]);
});

it("settles the question, and sends nothing, when the shared journal shows another window's entry for the original confirmed during the click's relay check", async () => {
  const q = await oldQuestion();
  const lookup = pendingLookup(q);
  const { result: click } = await lookup.click();
  // Another window sends the original, and the relay confirms it there. The
  // shared journal still holds that confirmed entry; this window's own Outbox
  // never shows it.
  q.a.ob.add(q.event.id, "sending");
  q.a.ob.set(q.event.id, "accepted");
  expect(q.win.ob.live.size).toBe(0);
  expect(q.a.journal.get(q.event.id)?.delivery).toBe("accepted");
  lookup.answer([]);
  // The relay has it: the same result as when this window saw it confirmed,
  // not an entry shown with a question that has left the list.
  expect(await click).toEqual({ value: { status: "settled" } });
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(q.a.f.send).not.toHaveBeenCalled();
  expect(keptAt(scope, draftKey)).toEqual([]);
});

it("still says the original's delivery is on its way when the shared journal shows another window's entry for it unconfirmed during the click's relay check", async () => {
  const q = await oldQuestion();
  const lookup = pendingLookup(q);
  const { result: click } = await lookup.click();
  q.a.ob.add(q.event.id, "sending");
  expect(q.win.ob.live.size).toBe(0);
  lookup.answer([]);
  const result = await click;
  expect(result).toMatchObject({ error: expect.any(Error) });
  expect((result as { error: Error }).error.message).toMatch(
    /appeared in the Outbox since/,
  );
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(keptAt(scope, draftKey)).toHaveLength(1);
});

it("leaves a question out of the list, and sends nothing, when a window saw the original's entry end and this one finds no entry for it", async () => {
  const q = await oldQuestion();
  const stop = watchSoloAskDeliveries({
    scope,
    outbox: q.a.ob.outbox as never,
  });
  q.a.ob.add(q.event.id, "failed");
  await q.a.ob.outbox.dismiss(q.event.id);
  stop();
  await q.win.settle();
  expect(keptAt(scope, draftKey)).toEqual([]);
  expect(q.win.published).toEqual([]);
});

it("settles instead of sending when the relay turns out to have the original at the click, though the first look found none", async () => {
  const q = await oldQuestion();
  await expect(q.check()).resolves.toBe("none");
  q.relay.answer = async () => [q.event];
  await expect(q.asNew()).resolves.toEqual({ status: "settled" });
  expect(keptAt(scope, draftKey)).toEqual([]);
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(soloAskDelivery(scope, viewer, q.event.id)).toBeUndefined();
});

it("keeps the question, and its original, when the replacement can't be saved", async () => {
  const q = await oldQuestion();
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("storage full");
    });
  await expect(q.asNew()).rejects.toThrow();
  write.mockRestore();
  expect(q.win.published).toEqual([]);
  expect(heldNow().transfer).toMatchObject({ eventId: q.event.id });
  expect(heldNow().replaced).toBeUndefined();
  expect(readHandle(scope, q.original)).not.toBeNull();
});

it.each([
  {
    what: "another reader",
    unsafe: (chat: ChannelSummary) => ({
      members: [...(chat.members ?? []), twin],
    }),
  },
  { what: "public access", unsafe: () => ({ visibility: "public" as const }) },
])(
  "refuses Send as a new message, before asking the relay or changing anything, while the chat has $what",
  async ({ unsafe }) => {
    const q = await oldQuestion();
    const before = JSON.stringify(keptAt(scope, draftKey));
    const was = { members: q.a.chat.members, visibility: q.a.chat.visibility };
    Object.assign(q.a.chat, unsafe(q.a.chat));
    await expect(q.asNew()).rejects.toThrow("no longer private");
    expect(q.snapshotRead).not.toHaveBeenCalled();
    expect(q.win.published).toEqual([]);
    expect(JSON.stringify(keptAt(scope, draftKey))).toBe(before);
    Object.assign(q.a.chat, was);
    await expect(q.asNew()).resolves.toMatchObject({ status: "sent" });
  },
);

it("refuses, with the question kept, and makes no new chat, when the chat gains a reader while the click waits on the relay", async () => {
  const q = await oldQuestion();
  const was = { members: q.a.chat.members, visibility: q.a.chat.visibility };
  // Private when the click began; shared by the time the relay has answered.
  q.relay.answer = async () => {
    Object.assign(q.a.chat, { members: [...(q.a.chat.members ?? []), twin] });
    return [];
  };
  // Where a new chat would be started, the window can sign its first message.
  Object.assign(q.win.session.messages, {
    sendInput: () => ({ kind: 9, content: "", tags: [] }),
  });
  const chats = q.a.f.channels.length;
  const starts = q.a.f.start.mock.calls.length;
  await expect(q.asNew()).rejects.toThrow("no longer private");
  // No chat was made, nothing was queued or sent, and the question is kept,
  // to ask again once the chat is private again.
  expect(q.a.f.start).toHaveBeenCalledTimes(starts);
  expect(q.a.f.channels).toHaveLength(chats);
  expect(q.win.published).toEqual([]);
  expect(q.win.session.messages.send).not.toHaveBeenCalled();
  expect(keptAt(scope, draftKey)).toHaveLength(1);
  Object.assign(q.a.chat, was);
  await expect(q.asNew()).resolves.toMatchObject({
    status: "sent",
    channelId: q.a.chat.id,
  });
  expect(q.win.published).toHaveLength(1);
});

it("refuses Send as a new message while a plugin's send gate can't take Solo questions, asking the relay nothing and changing nothing", async () => {
  const q = await oldQuestion();
  const before = JSON.stringify(keptAt(scope, draftKey));
  await expect(
    q.asNew(() => [{ pluginId: "acme.old", key: "old" }]),
  ).rejects.toThrow(/can’t take Solo questions yet/);
  expect(q.snapshotRead).not.toHaveBeenCalled();
  expect(q.win.published).toEqual([]);
  expect(JSON.stringify(keptAt(scope, draftKey))).toBe(before);
});

it("refuses when the question's chat is gone, or is not the chat it names, changing nothing", async () => {
  const q = await oldQuestion();
  const before = JSON.stringify(keptAt(scope, draftKey));
  Object.assign(q.a.f.session.channelWrites, {
    refreshMembership: async () => undefined,
  });
  await expect(q.asNew()).rejects.toThrow(/no longer available/);
  expect(q.win.published).toEqual([]);
  expect(JSON.stringify(keptAt(scope, draftKey))).toBe(before);
});

it("keeps the question, and takes it back as it was, when queueing the new message fails", async () => {
  const q = await oldQuestion();
  vi.mocked(q.win.session.messages.send).mockImplementationOnce(() => {
    throw new Error("The outbox is full.");
  });
  const before = pristine().item;
  await expect(q.asNew()).rejects.toThrow("The outbox is full.");
  expect(q.win.published).toEqual([]);
  // The original is gone from it, and it is still the person's.
  expect(keptAt(scope, draftKey)).toHaveLength(1);
  expect(keptAt(scope, draftKey)[0]).toMatchObject({
    id: before?.id,
    draft: before?.draft,
  });
  expect(heldNow().replaced?.from).toBe(q.event.id);
  await expect(q.asNew()).resolves.toMatchObject({ status: "sent" });
  expect(q.win.published).toHaveLength(1);
});

it("reads a replaced question, and leaves older readers unable to send it", async () => {
  const q = await oldQuestion();
  await expect(q.asNew(q.gate(() => ({ refuse: "Not now." })))).rejects.toThrow(
    "Not now.",
  );
  const saved = viewRevision(scope, keptViewKey(draftKey));
  // Read as written.
  expect(parseKept(saved)[0]?.held?.replaced).toEqual({
    from: q.event.id,
    at: expect.any(Number),
  });
  // An older Buzz knows no `replaced`: what it reads, and rewrites, is a
  // question held by a plugin whose handle names nothing, with no event.
  const older = JSON.parse(saved as string) as {
    held: Record<string, unknown>;
  }[];
  for (const item of older) {
    delete item.held.replaced;
    expect(item.held.transfer).toBeUndefined();
    expect(JSON.stringify(item)).not.toContain(q.event.id);
  }
  keepQuestions(scope, draftKey, () => parseKept(JSON.stringify(older)));
  expect(heldNow().replaced).toBeUndefined();
  await expect(q.win.release(heldNow().handle)).rejects.toThrow(
    /no longer waiting/,
  );
  await expect(q.win.release(q.original)).rejects.toThrow(/no longer waiting/);
  expect(await q.win.stranded()).toEqual(new Set());
  expect(q.win.published).toEqual([]);
});

it.each([
  { what: "an empty origin", replaced: { from: "", at: 1 } },
  { what: "no time", replaced: { from: "abc" } },
  { what: "a string", replaced: "yes" },
])("ignores a replaced mark with $what", async ({ replaced }) => {
  const a = await takenQuestion();
  const list = JSON.parse(
    viewRevision(scope, keptViewKey(draftKey)) as string,
  ) as { held: Record<string, unknown> }[];
  for (const item of list) item.held.replaced = replaced;
  expect(parseKept(JSON.stringify(list))[0]?.held?.replaced).toBeUndefined();
  expect(parseKept(JSON.stringify(list))[0]?.held?.handle).toBe(a.handle);
});
