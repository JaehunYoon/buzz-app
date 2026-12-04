// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelSummary } from "../relay/contracts";
import { SOLO_LABEL, SOLO_NAMED_LABEL } from "../solo/labels";
import { ChatNotStarted } from "../relay/channel-writes";
import { signedMessageTokenTags } from "./message-tokens";
import type { ComposerToken } from "./composer-token";
import {
  type AskGate,
  askInSolo,
  heldSoloAsk,
  QuestionNotSent,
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
afterEach(() => localStorage.clear());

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
    { hold: expect.any(Function), active: expect.any(Function) },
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
  const gate = vi.fn<AskGate>(() => false);
  const first = askInSolo(f.session, ask(), gate);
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

it("shows a gate the question addressed to the chat once the relay has made it, and sends nothing for one that keeps it", async () => {
  const f = fakeSession();
  const hold = vi.fn<AskGate>(() => true);
  const kept = askInSolo(f.session, ask({ threadRootId: root }), hold);
  // Not before the chat exists.
  expect(hold).not.toHaveBeenCalled();
  await expect(kept.delivery()).resolves.toEqual({ status: "held" });
  expect(hold).toHaveBeenCalledOnce();
  expect(hold.mock.calls[0]?.[0]).toMatchObject({
    channelId: kept.channelId,
    text: `Is launch still Thursday?\n\n(Asked from a thread you can’t reply in: buzz://message?channel=${foo}&id=${root}&thread=${root})`,
    recipients: [agent],
    references: [],
    attachments: [],
    picks: {},
  });
  expect(hold.mock.calls[0]?.[0]).not.toHaveProperty("threadRootId");
  // The chat is made for what the gate publishes later; nothing is sent.
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.start.mock.lastCall?.[0]).toBe(kept.channelId);
  expect(f.send).not.toHaveBeenCalled();
  // The next ask continues that chat.
  expect(askInSolo(f.session, ask()).channelId).toBe(kept.channelId);
});

it("writes down a question a gate keeps, so the host knows it again by its chat and words, and not one the gate refuses", async () => {
  const f = fakeSession();
  const kept = askInSolo(f.session, ask(), () => true);
  await expect(kept.delivery()).resolves.toEqual({ status: "held" });
  const text = soloAskMessage(ask(), scope) as string;
  // A plugin's copy may add to the words; another message in that chat is not
  // the question.
  expect(heldSoloAsk(scope, { channelId: kept.channelId, text })).toEqual({
    agent,
  });
  expect(
    heldSoloAsk(scope, { channelId: kept.channelId, text: `${text} (edited)` }),
  ).toEqual({ agent });
  expect(
    heldSoloAsk(scope, { channelId: kept.channelId, text: "Something else" }),
  ).toBeUndefined();
  expect(heldSoloAsk(scope, { channelId: bar, text })).toBeUndefined();
  // Saved on this device, not in memory: another page, or a restart, still
  // knows it.
  expect(
    heldSoloAsk(`${scope}:other`, { channelId: kept.channelId, text }),
  ).toBeUndefined();
  // A gate that refuses it keeps nothing to be known by.
  const g = fakeSession();
  const refused = askInSolo(g.session, ask({ channelId: bar }), () => ({
    refuse: "No.",
  }));
  await refused.delivery().catch(() => {});
  expect(
    heldSoloAsk(scope, {
      channelId: refused.channelId,
      text: soloAskMessage(ask({ channelId: bar }), scope) as string,
    }),
  ).toBeUndefined();
});

it("doesn't show a gate a question it can't write down, as the host could not know it again when a plugin publishes it", async () => {
  const f = fakeSession();
  await askInSolo(f.session, ask()).ready;
  const hold = vi.fn<AskGate>(() => true);
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Storage is full.", "QuotaExceededError");
  });
  try {
    expect(() => askInSolo(f.session, ask(), hold)).toThrow(
      "couldn’t be saved on this device",
    );
  } finally {
    full.mockRestore();
  }
  expect(hold).not.toHaveBeenCalled();
});

it("sends nothing when a gate refuses a question for a new chat, and keeps the empty chat for the next ask", async () => {
  const f = fakeSession();
  const refused = askInSolo(
    f.session,
    ask({ channelId: "Legacy Room" }),
    () => ({
      refuse: "No secrets.",
    }),
  );
  // The chat is made first; the gate refuses only once it exists.
  expect(f.start).toHaveBeenCalledOnce();
  await expect(refused.delivery()).rejects.toThrow(QuestionNotSent);
  await expect(refused.delivery()).rejects.toThrow("No secrets.");
  expect(f.send).not.toHaveBeenCalled();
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
    askInSolo(f.session, ask(), () => ({ refuse: "No secrets." })),
  ).toThrow("No secrets.");
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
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
  const gate = vi.fn<AskGate>(() => true);
  expect(() =>
    askInSolo(f.session, ask({ channelId: "Legacy Room" }), gate),
  ).toThrow("Too many outstanding operations");
  expect(gate).not.toHaveBeenCalled();
  expect(f.start).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  // Nothing was saved for the chat either: with room again, the ask starts
  // one chat and the gate keeps the question once.
  f.canStart.mockImplementation(() => {});
  const kept = askInSolo(f.session, ask({ channelId: "Legacy Room" }), gate);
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
