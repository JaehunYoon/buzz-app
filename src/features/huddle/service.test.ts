import { addChannelMember } from "../channel-members/members";
vi.mock("../channel-members/members", () => ({
  addChannelMember: vi.fn(async () => {}),
}));
import { Context } from "@deepseek-ai/cordis";
import { describe, expect, it, vi } from "vitest";
import type { Agent, Agents, RegisteredAgentType } from "../agents/service";
import type { ChannelSummary } from "../relay/contracts";
import type { ListenOptions, Speech } from "../speech/service";
import type { RelayData, RelaySnapshot } from "../relay/service";
import { keypair, signed } from "../relay/testing";
import { createOutbox, PublishRejected } from "../relay/outbox";
import { createChannelWrites } from "../relay/channel-writes";
import { createRelaySession } from "../relay/session";
import type { HuddleAudio, OpenHuddleAudio } from "./audio";
import type { HuddleBridge, HuddleDestination, HuddleUpdate } from "./bridge";
import { createHuddles, provideHuddleStatus } from "./service";
import { huddleDescription } from "./lifecycle";
import { createHuddleVoices } from "./voice";

const viewerKey = keypair();
const relayKey = keypair();
const botKey = keypair();
const destination: HuddleDestination = {
  channelId: "00000000-0000-4000-8000-000000000001",
  channelName: "Design",
  scope: "https://relay.example:viewer",
  relayUrl: "wss://relay.example",
  viewer: viewerKey.pubkey,
};
function deferred<T>() {
  let resolve = (_: T) => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function harness(
  initialChannels: ChannelSummary[] = [
    {
      id: destination.channelId,
      name: "Design",
      members: [destination.viewer],
    },
  ],
  dmAgent?: Parameters<typeof createHuddles>[3],
  speech?: Speech,
) {
  let channels = initialChannels;
  let partial = false;
  const accessListeners = new Set<() => void>();
  const store = createRelaySession(null);
  const read = vi.fn<typeof store.session.read>(async () => []);
  const snapshotRead = vi.fn<NonNullable<typeof store.session.snapshotRead>>(
    async () => [],
  );
  const archive = vi.fn(async () => {});
  const publish = vi.fn<
    (event: ReturnType<typeof signed>, signal?: AbortSignal) => Promise<void>
  >(async () => {});
  const writes = createOutbox(
    viewerKey.pubkey,
    {
      sign: async (event) => signed(viewerKey, event),
      publish,
    },
    { load: () => [], save: () => {} },
  );
  const writeLifetime = new AbortController();
  const channelWrites = createChannelWrites(
    writes.outbox,
    store.session.channels,
    { read: async () => [] },
    writeLifetime.signal,
    writes.local,
  );
  let connection: RelaySnapshot = {
    status: "ready",
    generation: 1,
    scope: destination.scope,
    viewer: destination.viewer,
    session: {
      ...store.session,
      read,
      snapshotRead,
      relayAuthor: relayKey.pubkey,
      outbox: writes.outbox,
      channelWrites,
      channelLifecycle: {
        ...store.session.channelLifecycle,
        available: true,
        run: archive,
      },
      channels: {
        ...store.session.channels,
        subscribeList(fn: () => void) {
          accessListeners.add(fn);
          return () => {
            accessListeners.delete(fn);
          };
        },
        resolve: async () => {},
        get: (id) => channels.find((channel) => channel.id === id),
        list: () => ({
          status: "ready",
          channels,
          ...(partial ? { coverage: "partial" as const } : {}),
        }),
      },
    },
  };
  const changes = new Set<() => void>();
  const relay: RelayData = {
    snapshot: () => connection,
    subscribe(fn) {
      changes.add(fn);
      return () => {
        changes.delete(fn);
      };
    },
    retry() {},
    tryAgain() {},
    disconnect() {},
    async clearCache() {},
  };
  const audio: HuddleAudio = {
    close: vi.fn(),
    mute: vi.fn(),
    play: vi.fn(),
    participants: vi.fn(),
    ...(speech && {
      transcriptionTrack: () => ({ enabled: true }) as MediaStreamTrack,
    }),
  };
  let receive = (_: HuddleUpdate) => {};
  let send = (_: number[]) => {};
  const bridge: HuddleBridge = {
    available: true,
    open: vi.fn(async (_id, _context, _room, fn) => {
      receive = fn;
    }),
    close: vi.fn(async () => {}),
    touch: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
  };
  const openAudio = vi.fn<OpenHuddleAudio>(async (fn) => {
    send = fn;
    return audio;
  });
  const service = createHuddles(relay, bridge, openAudio, dmAgent, speech);
  return {
    service,
    relay,
    snapshotRead,
    archive,
    publish,
    read,
    bridge,
    audio,
    openAudio,
    receive: (e: HuddleUpdate) => receive(e),
    send: (pcm: number[]) => send(pcm),
    access(next: ChannelSummary[], incomplete = false) {
      channels = next;
      partial = incomplete;
      for (const fn of accessListeners) fn();
    },
    reconnect() {
      connection = { ...connection, status: "connecting" };
      for (const fn of changes) fn();
    },
    replace() {
      connection = { ...connection, generation: 2, status: "disconnected" };
      for (const fn of changes) fn();
    },
    async dispose() {
      await service.dispose();
      writeLifetime.abort();
      writes.dispose();
      store.dispose();
    },
  };
}
describe("Huddle lifetime", () => {
  it("plays the local agent once and keeps relay audio for other speakers", async () => {
    const h = harness();
    try {
      await h.service.join(destination);
      h.receive({
        type: "connected",
        room: "room",
        participants: ["agent", "guest"],
      });
      const call = h.service.snapshot().id;
      if (!call) throw new Error("Missing owner Huddle");
      const local = h.service.openLocalPlayout(call, "agent");
      local?.play([0.1]);
      h.receive({ type: "audio", peer: "agent", samples: [0.2] });
      h.receive({ type: "audio", peer: "guest", samples: [0.3] });
      expect(vi.mocked(h.audio.play).mock.calls).toEqual([
        ["agent", [0.1]],
        ["guest", [0.3]],
      ]);
      h.receive({ type: "participants", participants: ["guest"] });
      local?.play([0.31]);
      h.receive({ type: "audio", peer: "agent", samples: [0.32] });
      expect(h.audio.play).toHaveBeenLastCalledWith("agent", [0.32]);
      h.receive({ type: "participants", participants: ["agent", "guest"] });
      local?.play([0.33]);
      h.receive({ type: "audio", peer: "agent", samples: [0.34] });
      expect(h.audio.play).toHaveBeenLastCalledWith("agent", [0.33]);
      h.service.setRouting("directAudio", false);
      local?.play([0.4]);
      h.receive({ type: "audio", peer: "agent", samples: [0.45] });
      expect(h.audio.play).toHaveBeenLastCalledWith("agent", [0.45]);
      h.service.setRouting("directAudio", true);
      local?.play([0.46]);
      expect(h.audio.play).toHaveBeenLastCalledWith("agent", [0.46]);
      local?.close();
      local?.play([0.4]);
      h.receive({ type: "audio", peer: "agent", samples: [0.5] });
      expect(h.audio.play).toHaveBeenCalledTimes(7);
      expect(h.audio.play).toHaveBeenLastCalledWith("agent", [0.5]);
    } finally {
      h.service.setRouting("directAudio", true);
      await h.dispose();
    }
  });
  it("keeps arrival order across unordered roster snapshots and treats rejoining as new", async () => {
    const h = harness();
    await h.service.join(destination);
    h.receive({ type: "connected", room: "room", participants: ["first"] });
    h.receive({ type: "participants", participants: ["new", "first"] });
    expect(h.service.snapshot().participants).toEqual([
      destination.viewer,
      "first",
      "new",
    ]);
    h.receive({
      type: "participants",
      participants: ["first", "new", "first"],
    });
    expect(h.service.snapshot().participants).toEqual([
      destination.viewer,
      "first",
      "new",
    ]);
    h.receive({ type: "participants", participants: ["new"] });
    expect(h.service.snapshot().participants).toEqual([
      destination.viewer,
      "new",
    ]);
    h.receive({ type: "participants", participants: ["first", "new"] });
    expect(h.service.snapshot().participants).toEqual([
      destination.viewer,
      "new",
      "first",
    ]);
    await h.dispose();
  });
  it.each(["not a member", "huddle has ended"])(
    "removes an unavailable candidate after relay admission rejection: %s",
    async (error) => {
      const h = harness();
      await h.service.join(destination, "archived-room");
      h.receive({ type: "ended", error });
      await vi.waitFor(() => expect(h.service.snapshot().phase).toBe("error"));
      expect(h.service.canJoin(destination.scope, "archived-room")).toBe(false);
      expect(h.service.canJoin("other-community", "archived-room")).toBe(true);
      await h.dispose();
    },
  );
  it("sends only while connected/unmuted and releases capture on leave", async () => {
    const h = harness();
    await h.service.join(destination);
    h.send([1]);
    expect(h.bridge.send).not.toHaveBeenCalled();
    h.receive({ type: "connected", room: "room", participants: [] });
    h.send([1]);
    expect(h.bridge.send).toHaveBeenCalledTimes(1);
    h.service.mute();
    expect(h.audio.mute).toHaveBeenCalledWith(true);
    h.send([2]);
    expect(h.bridge.send).toHaveBeenCalledTimes(1);
    await h.service.leave();
    expect(h.audio.close).toHaveBeenCalledTimes(1);
    expect(h.bridge.close).toHaveBeenCalledTimes(1);
    expect(h.service.snapshot().phase).toBe("idle");
    h.receive({ type: "connected", room: "late", participants: [] });
    expect(h.service.snapshot().phase).toBe("idle");
    await h.dispose();
  });
  it("delivers local microphone audio to Codex while the relay send stalls", async () => {
    const h = harness([
      {
        id: destination.channelId,
        name: "Design",
        members: [destination.viewer],
      },
      {
        id: "room",
        name: "Huddle",
        members: [destination.viewer, botKey.pubkey],
      },
    ]);
    const input = vi.fn<(samples: number[]) => void>();
    const agent = {
      key: "codex",
      pubkey: botKey.pubkey,
      owner: destination.viewer,
      relay: destination.relayUrl,
      type: "codex",
      place: "here",
    } as Agent;
    const types = [
      {
        key: agent.type,
        voice: async () => ({ input, close: () => {} }),
      },
    ] as unknown as RegisteredAgentType[];
    const agents = {
      snapshot: () => ({ status: "ready", running: [agent] }),
      subscribe: () => () => {},
      types: () => types,
      reserveVoice: () => () => {},
    } as unknown as Pick<
      Agents,
      "snapshot" | "subscribe" | "types" | "reserveVoice"
    >;
    let receive = (_: HuddleUpdate) => {};
    const bridge: HuddleBridge = {
      ...h.bridge,
      open: async (_id, _context, _room, update) => {
        receive = update;
      },
    };
    const report = vi.fn();
    const stop = createHuddleVoices(h.service, agents, h.relay, bridge, report);
    const stalled = deferred<void>();
    vi.mocked(h.bridge.send).mockReturnValueOnce(stalled.promise);
    try {
      await h.service.join(destination);
      h.receive({
        type: "connected",
        room: "room",
        participants: [botKey.pubkey],
      });
      await vi.waitFor(() =>
        expect(h.service.snapshot().listening).toContain(botKey.pubkey),
      );

      receive({
        type: "connected",
        room: "room",
        participants: [destination.viewer, botKey.pubkey],
      });
      const delayedFrame = Array<number>(960).fill(0.01);
      const frames = [
        delayedFrame,
        ...Array.from({ length: 11 }, (_, i) =>
          Array<number>(960).fill((i + 2) / 100),
        ),
      ];
      for (const frame of frames) h.send(frame);
      expect(h.bridge.send).toHaveBeenCalledTimes(1);
      expect(input).toHaveBeenCalledTimes(frames.length);
      expect(input.mock.calls.map(([frame]) => frame[0])).toEqual(
        frames.map((frame) => frame[0]),
      );
      receive({
        type: "audio",
        peer: destination.viewer,
        samples: delayedFrame,
      });
      expect(input).toHaveBeenCalledTimes(frames.length);

      receive({
        type: "participants",
        participants: [destination.viewer, destination.viewer, botKey.pubkey],
      });
      const otherDevice = Array<number>(960).fill(0.5);
      h.send(delayedFrame);
      expect(input).toHaveBeenCalledTimes(frames.length);
      receive({
        type: "audio",
        peer: destination.viewer,
        samples: otherDevice,
      });
      expect(input).toHaveBeenLastCalledWith(otherDevice);

      h.service.mute();
      h.send(delayedFrame);
      receive({
        type: "audio",
        peer: destination.viewer,
        samples: otherDevice,
      });
      expect(input).toHaveBeenCalledTimes(frames.length + 2);

      h.service.mute();
      receive({
        type: "participants",
        participants: [destination.viewer, botKey.pubkey],
      });
      h.send(delayedFrame);
      expect(input).toHaveBeenLastCalledWith(delayedFrame);

      await h.service.leave();
      h.send(delayedFrame);
      receive({
        type: "audio",
        peer: destination.viewer,
        samples: delayedFrame,
      });
      expect(input).toHaveBeenCalledTimes(frames.length + 3);
      expect(report).not.toHaveBeenCalled();
    } finally {
      stalled.resolve();
      await stop();
      await h.dispose();
    }
  });
  it("cancels an outstanding permission prompt and allows another attempt", async () => {
    const h = harness();
    const pending = deferred<HuddleAudio>();
    h.openAudio.mockImplementationOnce(() => pending.promise);
    const joining = h.service.join(destination);
    await h.service.leave();
    expect(h.service.snapshot().phase).toBe("idle");
    pending.resolve(h.audio);
    await joining;
    expect(h.audio.close).toHaveBeenCalledTimes(1);
    expect(h.bridge.open).not.toHaveBeenCalled();
    await h.service.join(destination);
    expect(h.bridge.open).toHaveBeenCalledTimes(1);
    await h.dispose();
  });
  it("closes the exact late native opening on community replacement", async () => {
    const h = harness();
    const opening = deferred<void>();
    vi.mocked(h.bridge.open).mockReturnValueOnce(opening.promise);
    const joining = h.service.join(destination);
    await vi.waitFor(() => expect(h.bridge.open).toHaveBeenCalled());
    h.replace();
    expect(h.audio.close).toHaveBeenCalled();
    opening.resolve();
    await joining;
    await vi.waitFor(() => expect(h.bridge.close).toHaveBeenCalled());
    expect(h.service.snapshot().phase).toBe("error");
    await h.dispose();
  });
  it("plugin disposal ends the call even with no mounted panel", async () => {
    const h = harness();
    await h.service.join(destination);
    h.receive({
      type: "connected",
      room: "room",
      participants: ["cd".repeat(32)],
    });
    await h.dispose();
    expect(h.bridge.close).toHaveBeenCalledTimes(1);
    expect(h.audio.close).toHaveBeenCalledTimes(1);
    h.receive({ type: "audio", peer: "late", samples: [1] });
    expect(h.audio.play).not.toHaveBeenCalled();
  });
  it("permission rejection never starts a remote call", async () => {
    const h = harness();
    h.openAudio.mockRejectedValueOnce(new Error("Microphone access denied"));
    await h.service.join(destination);
    expect(h.bridge.open).not.toHaveBeenCalled();
    expect(h.service.snapshot().error).toBe("Microphone access denied");
    await h.dispose();
  });
  it("rejects stale destination context before accessing the microphone", async () => {
    const h = harness();
    await h.service.join({ ...destination, scope: "other" });
    expect(h.openAudio).not.toHaveBeenCalled();
    expect(h.bridge.open).not.toHaveBeenCalled();
    await h.dispose();
  });
});

it("direct start joins the newest discovered room, or creates one if none exists", async () => {
  const h = harness();
  const creator = keypair();
  const room = "00000000-0000-4000-8000-000000000002";
  h.read.mockResolvedValueOnce([
    signed(creator, {
      kind: 48100,
      tags: [["h", destination.channelId]],
      created_at: Math.floor(Date.now() / 1000),
      content: JSON.stringify({ ephemeral_channel_id: room }),
    }),
  ]);
  try {
    await h.service.start(destination);
    expect(h.bridge.open).toHaveBeenLastCalledWith(
      expect.any(String),
      destination,
      room,
      expect.any(Function),
    );
    await h.service.leave();
    await h.service.start(destination);
    expect(h.bridge.open).toHaveBeenLastCalledWith(
      expect.any(String),
      destination,
      undefined,
      expect.any(Function),
    );
  } finally {
    await h.dispose();
  }
});
it("finds a thread Huddle behind a page of newer calls", async () => {
  const h = harness();
  const creator = keypair();
  const root = "a".repeat(64);
  const room = "00000000-0000-4000-8000-000000000002";
  const now = Math.floor(Date.now() / 1000);
  const target = signed(creator, {
    kind: 48100,
    created_at: now - 80,
    tags: [["h", destination.channelId]],
    content: JSON.stringify({ ephemeral_channel_id: room, thread_root: root }),
  });
  const newer = Array.from({ length: 30 }, (_, index) => ({
    ...target,
    id: (index + 1).toString(16).padStart(64, "0"),
    created_at: now - index,
    content: JSON.stringify({
      ephemeral_channel_id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
    }),
  }));
  h.read.mockImplementation(async ([filter]) =>
    filter?.before_id ? [target] : newer,
  );
  try {
    await h.service.start({ ...destination, root });
    expect(h.bridge.open).toHaveBeenLastCalledWith(
      expect.any(String),
      { ...destination, root },
      room,
      expect.any(Function),
    );
  } finally {
    await h.dispose();
  }
});

it("does not connect to a discovered Huddle when Start confirmed a transcription choice", async () => {
  const h = harness();
  h.read.mockResolvedValueOnce([
    signed(keypair(), {
      kind: 48100,
      tags: [["h", destination.channelId]],
      created_at: Math.floor(Date.now() / 1000),
      content: JSON.stringify({
        ephemeral_channel_id: "00000000-0000-4000-8000-000000000002",
      }),
    }),
  ]);
  try {
    await h.service.start({ ...destination, transcription: "off" });
    expect(h.service.snapshot()).toMatchObject({ phase: "error" });
    expect(h.openAudio).not.toHaveBeenCalled();
    expect(h.bridge.open).not.toHaveBeenCalled();
  } finally {
    await h.dispose();
  }
});

it("cancelling during discovery prevents microphone and native call creation", async () => {
  const h = harness();
  const reading = deferred<[]>();
  h.read.mockReturnValueOnce(reading.promise);
  try {
    const starting = h.service.start(destination);
    expect(h.service.snapshot().phase).toBe("connecting");
    await h.service.leave();
    reading.resolve([]);
    await starting;
    expect(h.openAudio).not.toHaveBeenCalled();
    expect(h.bridge.open).not.toHaveBeenCalled();
    expect(h.service.snapshot().phase).toBe("idle");
  } finally {
    await h.dispose();
  }
});

it("tracks simultaneous speakers independently and clears mute, departure, silence and teardown", async () => {
  vi.useFakeTimers();
  const h = harness();
  try {
    await h.service.join(destination);
    h.receive({
      type: "connected",
      room: "room",
      participants: ["alex", "sam"],
    });
    h.send([0.2]);
    h.receive({ type: "audio", peer: "alex", samples: [0.1] });
    await vi.advanceTimersByTimeAsync(100);
    expect(h.service.snapshot().speakers).toEqual({
      [destination.viewer]: 1,
      alex: 0.6,
    });
    h.service.mute();
    expect(h.service.snapshot().speakers).toEqual({ alex: 0.6 });
    h.receive({ type: "audio", peer: "sam", samples: [0.2] });
    await vi.advanceTimersByTimeAsync(100);
    expect(h.service.snapshot().speakers).toEqual({ alex: 0.6, sam: 1 });
    h.receive({ type: "participants", participants: ["sam"] });
    expect(h.service.snapshot().speakers).toEqual({ sam: 1 });
    h.receive({ type: "audio", peer: "alex", samples: [1] });
    expect(h.service.snapshot().speakers).toEqual({ sam: 1 });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.service.snapshot().speakers).toEqual({});
    expect(h.service.snapshot().level).toBe(0);
    h.receive({ type: "audio", peer: "sam", samples: [0.2] });
    await vi.advanceTimersByTimeAsync(100);
    expect(h.service.snapshot().speakers).toEqual({ sam: 1 });
    await h.service.leave();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.service.snapshot().phase).toBe("idle");
    expect(h.service.snapshot().speakers).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await h.dispose();
    vi.useRealTimers();
  }
});

it("joins an explicitly invited room without parent access, then leaves on revoked room membership", async () => {
  const room = "00000000-0000-4000-8000-000000000002";
  const memberRoom: ChannelSummary = {
    id: room,
    name: "Huddle",
    huddle: true as const,
    parentChannelId: destination.channelId,
    members: [destination.viewer],
  };
  const h = harness([memberRoom]);
  await h.service.join(destination, room);
  expect(h.bridge.open).toHaveBeenCalledWith(
    expect.any(String),
    destination,
    room,
    expect.any(Function),
  );
  h.receive({ type: "connected", room, participants: [] });
  h.access([{ ...memberRoom, members: [] }], true);
  await vi.waitFor(() => expect(h.audio.close).toHaveBeenCalled());
  await h.dispose();
});
it.each(["wrong-parent", "archived", "cached", "not-member", "new-call"])(
  "rejects %s room admission before microphone capture",
  async (failure) => {
    const room = "00000000-0000-4000-8000-000000000002";
    const h = harness([
      {
        id: room,
        name: "Huddle",
        huddle: true,
        parentChannelId:
          failure === "wrong-parent" ? "other" : destination.channelId,
        ...(failure === "archived" ? { archived: true as const } : {}),
        ...(failure === "cached" ? { cached: true as const } : {}),
        members: failure === "not-member" ? [] : [destination.viewer],
      },
    ]);
    await h.service.join(
      destination,
      failure === "new-call" ? undefined : room,
    );
    expect(h.openAudio).not.toHaveBeenCalled();
    expect(h.bridge.open).not.toHaveBeenCalled();
    await h.dispose();
  },
);

it("leaves immediately for an archived parent even while discovery is partial", async () => {
  const h = harness();
  await h.service.join(destination);
  h.access(
    [{ id: destination.channelId, name: "Design", archived: true }],
    true,
  );
  await vi.waitFor(() => expect(h.audio.close).toHaveBeenCalled());
  await h.dispose();
});

it.each(["readOnly", "cached", "not-member", "missing"])(
  "does not replace revoked %s parent access with automatic room membership",
  async (reason) => {
    const room = "00000000-0000-4000-8000-000000000002";
    const h = harness();
    await h.service.join(destination, room);
    h.receive({ type: "connected", room, participants: [] });
    const parent = {
      id: destination.channelId,
      name: "Design",
      members: [destination.viewer],
    };
    const invited = {
      id: room,
      name: "Huddle",
      huddle: true as const,
      parentChannelId: destination.channelId,
      members: [destination.viewer],
    };
    h.access([parent, invited]);
    expect(h.audio.close).not.toHaveBeenCalled();
    h.access(
      reason === "missing"
        ? [invited]
        : [
            invited,
            {
              ...parent,
              ...(reason === "not-member"
                ? { members: [] }
                : { [reason]: true }),
            },
          ],
      reason !== "missing",
    );
    await vi.waitFor(() => expect(h.audio.close).toHaveBeenCalledOnce());
    await h.dispose();
  },
);
it.each([
  { readOnly: true as const },
  { cached: true as const },
  { members: [] },
])(
  "rejects invalid parent admission before microphone capture: %j",
  async (invalid) => {
    const h = harness([
      {
        id: destination.channelId,
        name: "Design",
        members: [destination.viewer],
        ...invalid,
      },
    ]);
    await h.service.join(destination);
    expect(h.openAudio).not.toHaveBeenCalled();
    await h.dispose();
  },
);

it("accepts listening state only for the current connected call", async () => {
  const h = harness();
  await h.service.join(destination, "room");
  h.receive({ type: "connected", room: "room", participants: [] });
  const id = h.service.snapshot().id;
  if (!id) throw new Error("Missing call id");
  h.service.voiceListening("stale", "agent", true);
  expect(h.service.snapshot().listening).toBeUndefined();
  h.service.voiceListening(id, "agent", true);
  expect(h.service.snapshot().listening).toEqual(["agent"]);
  h.service.voiceListening("stale", "agent", false);
  expect(h.service.snapshot().listening).toEqual(["agent"]);
  h.service.voiceListening(id, "agent", false);
  expect(h.service.snapshot().listening).toEqual([]);
  await h.service.leave();
  h.service.voiceListening(id, "agent", true);
  expect(h.service.snapshot().listening).toBeUndefined();
  await h.service.dispose();
});

it("ignores voice errors and dismissals from a previous call", async () => {
  const h = harness();
  try {
    await h.service.join(destination, "room");
    h.receive({ type: "connected", room: "room", participants: [] });
    const previous = h.service.snapshot().id;
    if (!previous) throw new Error("Missing previous call id");
    await h.service.leave();
    await h.service.join(destination, "room");
    h.receive({ type: "connected", room: "room", participants: [] });
    const current = h.service.snapshot().id;
    if (!current) throw new Error("Missing current call id");
    expect(current).not.toBe(previous);
    h.service.voiceError(previous, "Late close failure");
    expect(h.service.snapshot().error).toBeUndefined();
    h.service.voiceError(current, "Current voice failure");
    expect(h.service.snapshot().error).toBe("Current voice failure");
    h.service.voiceError(previous);
    expect(h.service.snapshot().error).toBe("Current voice failure");
    h.service.voiceError(current);
    expect(h.service.snapshot().error).toBeUndefined();
  } finally {
    await h.dispose();
  }
});

it("publishes this document's call phase to optional consumers until Huddles unloads", async () => {
  const h = harness();
  const leaving = deferred<void>();
  vi.mocked(h.bridge.close).mockReturnValueOnce(leaving.promise);
  const root = new Context();
  const provider = root.plugin({
    apply: (ctx: Context) => provideHuddleStatus(ctx, h.service),
  });
  await provider;
  const seen: string[] = [];
  let withdrawn = false;
  const consumer = root.plugin({
    apply(ctx: Context) {
      ctx.inject(["huddleStatus"], (scope) => {
        const status = scope.huddleStatus;
        if (!status) throw new Error("inject ran without the service");
        expect(status.version).toBe(1);
        const record = () => {
          const phase = status.phase();
          if (seen.at(-1) !== phase) seen.push(phase);
        };
        record();
        scope.effect(() => status.subscribe(record));
        scope.effect(() => () => {
          withdrawn = true;
        });
      });
    },
  });
  await consumer;
  await h.service.join(destination);
  h.receive({ type: "connected", room: "room", participants: [] });
  const left = h.service.leave();
  expect(h.service.snapshot().phase).toBe("leaving");
  leaving.resolve();
  await left;
  expect(seen).toEqual(["idle", "connecting", "connected", "leaving", "idle"]);
  expect(Object.isFrozen(root.reflect.get("huddleStatus"))).toBe(true);
  await provider.dispose();
  expect(root.reflect.get("huddleStatus")).toBeUndefined();
  await vi.waitFor(() => expect(withdrawn).toBe(true));
  await consumer.dispose();
  await h.dispose();
});

it("preserves a five-frame capture burst while IPC is in flight", async () => {
  const h = harness();
  const gate = deferred<void>();
  const send = vi.mocked(h.bridge.send);
  send.mockImplementationOnce(() => gate.promise);
  try {
    await h.service.join(destination);
    h.receive({
      type: "connected",
      room: "room",
      participants: [destination.viewer],
    });
    for (let i = 0; i < 5; i++) h.send(Array(960).fill(i / 10));
    expect(send).toHaveBeenCalledTimes(1);
    gate.resolve();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(5));
    expect(send.mock.calls.map(([, pcm]) => pcm[0])).toEqual([
      0, 0.1, 0.2, 0.3, 0.4,
    ]);
  } finally {
    gate.resolve();
    await h.dispose();
  }
});

it.each(["mute", "leave", "failure"])(
  "discards pending human audio on %s",
  async (action) => {
    const h = harness();
    const gate = deferred<void>();
    const send = vi.mocked(h.bridge.send);
    send.mockImplementationOnce(async () => {
      await gate.promise;
      if (action === "failure") throw new Error("send failed");
    });
    try {
      await h.service.join(destination);
      h.receive({
        type: "connected",
        room: "room",
        participants: [destination.viewer],
      });
      h.send(Array(960).fill(0.1));
      h.send(Array(960).fill(0.2));
      if (action === "mute") {
        h.service.mute();
        h.send(Array(960).fill(0.3));
        h.service.mute();
        h.send(Array(960).fill(0.4));
      } else if (action === "leave") await h.service.leave();
      gate.resolve();
      if (action === "mute") {
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
        expect(send.mock.calls.map(([, pcm]) => pcm[0])).toEqual([0.1, 0.4]);
      } else {
        if (action === "failure")
          await vi.waitFor(() =>
            expect(h.service.snapshot().phase).toBe("error"),
          );
        await send.mock.results[0]?.value.catch(() => {});
        h.send(Array(960).fill(0.5));
        expect(send).toHaveBeenCalledTimes(1);
      }
    } finally {
      gate.resolve();
      await h.dispose();
    }
  },
);

describe("automatic DM voice invitation", () => {
  const room = {
    id: "room",
    name: "Huddle",
    channelType: "stream" as const,
    huddle: true as const,
    parentChannelId: destination.channelId,
    members: [destination.viewer],
  };
  const parent = {
    id: destination.channelId,
    name: "DM",
    channelType: "dm" as const,
    members: [destination.viewer, "agent"],
  };
  it("adds the eligible agent once to the verified room after connection", async () => {
    vi.mocked(addChannelMember).mockClear();
    const h = harness([parent, room], () => "agent");
    try {
      await h.service.start(destination);
      expect(addChannelMember).not.toHaveBeenCalled();
      h.receive({ type: "connected", room: "room", participants: [] });
      await vi.waitFor(() => expect(addChannelMember).toHaveBeenCalledTimes(1));
      expect(addChannelMember).toHaveBeenCalledWith(
        expect.anything(),
        "room",
        "agent",
        expect.any(AbortSignal),
      );
      h.receive({ type: "connected", room: "room", participants: [] });
      await Promise.resolve();
      expect(addChannelMember).toHaveBeenCalledTimes(1);
    } finally {
      await h.dispose();
    }
  });
  it("still invites other eligible agents when one invitation fails", async () => {
    vi.mocked(addChannelMember).mockClear();
    vi.mocked(addChannelMember).mockRejectedValueOnce(new Error("Offline"));
    const h = harness(
      [{ ...parent, members: [...parent.members, "second-agent"] }, room],
      () => ["agent", "second-agent"],
    );
    try {
      await h.service.start(destination);
      h.receive({ type: "connected", room: "room", participants: [] });
      await vi.waitFor(() => expect(addChannelMember).toHaveBeenCalledTimes(2));
      expect(addChannelMember).toHaveBeenLastCalledWith(
        expect.anything(),
        "room",
        "second-agent",
        expect.any(AbortSignal),
      );
    } finally {
      await h.dispose();
    }
  });
  it.each(["leave", "ineligible", "wrong-parent", "already-member"])(
    "does not grant access after %s",
    async (scenario) => {
      vi.mocked(addChannelMember).mockClear();
      let eligible = true;
      const h = harness(
        [
          parent,
          {
            ...room,
            parentChannelId:
              scenario === "wrong-parent" ? "other" : destination.channelId,
            members:
              scenario === "already-member"
                ? [destination.viewer, "agent"]
                : room.members,
          },
        ],
        () => (eligible ? "agent" : undefined),
      );
      try {
        await h.service.start(destination);
        h.receive({ type: "connected", room: "room", participants: [] });
        if (scenario === "leave") await h.service.leave();
        if (scenario === "ineligible") eligible = false;
        await Promise.resolve();
        await Promise.resolve();
        expect(addChannelMember).not.toHaveBeenCalled();
      } finally {
        await h.dispose();
      }
    },
  );
  it.each([
    ["explicit room", "room"],
    ["discovered room", undefined],
  ])("never invites when joining an existing call (%s)", async (_, joined) => {
    vi.mocked(addChannelMember).mockClear();
    const h = harness([parent, room], () => "agent");
    try {
      await h.service.join(destination, joined);
      h.receive({ type: "connected", room: "room", participants: [] });
      await Promise.resolve();
      await Promise.resolve();
      expect(addChannelMember).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });
  it("clears only its own invitation warning once the agent is in the room", async () => {
    vi.mocked(addChannelMember).mockRejectedValueOnce(new Error("Offline"));
    const h = harness([parent, room], () => "agent");
    try {
      await h.service.start(destination);
      h.receive({ type: "connected", room: "room", participants: [] });
      await vi.waitFor(() =>
        expect(h.service.snapshot().error).toContain("Couldn’t add the agent"),
      );
      h.access([parent, { ...room, members: [destination.viewer, "agent"] }]);
      expect(h.service.snapshot().error).toBeUndefined();
      const id = h.service.snapshot().id ?? "";
      h.service.voiceError(id, "Agent: Voice disconnected");
      h.access([parent, { ...room, members: [destination.viewer, "agent"] }]);
      expect(h.service.snapshot().error).toBe("Agent: Voice disconnected");
    } finally {
      await h.dispose();
    }
  });
  it("does not resurrect a warning when the agent joins before the rejected invite settles", async () => {
    let reject = (_: Error) => {};
    vi.mocked(addChannelMember).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const h = harness([parent, room], () => "agent");
    try {
      await h.service.start(destination);
      h.receive({ type: "connected", room: "room", participants: [] });
      await vi.waitFor(() => expect(addChannelMember).toHaveBeenCalled());
      h.access([parent, { ...room, members: [destination.viewer, "agent"] }]);
      reject(new Error("Timed out"));
      await new Promise((resolve) => setTimeout(resolve));
      expect(h.service.snapshot().error).toBeUndefined();
    } finally {
      await h.dispose();
    }
  });
  it("keeps the human connected and exposes a failed invitation", async () => {
    vi.mocked(addChannelMember).mockRejectedValueOnce(new Error("Offline"));
    const h = harness([parent, room], () => "agent");
    try {
      await h.service.start(destination);
      h.receive({ type: "connected", room: "room", participants: [] });
      await vi.waitFor(() =>
        expect(h.service.snapshot().error).toContain(
          "Couldn’t add the agent: Offline",
        ),
      );
      expect(h.service.snapshot().phase).toBe("connected");
    } finally {
      await h.dispose();
    }
  });
});

it("clears thinking on leave and ignores callbacks from an old call", async () => {
  const h = harness();
  try {
    await h.service.join(destination);
    h.receive({ type: "connected", room: "room", participants: ["agent"] });
    const id = h.service.snapshot().id;
    if (!id) throw new Error("Missing call id");
    h.service.voiceThinking("old", "agent", true);
    expect(h.service.snapshot().thinking).toBeUndefined();
    h.service.voiceThinking(id, "agent", true);
    expect(h.service.snapshot().thinking).toEqual(["agent"]);
    await h.service.leave();
    h.service.voiceThinking(id, "agent", true);
    expect(h.service.snapshot().thinking).toBeUndefined();
  } finally {
    await h.dispose();
  }
});

it("reports remote voice errors when idle without replacing a local call", async () => {
  const h = harness();
  try {
    h.service.remoteVoiceError(
      "Codex could not start. Rejoin from your phone.",
    );
    expect(h.service.snapshot()).toMatchObject({
      phase: "error",
      error: "Codex could not start. Rejoin from your phone.",
    });
    await h.service.leave();
    expect(h.service.snapshot().phase).toBe("idle");
    await h.service.join(destination, "room");
    h.receive({ type: "connected", room: "room", participants: [] });
    h.service.remoteVoiceError("Late phone error");
    expect(h.service.snapshot().phase).toBe("connected");
    expect(h.service.snapshot().error).toBeUndefined();
  } finally {
    await h.dispose();
  }
});

describe("explicit last-human hangup", () => {
  const room = "00000000-0000-4000-8000-000000000002";
  function records(extra: string[][] = []) {
    return [
      signed(relayKey, {
        kind: 39000,
        content: "",
        tags: [
          ["d", room],
          ["P", destination.viewer],
        ],
      }),
      signed(relayKey, {
        kind: 39002,
        content: "",
        tags: [
          ["d", room],
          ["p", destination.viewer, "", "owner"],
          ["p", botKey.pubkey, "", "bot"],
          ...extra,
        ],
      }),
    ] as const;
  }
  async function connected() {
    const h = harness();
    h.snapshotRead.mockResolvedValue(records());
    await h.service.join(destination);
    h.receive({
      type: "connected",
      room,
      participants: [destination.viewer, botKey.pubkey],
    });
    return h;
  }
  it("closes audio, publishes the end, and archives without removing history membership", async () => {
    const h = await connected();
    h.publish.mockImplementation(async () => {
      expect(h.bridge.close).toHaveBeenCalled();
      expect(h.audio.close).toHaveBeenCalled();
      expect(h.archive).not.toHaveBeenCalled();
    });
    await h.service.leave();
    expect(h.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 48103,
        tags: expect.arrayContaining([["h", destination.channelId]]),
        content: JSON.stringify({ ephemeral_channel_id: room }),
      }),
      expect.anything(),
    );
    expect(h.archive).toHaveBeenCalledWith(
      "archive",
      room,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(h.archive).toHaveBeenCalledTimes(1);
    expect(h.service.snapshot().phase).toBe("idle");
    await h.dispose();
  });
  it.each([false, true])(
    "waits for an agent transcript final before archiving (times out: %s)",
    async (timeout) => {
      const h = await connected();
      const call = h.service.snapshot().id;
      if (!call) throw new Error("Missing Huddle");
      const final = deferred<void>();
      h.service.trackVoiceTranscript(call, final.promise);
      vi.useFakeTimers();
      try {
        const leaving = h.service.leave();
        await vi.advanceTimersByTimeAsync(1);
        expect(h.publish).not.toHaveBeenCalled();
        expect(h.archive).not.toHaveBeenCalled();
        if (timeout) await vi.advanceTimersByTimeAsync(3000);
        else final.resolve();
        await leaving;
        expect(h.archive).toHaveBeenCalledOnce();
        expect(h.service.snapshot().transcriptError).toBe(
          timeout
            ? "An agent transcript did not finish before hangup."
            : undefined,
        );
      } finally {
        final.resolve();
        vi.useRealTimers();
        await h.dispose();
      }
    },
  );
  it("keeps the transcript card on the end event without cached room details", async () => {
    const h = await connected();
    const card = "c".repeat(64);
    const creation = signed(viewerKey, {
      kind: 9007,
      content: "",
      tags: [
        ["h", room],
        ["visibility", "private"],
        ["channel_type", "stream"],
        ["about", huddleDescription(destination.channelId)],
        ["t", "huddle:transcripts"],
        ["t", `huddle:root:0:${card.slice(0, 32)}`],
        ["t", `huddle:root:1:${card.slice(32)}`],
        ["t", `huddle:card:0:${card.slice(0, 32)}`],
        ["t", `huddle:card:1:${card.slice(32)}`],
      ],
    });
    h.snapshotRead.mockImplementationOnce(async (filters) => [
      ...records(),
      ...(filters.some(
        (filter) =>
          filter.kinds?.includes(9007) &&
          filter.authors?.includes(destination.viewer) &&
          filter["#h"]?.includes(room),
      )
        ? [creation]
        : []),
    ]);
    try {
      await h.service.leave();
      expect(h.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 48103,
          content: JSON.stringify({
            ephemeral_channel_id: room,
            transcripts_in_origin: true,
            card_id: card,
          }),
        }),
        expect.anything(),
      );
    } finally {
      await h.dispose();
    }
  });
  it.each([
    "second device",
    "another human",
    "unknown peer",
    "missing roster",
    "different creator",
  ])("keeps the Huddle open for %s", async (reason) => {
    const h = await connected();
    if (reason === "second device")
      h.receive({
        type: "participants",
        participants: [destination.viewer, destination.viewer, botKey.pubkey],
      });
    if (reason === "another human") {
      const human = keypair().pubkey;
      h.snapshotRead
        .mockResolvedValueOnce(records([["p", human, "", "member"]]))
        .mockResolvedValue([]);
      h.receive({
        type: "participants",
        participants: [destination.viewer, botKey.pubkey, human],
      });
    }
    if (reason === "unknown peer")
      h.receive({
        type: "participants",
        participants: [destination.viewer, keypair().pubkey],
      });
    if (reason === "missing roster") h.snapshotRead.mockResolvedValue([]);
    if (reason === "different creator")
      h.snapshotRead.mockResolvedValue([
        signed(relayKey, {
          kind: 39000,
          content: "",
          tags: [
            ["d", room],
            ["P", botKey.pubkey],
          ],
        }),
        records()[1],
      ]);
    await h.service.leave();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.archive).not.toHaveBeenCalled();
    await h.dispose();
  });

  it.each([
    "departed human",
    "legacy agent",
    "untrusted claim",
    "failed lookup",
  ])(
    "classifies audio attendance while retaining history: %s",
    async (scenario) => {
      const h = await connected();
      const other = keypair();
      const base = records([["p", other.pubkey, "", "member"]]);
      h.snapshotRead.mockResolvedValueOnce(base);
      // Both identities remain members. Only a live audio seat affects hangup.
      h.receive({
        type: "participants",
        participants: [destination.viewer, botKey.pubkey, other.pubkey],
      });
      if (scenario === "departed human")
        h.receive({
          type: "participants",
          participants: [destination.viewer, botKey.pubkey],
        });
      else if (scenario === "failed lookup")
        h.snapshotRead.mockRejectedValueOnce(
          new Error("Agent lookup unavailable"),
        );
      else
        h.snapshotRead.mockResolvedValueOnce([
          signed(scenario === "legacy agent" ? viewerKey : other, {
            kind: 30177,
            content: "{}",
            tags: [["d", other.pubkey]],
          }),
        ]);
      await h.service.leave();
      const ended =
        scenario === "departed human" || scenario === "legacy agent";
      expect(h.publish).toHaveBeenCalledTimes(ended ? 1 : 0);
      expect(h.archive).toHaveBeenCalledTimes(ended ? 1 : 0);
      if (ended)
        expect(h.archive).toHaveBeenCalledWith(
          "archive",
          room,
          expect.any(AbortSignal),
          expect.any(Function),
        );
      if (scenario !== "departed human")
        expect(h.snapshotRead).toHaveBeenNthCalledWith(
          2,
          [
            {
              kinds: [30177],
              authors: [destination.viewer],
              "#d": [other.pubkey],
              limit: 1,
              consistency: "strong",
            },
          ],
          { signal: expect.any(AbortSignal) },
        );
      await h.dispose();
    },
  );
  it("does not end after switching communities during the fresh read", async () => {
    const h = await connected();
    const gate = deferred<ReturnType<typeof records>>();
    const started = deferred<void>();
    h.snapshotRead.mockImplementation(() => {
      started.resolve();
      return gate.promise;
    });
    const leaving = h.service.leave();
    await started.promise;
    h.replace();
    gate.resolve(records());
    await leaving;
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.archive).not.toHaveBeenCalled();
    await h.dispose();
  });
  it.each(["remote end", "audio error", "dispose"])(
    "does not finalize on %s",
    async (reason) => {
      const h = await connected();
      if (reason === "remote end") h.receive({ type: "ended", error: null });
      if (reason === "audio error") await h.service.leave("Audio disconnected");
      if (reason === "dispose") await h.service.dispose();
      await h.service.leave();
      expect(h.snapshotRead).not.toHaveBeenCalled();
      expect(h.publish).not.toHaveBeenCalled();
      await h.dispose();
    },
  );
  it("retains the room when its fresh roster cannot be read", async () => {
    const h = await connected();
    h.snapshotRead.mockRejectedValue(new Error("Roster unavailable"));
    await h.service.leave();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.archive).not.toHaveBeenCalled();
    expect(h.service.snapshot().error).toBe("Roster unavailable");
    await h.dispose();
  });
  it.each([true, false])(
    "confirms concurrent relay archive: %s",
    async (archived) => {
      const h = await connected();
      h.archive.mockImplementation(async () => {
        h.snapshotRead.mockResolvedValue([
          signed(relayKey, {
            kind: 39000,
            content: "",
            tags: [
              ["d", room],
              ["archived", String(archived)],
            ],
          }),
        ]);
        throw new Error("This action is no longer permitted");
      });
      await h.service.leave();
      expect(h.publish).toHaveBeenCalledTimes(1);
      expect(h.snapshotRead).toHaveBeenCalledTimes(2);
      expect(h.service.snapshot().phase).toBe(archived ? "idle" : "error");
      await h.dispose();
    },
  );
  it("does not report successful ending when archive times out", async () => {
    const h = await connected();
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    h.archive.mockImplementation(async () => {
      deadline.abort();
      throw new Error("Archive timed out");
    });
    try {
      await h.service.leave();
      expect(h.service.snapshot().error).toBe("Archive timed out");
      expect(h.snapshotRead).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
      await h.dispose();
    }
  });
});

function remoteSpeech(available = true) {
  let options: ListenOptions | undefined;
  const commit = vi.fn();
  const listen = vi.fn((next: ListenOptions) => {
    options = next;
    if (available) next.onState?.("listening");
    else next.onError?.("unavailable", "Choose a speech provider in Settings.");
    return {
      commit,
      stop: () => next.onState?.("idle"),
      cancel() {},
    };
  });
  const service: Speech = {
    backend: () => (available ? "example/remote" : undefined),
    status: () => (available ? "ready" : "unavailable"),
    subscribe: () => () => {},
    registerProvider: () => () => {},
    retireProvider() {},
    listen,
  };
  return {
    service,
    listen,
    commit,
    finish: () =>
      options?.continuous?.onItem("utterance", { final: "spoken words" }),
  };
}

it.each(["failed", "timed out"])(
  "warns after hangup when final microphone transcription %s",
  async (failure) => {
    const room = "00000000-0000-4000-8000-000000000002";
    const transcript = { channelId: destination.channelId };
    const provider = remoteSpeech();
    provider.listen.mockImplementation((options) => {
      options.onState?.("listening");
      return {
        commit: provider.commit,
        stop() {
          if (failure === "timed out") return;
          options.continuous?.onItem("utterance", { final: "Last words" });
          options.onState?.("idle");
        },
        cancel() {},
      };
    });
    const h = harness(
      [
        {
          id: destination.channelId,
          name: "Design",
          members: [destination.viewer],
        },
        {
          id: room,
          name: "Huddle",
          huddle: true,
          parentChannelId: destination.channelId,
          huddleTranscript: transcript,
          members: [destination.viewer, botKey.pubkey],
        },
      ],
      undefined,
      provider.service,
    );
    try {
      await h.service.join(destination, room, {
        mode: "origin",
        destination: transcript,
      });
      h.receive({
        type: "connected",
        room,
        participants: [destination.viewer],
      });
      await vi.waitFor(() => expect(provider.listen).toHaveBeenCalledOnce());
      h.publish.mockRejectedValueOnce(
        new PublishRejected("Final transcript was rejected"),
      );
      vi.useFakeTimers();
      const leaving = h.service.leave();
      await vi.advanceTimersByTimeAsync(3000);
      await leaving;
      expect(h.bridge.close).toHaveBeenCalledOnce();
      expect(h.publish).toHaveBeenCalledTimes(failure === "failed" ? 1 : 0);
      expect(h.service.snapshot()).toMatchObject({
        phase: "idle",
        transcriptError: expect.any(String),
      });
      h.service.dismissTranscriptError();
      expect(h.service.snapshot().transcriptError).toBeUndefined();
    } finally {
      vi.useRealTimers();
      await h.dispose();
    }
  },
);

it.each([
  [undefined, undefined],
  ["a".repeat(64), undefined],
  ["a".repeat(64), "b".repeat(64)],
  ["b".repeat(64), "b".repeat(64)],
])(
  "rejoins transcript thread %s with reply parent %s and posts one remote transcript",
  async (root, parentId) => {
    const room = "00000000-0000-4000-8000-000000000002";
    const transcript = {
      channelId: destination.channelId,
      ...(root && { root }),
      ...(parentId && { parentId }),
    };
    const speechProvider = remoteSpeech();
    const h = harness(
      [
        {
          id: destination.channelId,
          name: "Design",
          members: [destination.viewer],
        },
        {
          id: room,
          name: "Huddle",
          huddle: true,
          parentChannelId: destination.channelId,
          huddleTranscript: transcript,
          members: [destination.viewer, botKey.pubkey],
        },
      ],
      undefined,
      speechProvider.service,
    );
    try {
      await h.service.join(destination, room, {
        mode: "origin",
        destination: transcript,
      });
      h.receive({
        type: "connected",
        room,
        participants: [destination.viewer, botKey.pubkey],
      });
      await vi.waitFor(() =>
        expect(h.service.snapshot().transcriptDestination).toEqual(transcript),
      );
      const speech = new Array<number>(960).fill(0.05);
      const silence = new Array<number>(960).fill(0);
      for (let i = 0; i < 10; i++) h.send(speech);
      h.reconnect();
      expect(h.service.snapshot().phase).toBe("connected");
      for (let i = 0; i < 35; i++) h.send(silence);
      expect(speechProvider.commit).toHaveBeenCalledOnce();
      speechProvider.finish();
      await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
      const event = h.publish.mock.calls[0]?.[0];
      expect(event).toMatchObject({ kind: 9, content: "spoken words" });
      expect(
        event?.tags.filter(
          ([key]) =>
            key === "h" || key === "e" || key === "buzz:message-source",
        ),
      ).toEqual([
        ["h", destination.channelId],
        ["buzz:message-source", "huddle-transcript"],
        ...(root && parentId && root !== parentId
          ? [["e", root, "", "root"]]
          : []),
        ...(parentId || root ? [["e", parentId ?? root, "", "reply"]] : []),
      ]);
      h.service.mute();
      for (let i = 0; i < 10; i++) h.send(speech);
      for (let i = 0; i < 35; i++) h.send(silence);
      expect(speechProvider.commit).toHaveBeenCalledOnce();
    } finally {
      h.service.setRouting("agentCrossTalk", true);
      await h.dispose();
    }
  },
);

it("starts and stops only local transcription while the Huddle stays connected", async () => {
  const room = "00000000-0000-4000-8000-000000000002";
  const provider = remoteSpeech();
  const h = harness(
    [
      {
        id: destination.channelId,
        name: "Design",
        members: [destination.viewer],
      },
      {
        id: room,
        name: "Huddle",
        huddle: true,
        parentChannelId: destination.channelId,
        huddleTranscript: { channelId: destination.channelId },
        members: [destination.viewer],
      },
    ],
    undefined,
    provider.service,
  );
  try {
    await h.service.join(destination, room);
    h.receive({ type: "connected", room, participants: [destination.viewer] });
    await vi.waitFor(() =>
      expect(h.service.snapshot().transcriptionAvailable).toBe(true),
    );
    expect(h.service.snapshot().transcriptionEnabled).toBe(false);
    h.service.setTranscription(true);
    const consent = h.service.transcriptionSignal(
      h.service.snapshot().id ?? "",
    );
    expect(consent?.aborted).toBe(false);
    expect(provider.listen).toHaveBeenCalledOnce();
    h.service.setTranscription(false);
    expect(consent?.aborted).toBe(true);
    provider.finish();
    expect(h.publish).not.toHaveBeenCalled();
    h.service.setTranscription(true);
    provider.finish();
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
    expect(h.service.snapshot()).toMatchObject({
      phase: "connected",
      transcriptionEnabled: true,
      muted: false,
    });
  } finally {
    await h.dispose();
  }
});

it.each([
  "room",
  "off",
  "unavailable",
  "no consent",
  "changed destination",
] as const)(
  "applies the persisted %s transcription choice when joining",
  async (mode) => {
    const room = "00000000-0000-4000-8000-000000000002";
    const origin = { channelId: destination.channelId, root: "a".repeat(64) };
    const speechProvider = remoteSpeech(mode !== "unavailable");
    const h = harness(
      [
        {
          id: destination.channelId,
          name: "Design",
          members: [destination.viewer],
        },
        {
          id: room,
          name: "Huddle",
          huddle: true,
          parentChannelId: destination.channelId,
          huddleTranscript: origin,
          ...((mode === "off" ||
            mode === "room" ||
            mode === "changed destination") && {
            huddleTranscription: mode === "off" ? "off" : "room",
          }),
          members: [destination.viewer],
        },
      ],
      undefined,
      speechProvider.service,
    );
    try {
      await h.service.join(
        destination,
        room,
        mode === "no consent" || mode === "off"
          ? undefined
          : {
              mode: mode === "room" ? "room" : "origin",
              destination: mode === "room" ? { channelId: room } : origin,
            },
      );
      h.receive({
        type: "connected",
        room,
        participants: [destination.viewer],
      });
      await vi.waitFor(() =>
        expect(h.service.snapshot().transcriptDestination).toEqual(origin),
      );
      for (let i = 0; i < 10; i++) h.send(new Array<number>(960).fill(0.05));
      for (let i = 0; i < 35; i++) h.send(new Array<number>(960).fill(0));
      if (mode === "room") {
        speechProvider.finish();
        await vi.waitFor(() =>
          expect(h.publish).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              kind: 9,
              content: "spoken words",
              tags: expect.arrayContaining([
                ["h", room],
                ["buzz:message-source", "huddle-transcript"],
              ]),
            }),
            expect.anything(),
          ),
        );
      } else {
        if (mode !== "unavailable")
          expect(speechProvider.listen).not.toHaveBeenCalled();
        else
          expect(h.service.snapshot()).toMatchObject({
            phase: "connected",
            transcriptError: "Choose a speech provider in Settings.",
          });
        expect(h.publish).not.toHaveBeenCalled();
      }
    } finally {
      await h.dispose();
    }
  },
);

it("reports a failed transcription room lookup and starts transcription when metadata recovers", async () => {
  const room = "00000000-0000-4000-8000-000000000002";
  const origin = { channelId: destination.channelId };
  const channels: ChannelSummary[] = [
    {
      id: destination.channelId,
      name: "Design",
      members: [destination.viewer],
    },
    {
      id: room,
      name: "Huddle",
      huddle: true,
      parentChannelId: destination.channelId,
      huddleTranscript: origin,
      members: [destination.viewer],
    },
  ];
  const speech = remoteSpeech();
  const h = harness(channels, undefined, speech.service);
  const session = h.relay.snapshot().session;
  vi.spyOn(session.channels, "resolve").mockRejectedValueOnce(
    new Error("Room lookup timed out"),
  );
  try {
    await h.service.start({ ...destination, transcription: "origin" });
    h.receive({ type: "connected", room, participants: [destination.viewer] });
    await vi.waitFor(() =>
      expect(h.service.snapshot()).toMatchObject({
        phase: "connected",
        transcriptError: expect.stringContaining("Room lookup timed out"),
      }),
    );
    expect(speech.listen).not.toHaveBeenCalled();
    h.access(channels);
    await vi.waitFor(() => {
      expect(h.service.snapshot().transcriptDestination).toEqual(origin);
      expect(h.service.snapshot().transcriptError).toBeUndefined();
    });
    for (let i = 0; i < 10; i++) h.send(new Array<number>(960).fill(0.05));
    for (let i = 0; i < 35; i++) h.send(new Array<number>(960).fill(0));
    speech.finish();
    await vi.waitFor(() => expect(h.publish).toHaveBeenCalledOnce());
  } finally {
    await h.dispose();
  }
});
