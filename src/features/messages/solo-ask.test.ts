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
  // The chips a send is signing, as the real publisher reads them.
  const send = vi.fn((..._args: unknown[]) => signedMessageTokenTags());
  // Commands this device has queued that the relay hasn't taken yet.
  const queued: { event: { kind: number; tags: string[][] } }[] = [];
  const session = {
    viewer,
    scope,
    channels: { list: () => ({ status: "ready", channels }) },
    channelWrites: {
      available,
      start,
      starting: (id: string) => starts.get(id),
    },
    messages: { send },
    outbox: { snapshot: () => queued },
  } as unknown as Parameters<typeof askInSolo>[0];
  return { session, channels, start, send, queued };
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

it("starts one Solo chat for the first ask from a channel, and continues it for the next", () => {
  const f = fakeSession();
  const first = askInSolo(f.session, ask());
  expect(first.reused).toBe(false);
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
  );
  const second = askInSolo(f.session, ask({ question: "And the venue?" }));
  expect(second).toMatchObject({ channelId: first.channelId, reused: true });
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send.mock.lastCall?.[0]).toBe(first.channelId);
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
  // Listed before the relay confirms it: pending, no visibility yet.
  const { visibility: _visibility, ...listed } = f
    .channels[0] as ChannelSummary;
  f.channels.splice(0, 1, { ...listed, pending: true } as ChannelSummary);
  // A refusal would withdraw a question queued behind the first, after its
  // draft was cleared, so a second ask is refused and sends nothing.
  expect(() => askInSolo(f.session, ask({ question: "And Friday?" }))).toThrow(
    "Your Solo chat with Bestie is still starting. Ask again once it’s ready. Your draft is kept.",
  );
  expect(f.send).toHaveBeenCalledOnce();
  f.channels.splice(0, 1, {
    ...listed,
    visibility: "private",
  } as ChannelSummary);
  release();
  await first.ready;
  // Once started, the next ask continues it.
  const second = askInSolo(f.session, ask({ question: "And Friday?" }));
  expect(second).toMatchObject({ channelId: first.channelId, reused: true });
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledTimes(2);
});

it("reports a chat the relay never made, and sends nothing behind it", async () => {
  let refuse = (): void => {};
  const refused = new ChatNotStarted("refused");
  const f = fakeSession({
    ready: () =>
      new Promise<void>((_, reject) => (refuse = () => reject(refused))),
  });
  const first = askInSolo(f.session, ask());
  expect(() => askInSolo(f.session, ask())).toThrow("still starting");
  refuse();
  await expect(first.ready).rejects.toBe(refused);
  expect(f.send).toHaveBeenCalledOnce();
});

it("signs the question's chips, as an ordinary send does", () => {
  const f = fakeSession();
  const tokens: ComposerToken[] = [
    { kind: "skill", id: "review", label: "review", target: agent },
    { kind: "folder", id: "/work/launch", label: "launch" },
  ];
  askInSolo(f.session, ask({ tokens }));
  const [tag] = (f.send.mock.results[0]?.value ?? []) as string[][];
  expect(tag?.[0]).toBe("buzz-tokens-v1");
  expect(JSON.parse(tag?.[1] ?? "[]")).toEqual(tokens);
  // A question without chips signs none.
  askInSolo(f.session, ask());
  expect(f.send.mock.results[1]?.value).toEqual([]);
});

it("sends the model and effort chosen for the agent, as an ordinary send does", () => {
  const f = fakeSession();
  askInSolo(f.session, ask({ pick: { model: "opus", effort: "high" } }));
  expect(f.send.mock.lastCall?.[6]).toEqual({
    [agent]: { model: "opus", effort: "high" },
  });
  // Without a choice the agent runs with its defaults.
  askInSolo(f.session, ask());
  expect(f.send.mock.lastCall).toHaveLength(3);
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

it("shows a gate the question addressed to the chat it is asked in, and sends nothing for one that keeps it", () => {
  const f = fakeSession();
  const hold = vi.fn<AskGate>(() => true);
  const kept = askInSolo(f.session, ask({ threadRootId: root }), hold);
  expect(kept.held).toBe(true);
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

it("creates and sends nothing when a gate refuses the question, and forgets a chat it saved only on this device", () => {
  const f = fakeSession();
  expect(() =>
    askInSolo(f.session, ask({ channelId: "Legacy Room" }), () => ({
      refuse: "No secrets.",
    })),
  ).toThrow("No secrets.");
  expect(f.start).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  expect(askInSolo(f.session, ask({ channelId: "Legacy Room" })).reused).toBe(
    false,
  );
  expect(f.start).toHaveBeenCalledOnce();
});
