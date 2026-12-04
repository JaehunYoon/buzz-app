import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { PublishRejected } from "../relay/outbox";
import { attentionD, revision } from "./attention-relay";
import type { AttentionValue } from "./attention";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eventDto, type ReadFilter, type RelayEvent } from "../relay/events";
import { message, signed } from "../relay/testing";
import type { AgentStore } from "./state";
import { memoryStorage } from "./test-fakes";
import {
  bot,
  channel,
  event,
  lobby,
  viewer,
  attested,
  cleanUp,
  resetMocks,
} from "./service-testing";
import {
  author,
  chat,
  echo,
  handleOf,
  heard,
  nowSeconds,
  ownerMessage,
  posted,
  settle,
  setup,
  turns,
} from "./service-setup-testing";

// The service's module mocks, over the fakes `service-testing` keeps.
vi.mock("../relay/events", async (original) =>
  (await import("./service-testing")).mockedEvents(
    await original<typeof import("../relay/events")>(),
  ),
);
vi.mock("../solo/default-agent", async (original) => ({
  ...(await original<typeof import("../solo/default-agent")>()),
  clearDeletedDefaultAgent: vi.fn(async () => false),
  forgetDefaultAgent: vi.fn(),
}));
vi.mock("./community-config", async (original) =>
  (await import("./service-testing")).mockedCommunityConfig(
    await original<typeof import("./community-config")>(),
  ),
);
vi.mock("./relay-removal", async (original) =>
  (await import("./service-testing")).mockedRelayRemoval(
    await original<typeof import("./relay-removal")>(),
  ),
);
vi.mock("./agent-share", async () => ({
  unshare: (await import("./service-testing")).records.unshare,
}));
vi.mock("./owner-attestation", async (original) =>
  (await import("./service-testing")).mockedOwnerAttestation(
    await original<typeof import("./owner-attestation")>(),
  ),
);

beforeEach(resetMocks);
afterEach(cleanUp);

/** An agent whose attention is on the relay: its record says so, and the
 * community holds its attention channel, with the records `seed` puts there. */
async function relayAttentionSetup(
  options: {
    synced?: boolean;
    enabled?: boolean;
    /** Continues the device record and progress saved there, its attention
     * now on the relay. */
    storage?: AgentStore;
    history?: RelayEvent[];
    /** The record's attention here, on this device. */
    device?: Record<string, unknown>;
    /** The relay does not advertise NIP-AR sync. */
    noSync?: boolean;
    /** The relay's NIP-AR sync limit; 4,096 by default. */
    maxEvents?: number;
    /** This device has no record of the agent yet, as for a membership
     * another device made. */
    unsaved?: boolean;
  } = {},
) {
  const relayKey = generateSecretKey();
  const writerKey = generateSecretKey();
  const home = "5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
  const heads = new Map<string, RelayEvent>();
  const views = new Set<() => void>();
  let synced = options.synced ?? true;
  let resynced = false;
  const tag = (event: Pick<RelayEvent, "tags">, name: string) =>
    event.tags.find((t) => t[0] === name)?.[1];
  const current = () =>
    [...heads.values()].filter((event) => tag(event, "op") !== "delete");
  /** NIP-AR's prev rule; throws a typed refusal on a stale revision. */
  const accept = (event: RelayEvent) => {
    const d = tag(event, "d") ?? "";
    const head = heads.get(d);
    const stale =
      tag(event, "op") === "create" ? !!head : tag(event, "prev") !== head?.id;
    if (stale) throw new Error("conflict: stale prev");
    heads.set(d, event);
    for (const listener of views) listener();
  };
  const signedBy = (key: Uint8Array) => (template: object) =>
    finalizeEvent(
      { created_at: Math.floor(Date.now() / 1000), ...template } as never,
      key,
    ) as RelayEvent;
  const asAgent = signedBy(writerKey);
  // Its owner's attention channel (NIP-AP). The agent is a member once its
  // attention is there; before that, its owner adds it only after a move.
  let members = options.device ? [viewer] : [viewer, bot];
  /** Roles other than the default `member` (the owner's is `owner`). */
  const roles: Record<string, string> = {};
  const changes: { pubkey: string; role: string }[] = [];
  let added: object | undefined;
  let status = "confirmed";
  let uncertain = false;
  attested.set(bot, viewer);
  const followers = new Set<(events: readonly RelayEvent[]) => void>();
  const ownerWrites: RelayEvent[] = [];
  const storage = options.storage ?? (memoryStorage() as AgentStore);
  const saved = await storage.get(`buzz.agent.v1:${bot}`);
  if (!options.unsaved)
    await storage.set(
      `buzz.agent.v1:${bot}`,
      JSON.stringify({
        ...(saved
          ? JSON.parse(saved)
          : {
              pubkey: bot,
              attention: options.device ?? {},
              config: { reply: "ok" },
            }),
        ...(!options.device && { attentionStorage: "relay" }),
        ...(options.enabled && { attentionEnabled: true }),
      }),
    );
  const f = await setup({
    storage,
    ...(options.history && { history: options.history }),
    identities: [
      {
        pubkey: bot,
        relay: "wss://relay.example.test",
        owner: viewer,
        type: "example/echo",
        name: "Echo",
        deleted: false,
      },
    ],
    extend: ({ session, native }) => {
      Object.assign(session, {
        relayAuthor: getPublicKey(relayKey),
        snapshotRead: async ([filter]: readonly ReadFilter[]) => {
          // The agent's profile, which carries its owner's NIP-OA proof.
          if (filter?.kinds?.includes(0))
            return [
              {
                ...event("profile", { pubkey: bot }),
                kind: 0,
                tags: [["auth", viewer, "", "f".repeat(128)]],
              },
            ];
          const head = heads.get(filter?.["#d"]?.[0] ?? "");
          return head ? [head] : [];
        },
        memberAdministration: {
          refresh: async () => {},
          snapshot: () => ({
            status: "ready",
            authority: {
              roles: Object.fromEntries(
                members.map((key) => [
                  key,
                  key === viewer ? "owner" : (roles[key] ?? "member"),
                ]),
              ),
            },
            ...(added && { operation: { change: added, status } }),
          }),
          run: async (
            _channel: string,
            change: { pubkey: string; role: string },
          ) => {
            changes.push(change);
            added = change;
            // A change whose result the relay did not confirm: not applied.
            status = uncertain ? "uncertain" : "confirmed";
            if (uncertain) {
              uncertain = false;
              return;
            }
            members =
              change.role === "remove"
                ? members.filter((key) => key !== change.pubkey)
                : [...members, change.pubkey];
          },
        },
        configArtifactWriter: {
          kinds: [45010],
          sign: async (template: object) =>
            signedBy(generateSecretKey())(template),
          publish: async (event: RelayEvent) => {
            ownerWrites.push(event);
            try {
              accept(event);
            } catch (error) {
              // The relay's refusal text, as NIP-01 sends it.
              throw new PublishRejected(
                "conflict",
                error instanceof Error ? error.message : String(error),
              );
            }
          },
        },
        artifactSync: !options.noSync,
        artifactSyncMaxEvents: options.maxEvents ?? 4096,
        artifacts: {
          follow(
            _channels: readonly string[],
            listener: (events: readonly RelayEvent[]) => void,
          ) {
            followers.add(listener);
            return () => followers.delete(listener);
          },
          sync: () => {
            const listeners = new Set<() => void>();
            const notify = () => {
              for (const listener of listeners) listener();
            };
            views.add(notify);
            return {
              snapshot: () =>
                resynced
                  ? {
                      status: "stale",
                      events: [],
                      error: "resync: channel access changed",
                    }
                  : synced
                    ? { status: "live", events: current() }
                    : { status: "loading", events: [] },
              subscribe(listener: () => void) {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
              dispose: () => views.delete(notify),
            };
          },
        },
      });
      Object.assign(session.channels, {
        findLabeled: vi.fn(async () => [
          {
            id: home,
            name: "Attention",
            channelType: "system",
            visibility: "private",
            creator: viewer,
            labels: ["agent-attention", bot],
            members,
          },
        ]),
      });
      native.publish.mockImplementation(async (_, template) => {
        const event = asAgent(template);
        if (template.kind === 45010)
          try {
            accept(event);
          } catch (error) {
            throw new Error(
              `The community refused the agent event: ${(error as Error).message}`,
            );
          }
        return event;
      });
    },
  });
  /** Puts a record there as another writer would, which the live sync shows. */
  const seed = async (slug: string, value: AttentionValue | null) => {
    const d = await attentionD(home, slug);
    const head = heads.get(d);
    accept(
      asAgent(
        revision({
          channel: home,
          d,
          slug,
          op: value === null ? "delete" : head ? "update" : "create",
          prev: head?.id,
          value: value ?? undefined,
        }),
      ),
    );
  };
  return {
    ...f,
    home,
    heads,
    ownerWrites,
    seed,
    /** Changes the channel's roster, as its live metadata shows. */
    members(next: string[]) {
      members = next;
      for (const follower of [...followers])
        follower([{ kind: 39002, tags: [["d", home]] } as RelayEvent]);
    },
    /** Who the attention channel's roster has now. */
    roster: () => members,
    /** Each roster change its owner's client made, in order. */
    changes: () => changes.map(({ pubkey, role }) => ({ pubkey, role })),
    /** Gives `pubkey` this role in the channel, without telling anyone. */
    role(pubkey: string, role: string) {
      roles[pubkey] = role;
      if (!members.includes(pubkey)) members = [...members, pubkey];
    },
    /** The next roster change's result is unknown, and it did not apply. */
    uncertain() {
      uncertain = true;
    },
    finds: () =>
      (f.session.channels.findLabeled as ReturnType<typeof vi.fn>).mock.calls
        .length,
    /** Lets the first sync reach EOSE. */
    sync() {
      synced = true;
      for (const listener of views) listener();
    },
    /** The open sync closes with an access-change resync. */
    resync() {
      resynced = true;
      for (const listener of [...views]) listener();
      resynced = false;
    },
    /** The next sync loads again, as a new session's does until EOSE. */
    unsync() {
      synced = false;
    },
    /** Changes a record without the live sync telling anyone. */
    async behind(slug: string, value: AttentionValue | null) {
      const d = await attentionD(home, slug);
      const head = heads.get(d);
      heads.set(
        d,
        asAgent(
          revision({
            channel: home,
            d,
            slug,
            op: value === null ? "delete" : head ? "update" : "create",
            prev: head?.id,
            value: value ?? undefined,
          }),
        ),
      );
    },
    agentWrites: () =>
      f.native.publish.mock.calls
        .map(([, template]) => template)
        .filter((template) => template.kind === 45010),
  };
}

it("keeps a relay agent's source completion when the relay refuses its removal", async () => {
  const root = "e".repeat(64);
  const f = await relayAttentionSetup({ enabled: true });
  f.native.query.mockResolvedValue([event(root, { tags: [["h", channel]] })]);
  await f.seed("interest/pr", { type: "interest", instructions: "Report" });
  await f.seed("watch/pr", {
    type: "source",
    provider: "example/command",
    enabled: true,
    interest_id: "pr",
    channel,
    root,
    config: { command: ["check"] },
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/pr"]).toBeDefined(),
  );
  // The agent may not write there now, as a guest or in an archived channel.
  const publish = f.native.publish.getMockImplementation();
  f.native.publish.mockImplementation(async (member, template) => {
    if (template.kind === 45010)
      throw new Error(
        "The community refused the agent event: restricted: guest",
      );
    return publish?.(member, template) as never;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let runs = 0;
  f.plugin.agents.addAttentionSource({
    id: "command",
    run: async () => {
      runs++;
    },
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.sourceRuns?.["watch/pr"]).toBeDefined(),
  );
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      "Attention source completion was not saved",
      expect.anything(),
    ),
  );
  warn.mockRestore();
  // Still on the relay, and completed here: the producer does not run again.
  expect(f.service.find(bot)?.attention["watch/pr"]).toBeDefined();
  await settle();
  expect(runs).toBe(1);
});

it("runs nothing from a relay agent removed from its attention channel", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  f.members([viewer]);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBe(
      "This agent is not a member of its attention channel",
    ),
  );
  // Nothing runs, and nothing waits for a set either.
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  expect(f.service.find(bot)?.attentionPending).toBeUndefined();
});

it("waits for a new set after a relay resync, then runs again", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  f.unsync();
  f.resync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionPending).toBe(true),
  );
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  f.sync();
  // Find runs again after the first resync wait: half a second to a second.
  await vi.waitFor(
    () => expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    { timeout: 3_000 },
  );
  expect(f.finds()).toBe(2);
});

it("runs no watch of a relay agent before its first complete set, then mirrors the relay", async () => {
  const f = await relayAttentionSetup({ synced: false });
  await vi.waitFor(() => expect(f.finds()).toBe(1));
  await f.seed("interest/default", {
    type: "interest",
    instructions: "From the relay.",
  });
  await settle();
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  expect(f.service.find(bot)?.attention["interest/default"]?.value).toEqual({
    type: "interest",
    instructions: "From the relay.",
  });
  // A live change from another writer applies; a removal removes it.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Edited.",
  });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "Edited." }),
  );
  await f.seed("interest/default", null);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeUndefined(),
  );
});

it("catches a relay agent's watch up from its saved checkpoint once its first set is read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    vi.setSystemTime((start + 20) * 1000);
    first.recover();
    await settle();
    first.connect(false);
    // Moved to its community while closed; the relay has the same set.
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history, posted("while closed", start + 30)],
    });
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // What it hears live meanwhile waits too.
    f.emit({ events: [event("live", { created_at: start + 61 })] });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    await settle();
    expect(heard(f.run)).toEqual(["while closed", "hello live"]);
    expect(f.service.find(bot)?.attentionPending).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("gives a relay agent an event heard while its set was read that only the new set's watch matches", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    // Here, its watch hears only the owner.
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": { ...chat["watch/chat"], authors: [viewer] },
      },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    first.recover();
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history],
    });
    // Another device widened it to everyone.
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    const widened = message(author, channel, "widened", start + 59);
    f.history.push(eventDto(widened));
    f.emit({ events: [widened], channelId: channel });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["widened"]));
  } finally {
    vi.useRealTimers();
  }
});

it("gives a relay agent a live event after its connect that only the new set's watch matches", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    // Here, its watch hears only the owner.
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": { ...chat["watch/chat"], authors: [viewer] },
      },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    first.recover();
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history],
    });
    // Another device widened it to everyone.
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // After the connect: catch-up reads a live channel only up to it.
    const widened = message(author, channel, "widened", start + 61);
    f.history.push(eventDto(widened));
    f.emit({ events: [widened], channelId: channel });
    // What no watch could take does not wait with it, so does not push it
    // out.
    f.emit({
      events: Array.from({ length: 300 }, (_, index) =>
        signed(author, {
          kind: 1,
          content: `note ${index}`,
          created_at: start + 62,
          tags: [["h", channel]],
        }),
      ),
      channelId: channel,
    });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["widened"]));
  } finally {
    vi.useRealTimers();
  }
});

it("catches up a relay agent's lost mentions while its watches wait for its set", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const start = nowSeconds();
    const f = await relayAttentionSetup({ synced: false });
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // The live subscription lost it; the set is still not read.
    f.history.push(
      ownerMessage(lobby, "lost mention", start + 20, [["p", bot]]),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["lost mention"]));
    expect(turns(f.run)).toEqual(["mention"]);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a failed watch read's backoff while a relay agent's set is read again", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const f = await relayAttentionSetup();
    f.unrouted.add(lobby);
    await f.seed("interest/default", {
      type: "interest",
      instructions: "Be brief.",
    });
    await f.seed("watch/chat", { ...chat["watch/chat"], channels: [lobby] });
    await vi.advanceTimersByTimeAsync(1_000);
    // The set is read before time moves, so the watch's poll is due.
    await vi.waitFor(() => {
      const agent = f.service.find(bot);
      expect(agent?.attentionPending).toBeUndefined();
      expect(agent?.attention["watch/chat"]).toBeDefined();
    });
    const read = vi.mocked(f.session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    const failures: number[] = [];
    read.mockImplementation(async (filters, options) => {
      if (
        filters[0]?.["#h"]?.includes(lobby) &&
        filters[0]?.kinds?.includes(9)
      ) {
        failures.push(Date.now());
        throw new Error("down");
      }
      return original(filters, options);
    });
    await vi.advanceTimersByTimeAsync(35_000);
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    const failure = f.service.snapshot().watchReadFailures?.[0];
    expect(failure).toMatchObject({ consecutiveFailures: 1 });
    // A new session reads the set again before its watches run.
    f.unsync();
    f.connect(false);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    f.sync();
    // Reading the set also waits on real work, such as hashing.
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionPending).toBeUndefined(),
    );
    expect(f.service.snapshot().watchReadFailures).toEqual([failure]);
    const deadline = failure?.retryAt as number;
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(failures).toHaveLength(1);
    // The retry runs on the service's next tick (TIMER_TICK_MS, 5 s).
    await vi.advanceTimersByTimeAsync(5_001);
    await vi.waitFor(() => expect(failures).toHaveLength(2));
    expect(f.service.snapshot().watchReadFailures).toMatchObject([
      { consecutiveFailures: 2 },
    ]);
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
});

it("saves a relay agent's attention tool write on the relay first, as the agent, with prev", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  const head = f.heads.get(
    await attentionD(f.home, "interest/default"),
  ) as RelayEvent;
  const written = await attention.write(
    "interest/default",
    { type: "interest", instructions: "Be briefer." },
    { expected: shown.expected_state },
  );
  expect(written.object).toMatchObject({ instructions: "Be briefer." });
  const [sent] = f.agentWrites();
  expect(sent?.tags).toEqual(
    expect.arrayContaining([
      ["op", "update"],
      ["prev", head.id],
      ["h", f.home],
    ]),
  );
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Be briefer." });
  // A write that would publish nothing publishes nothing.
  const again = await attention.show("interest/default");
  await attention.write(
    "interest/default",
    { type: "interest", instructions: "Be briefer." },
    { expected: again.expected_state },
  );
  expect(f.agentWrites()).toHaveLength(1);
});

it("fails a relay agent's write with conflict when the relay changed, from the fresh read or prev", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  // Another writer changed it, unseen live: the writer's own read finds it.
  await f.behind("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Mine." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(f.agentWrites()).toHaveLength(0);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Theirs." });
  // A change between the read and the revision: the relay refuses prev.
  const fresh = await attention.show("interest/default");
  f.native.publish.mockImplementationOnce(async () => {
    throw new Error(
      "The community refused the agent event: conflict: stale prev",
    );
  });
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Mine." },
      { expected: fresh.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Theirs." });
});

it("checks a relay agent's write against its fresh read, not the mirror", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  // Another device added an Interest the live sync has not shown yet.
  await f.behind("interest/later", {
    type: "interest",
    instructions: "Later.",
  });
  expect(f.service.find(bot)?.attention["interest/later"]).toBeUndefined();
  await attention.write(
    "watch/later",
    { ...chat["watch/chat"], interest_id: "later" },
    { expected: "object-v1:absent" },
  );
  expect(f.agentWrites()).toHaveLength(1);
  expect(f.service.find(bot)?.attention["watch/later"]).toBeDefined();
});

it("checks a relay agent's no-op write against a fresh read", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  await f.behind("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  // The old mirror would show no change and pass the old token.
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Be brief." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(f.agentWrites()).toHaveLength(0);
});

it("signs an owner's Attention edit of a relay agent as the owner, one revision per object", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  await f.service.save(bot, {
    attention: {
      "interest/other": { type: "interest", instructions: "Also." },
    },
  });
  expect(
    f.ownerWrites.map((event) => event.tags.find((t) => t[0] === "op")?.[1]),
  ).toEqual(["create"]);
  expect(f.agentWrites()).toHaveLength(0);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeDefined();
  const timer = {
    type: "timer" as const,
    interest_id: "other",
    prompt: "tick",
    enabled: true,
    interval_secs: 3600,
    armed_at: Math.floor(Date.now() / 1000),
    max_occurrences: 3,
    expires_at: null,
  };
  await f.service.save(bot, { attention: { "watch/t": timer } });
  // Removing an Interest with its watch: the watch goes first.
  await f.service.save(bot, {
    attention: { "interest/other": null, "watch/t": null },
  });
  const sent = f.ownerWrites.map((event) => [
    event.tags.find((t) => t[0] === "op")?.[1],
    event.tags.find((t) => t[0] === "title")?.[1],
  ]);
  expect(sent.slice(2)).toEqual([
    ["delete", undefined],
    ["delete", undefined],
  ]);
  const deleted = await Promise.all(
    ["watch/t", "interest/other"].map((slug) => attentionD(f.home, slug)),
  );
  expect(
    f.ownerWrites
      .slice(2)
      .map((event) => event.tags.find((t) => t[0] === "d")?.[1]),
  ).toEqual(deleted);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
  expect(f.service.find(bot)?.attention["watch/t"]).toBeUndefined();
  // A live set made before those writes does not bring them back.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Edited.",
  });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "Edited." }),
  );
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
});

it("removes a relay agent's spent timer as the agent, with prev, after its last task", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const f = await relayAttentionSetup({ enabled: true });
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await f.seed("watch/once", {
    type: "timer",
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000_000,
    max_occurrences: 1,
    expires_at: null,
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined(),
  );
  const seeded = f.heads.get(await attentionD(f.home, "watch/once"));
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeUndefined(),
  );
  const removal = f.agentWrites().at(-1);
  expect(removal?.tags).toEqual(
    expect.arrayContaining([
      ["op", "delete"],
      ["prev", seeded?.id as string],
    ]),
  );
});

it("removes a spent timer this device created after its last task, before the live view shows it", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const f = await relayAttentionSetup({ enabled: true });
    await f.seed("interest/default", { type: "interest", instructions: "Hi." });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    );
    // The owner's create lands before the live view shows it.
    const writer = (
      f.session as unknown as {
        configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
      }
    ).configArtifactWriter;
    writer.publish = async (event: RelayEvent) => {
      f.ownerWrites.push(event);
      f.heads.set(event.tags.find((t) => t[0] === "d")?.[1] ?? "", event);
    };
    await f.service.save(bot, {
      attention: {
        "watch/once": {
          type: "timer",
          interest_id: "default",
          prompt: "tick",
          enabled: true,
          interval_secs: 30,
          armed_at: 1_000_000,
          max_occurrences: 1,
          expires_at: null,
        },
      },
    });
    const created = f.heads.get(await attentionD(f.home, "watch/once"));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
    // Its task ran from the head this device wrote, so it removes that one.
    await vi.waitFor(() =>
      expect(f.agentWrites().at(-1)?.tags).toEqual(
        expect.arrayContaining([
          ["op", "delete"],
          ["prev", created?.id as string],
        ]),
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("removes a spent timer whose last task ran across the move to the community", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const value = (v: unknown) => ({ value: v, modifiedAt: 1 });
  const f = await relayAttentionSetup({
    enabled: true,
    device: {
      "interest/default": {
        slug: "interest/default",
        ...value({ type: "interest", instructions: "Hi." }),
      },
      "watch/once": {
        slug: "watch/once",
        ...value({
          type: "timer",
          interest_id: "default",
          prompt: "tick",
          enabled: true,
          interval_secs: 60,
          armed_at: 1_000_000,
          max_occurrences: 1,
          expires_at: null,
        }),
      },
    },
  });
  // The task starts while its attention is here; the owner moves it, and
  // a move back is refused meanwhile.
  f.run.mockImplementationOnce(async () => {
    await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
      migrated: true,
    });
    await f.seed("interest/bad", { type: "interest", instructions: "" });
    await expect(f.service.revertAttention(bot)).rejects.toThrow(
      "Fix or remove its unreadable attention",
    );
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  const d = await attentionD(f.home, "watch/once");
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeUndefined(),
  );
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  expect(f.heads.get(d)?.tags).toEqual(
    expect.arrayContaining([["op", "delete"]]),
  );
});

it("keeps a relay agent's timer that its owner saved again during its last task", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const f = await relayAttentionSetup({ enabled: true });
  const timer = {
    type: "timer",
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000_000,
    max_occurrences: 1,
    expires_at: null,
  } as const;
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await f.seed("watch/once", timer);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined(),
  );
  const d = await attentionD(f.home, "watch/once");
  // The same value as a new revision, the owner's new registration, which
  // the live view has not shown (as across a reconnect) when the task runs.
  await f.behind("watch/once", timer);
  const added = f.heads.get(d);
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(1_000);
  // Barrier: the removal's fresh Find ran, and its change has settled.
  await vi.waitFor(() => expect(f.finds()).toBe(2));
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionEnabled).toBe(true);
    expect(
      (f.service as unknown as { changing: Map<string, number> }).changing.has(
        bot,
      ),
    ).toBe(false);
  });
  // The finished task removes nothing it did not run from.
  expect(f.heads.get(d)?.id).toBe(added?.id);
  expect(
    f
      .agentWrites()
      .some((template) =>
        template.tags?.some(
          ([key, value]) => key === "op" && value === "delete",
        ),
      ),
  ).toBe(false);
  expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined();
});

it("keeps an unreadable Interest while a skipped watch still names it", async () => {
  const f = await relayAttentionSetup();
  const interest = `interest/${(chat["watch/chat"] as { interest_id: string }).interest_id}`;
  // Unreadable, so its watch is skipped too and runs nothing.
  await f.seed(interest, { type: "interest" } as unknown as AttentionValue);
  await f.seed("watch/chat", chat["watch/chat"] as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["watch/chat"]).toBeDefined(),
  );
  // Removing the Interest alone would let the watch run without it.
  await expect(
    f.service.save(bot, { attention: { [interest]: null } }),
  ).rejects.toThrow("Remove or move the watches and timers");
  expect(f.service.find(bot)?.skipped[interest]).toBeDefined();
});

it("refuses an owner write over a record it skipped", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  const d = await attentionD(f.home, "interest/broken");
  const unread = f.heads.get(d);
  // It can't check what it would replace: only a removal may.
  await expect(
    f.service.save(bot, {
      attention: {
        "interest/broken": { type: "interest", instructions: "Mine." },
      },
    }),
  ).rejects.toThrow(/cannot read/);
  expect(f.heads.get(d)?.id).toBe(unread?.id);
  expect(f.ownerWrites).toHaveLength(0);
});

it("refuses Remove unreadable once another writer repaired the record", async () => {
  const f = await relayAttentionSetup();
  // An unreadable record: an Interest with no instructions.
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // Another member repairs it before this device's live view shows that.
  await f.behind("interest/broken", {
    type: "interest",
    instructions: "Fixed.",
  });
  const d = await attentionD(f.home, "interest/broken");
  const repaired = f.heads.get(d);
  // The owner confirmed removing the unreadable record it was shown.
  await expect(
    f.service.save(bot, { attention: { "interest/broken": null } }),
  ).rejects.toThrow();
  expect(f.heads.get(d)?.id).toBe(repaired?.id);
});

it("refuses Remove unreadable when the record was repaired while the removal waited", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // An earlier owner write holds this agent's changes while the relay answers.
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  let release = () => {};
  writer.publish = async (event: RelayEvent) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await publish(event);
  };
  const saving = f.service.save(bot, {
    attention: { "interest/other": { type: "interest", instructions: "Hi." } },
  });
  await settle();
  // The owner confirms removing the unreadable record it was shown; then
  // another member repairs it, and the live view shows that, while the
  // removal waits its turn.
  const removing = f.service.save(bot, {
    attention: { "interest/broken": null },
  });
  removing.catch(() => {});
  await f.seed("interest/broken", {
    type: "interest",
    instructions: "Fixed.",
  });
  const d = await attentionD(f.home, "interest/broken");
  const repaired = f.heads.get(d);
  writer.publish = publish;
  release();
  await saving;
  await expect(removing).rejects.toThrow("changed in its community");
  expect(f.heads.get(d)?.id).toBe(repaired?.id);
});

it("saves an owner write after an unreadable record it did not touch was deleted elsewhere", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // Another member deletes it before this device's live view shows that.
  await f.behind("interest/broken", null);
  await f.service.save(bot, {
    attention: { "interest/other": { type: "interest", instructions: "Hi." } },
  });
  const d = await attentionD(f.home, "interest/other");
  expect(f.heads.get(d)).toBeDefined();
  expect(f.service.find(bot)?.skipped["interest/broken"]).toBeUndefined();
});

it("runs nothing from a relay set dropped while it waited to be applied", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  // An owner write holds this agent's changes while the relay answers.
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  let release = () => {};
  writer.publish = async (event: RelayEvent) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await publish(event);
  };
  const saving = f.service.save(bot, {
    attention: { "watch/chat": chat["watch/chat"] },
  });
  await settle();
  // A new set waits behind it, then access may have changed.
  await f.seed("interest/other", { type: "interest", instructions: "Hey." });
  f.resync();
  await settle();
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  release();
  await saving;
  await settle();
  // The set it dropped stays dropped until Find and a new set verify one.
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
});

it("drops a watch this device created once the relay deleted it, with the channel idle", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const f = await relayAttentionSetup({ enabled: true });
    await f.seed("interest/default", { type: "interest", instructions: "Hi." });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    );
    // The owner's create lands before the live view shows it.
    const writer = (
      f.session as unknown as {
        configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
      }
    ).configArtifactWriter;
    writer.publish = async (event: RelayEvent) => {
      f.ownerWrites.push(event);
      f.heads.set(event.tags.find((t) => t[0] === "d")?.[1] ?? "", event);
    };
    await f.service.save(bot, {
      attention: { "watch/chat": chat["watch/chat"] },
    });
    // Another writer deletes it before this device's live view shows it.
    const d = await attentionD(f.home, "watch/chat");
    const created = f.heads.get(d) as RelayEvent;
    f.heads.set(
      d,
      finalizeEvent(
        {
          created_at: nowSeconds(),
          ...revision({
            channel: f.home,
            d,
            slug: "watch/chat",
            op: "delete",
            prev: created.id,
          }),
        } as never,
        generateSecretKey(),
      ) as RelayEvent,
    );
    // NIP-AR sync rule 3: in scope neither before nor after, so the relay
    // sends this device nothing for it.
    await vi.advanceTimersByTimeAsync(0);
    // Past the minute this device's write is kept for, with no other change.
    await vi.advanceTimersByTimeAsync(61_000);
    expect(f.service.find(bot)?.attention["watch/chat"]).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("moves an agent's attention to its community only when the set comes back the same, and back", async () => {
  const instructions = (text: string) => ({
    slug: "interest/default",
    value: { type: "interest", instructions: text },
    modifiedAt: 1,
  });
  const f = await relayAttentionSetup({
    device: { "interest/default": instructions("Here.") },
  });
  // The community holds another object: they differ, so it stays here.
  await f.seed("interest/there", {
    type: "interest",
    instructions: "# Q3 launch\nThere.",
  });
  const refused = await f.service.migrateAttention(bot);
  expect(refused).toEqual({
    migrated: false,
    // Nothing was written, so the community still lacks this device's.
    different: ["interest/default"],
    extra: ["interest/there"],
    kept: [],
    skipped: [],
    heads: { "interest/there": expect.any(String) },
    // By the name the owner knows it by, for the refusal shown.
    names: { "interest/default": "default", "interest/there": "Q3 launch" },
  });
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  // A refusal writes nothing, so the owner chooses with both sides intact,
  // and the agent is not let in.
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.roster()).toEqual([viewer]);
  await f.seed("interest/there", null);
  const moved = await f.service.migrateAttention(bot);
  expect(moved.migrated).toBe(true);
  expect(f.ownerWrites).toHaveLength(1);
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  // Only with the set written and read back is the agent added.
  expect(f.roster()).toEqual([viewer, bot]);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
  // An edit on the relay shows here, and moving back keeps it.
  await f.seed("interest/default", { type: "interest", instructions: "New." });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "New." }),
  );
  // A move queued behind the one that moved it finds it moved.
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.ownerWrites).toHaveLength(1);
  // A change the live view has not shown yet is read before the move back.
  await f.behind("interest/default", {
    type: "interest",
    instructions: "Newer.",
  });
  await f.service.revertAttention(bot);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Newer." });
  // A later relay change no longer shows here. Moving again is refused
  // until the owner chooses this device's, which is written over it.
  await f.seed("interest/default", { type: "interest", instructions: "Late." });
  const again = await f.service.migrateAttention(bot);
  expect(again).toMatchObject({
    migrated: false,
    different: ["interest/default"],
  });
  await expect(
    f.service.migrateAttention(bot, { prune: again.heads }),
  ).resolves.toMatchObject({ migrated: true });
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Newer." });
});

it("refuses to move attention back until its copy here is current and readable", async () => {
  const f = await relayAttentionSetup({ synced: false });
  await expect(f.service.revertAttention(bot)).rejects.toThrow(
    "Its attention is still loading from its community",
  );
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  await f.seed("interest/bad", { type: "interest", instructions: "" });
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
  await expect(f.service.revertAttention(bot)).rejects.toThrow(
    "Fix or remove its unreadable attention in its community first: interest/bad",
  );
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  await f.seed("interest/bad", null);
  await vi.waitFor(async () => {
    await f.service.revertAttention(bot);
    expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  });
});

it("deletes what only the community holds when a move prunes, watches before their Interest", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await f.seed("interest/there", { type: "interest", instructions: "There." });
  await f.seed("watch/there", { ...chat["watch/chat"], interest_id: "there" });
  // One the relay can't read blocks the move too, until it is pruned.
  await f.seed("interest/bad", {
    type: "interest",
    instructions: "",
  } as AttentionValue);
  const shown = await f.service.migrateAttention(bot);
  expect(shown).toMatchObject({
    extra: ["interest/there", "watch/there"],
    skipped: ["interest/bad"],
  });
  await expect(
    f.service.migrateAttention(bot, {
      prune: shown.heads,
    }),
  ).resolves.toMatchObject({
    migrated: true,
    different: [],
    extra: [],
    skipped: [],
  });
  // The refusal wrote nothing. The prune deletes the watch first, then
  // adds this device's Interest, then deletes the community's Interests.
  const tag = (event: RelayEvent | undefined, name: string) =>
    event?.tags.find((t) => t[0] === name)?.[1];
  expect(f.ownerWrites.map((event) => tag(event, "op"))).toEqual([
    "delete",
    "create",
    "delete",
    "delete",
  ]);
  expect(f.ownerWrites.map((event) => tag(event, "d"))).toEqual([
    await attentionD(f.home, "watch/there"),
    await attentionD(f.home, "interest/default"),
    await attentionD(f.home, "interest/bad"),
    await attentionD(f.home, "interest/there"),
  ]);
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  expect(Object.keys(f.service.find(bot)?.attention ?? {})).toEqual([
    "interest/default",
  ]);
});

it("deletes a community-only watch before the unreadable Interest it names when a prune replaces it", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/bad": {
        slug: "interest/bad",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await f.seed("interest/bad", {
    type: "interest",
    instructions: "",
  } as AttentionValue);
  await f.seed("watch/there", { ...chat["watch/chat"], interest_id: "bad" });
  const shown = await f.service.migrateAttention(bot);
  await expect(
    f.service.migrateAttention(bot, { prune: shown.heads }),
  ).resolves.toMatchObject({ migrated: true });
  // A failure after any write leaves no watch without its Interest.
  const d = (event: RelayEvent) => event.tags.find((t) => t[0] === "d")?.[1];
  expect(f.ownerWrites.slice(0, 2).map(d)).toEqual([
    await attentionD(f.home, "watch/there"),
    await attentionD(f.home, "interest/bad"),
  ]);
});

it("adopts nothing that would leave its community over a limit", async () => {
  const watch = { ...chat["watch/chat"], interest_id: "default" };
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
      "watch/mine": { slug: "watch/mine", value: watch, modifiedAt: 1 },
    },
  });
  await f.seed("interest/default", { type: "interest", instructions: "Here." });
  for (let n = 0; n < 250; n++)
    await f.seed(`watch/w${String(n).padStart(3, "0")}`, watch);
  const shown = await f.service.migrateAttention(bot);
  expect(shown.migrated).toBe(false);
  // Adding this device's watch would put 251 there.
  await expect(
    f.service.migrateAttention(bot, { adopt: shown.heads }),
  ).rejects.toThrow("251 watches in its community, over the limit of 250");
  expect(f.ownerWrites).toHaveLength(0);
});

it("prunes only the objects named, at the heads the owner saw, so one added or changed since stays", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await f.seed("interest/old", { type: "interest", instructions: "Old." });
  const shown = await f.service.migrateAttention(bot);
  expect(shown.extra).toEqual(["interest/old"]);
  // Another writer adds one while the owner confirms.
  await f.seed("interest/new", { type: "interest", instructions: "New." });
  // And another changes one the owner saw.
  await f.seed("interest/old", { type: "interest", instructions: "Edited." });
  await expect(
    f.service.migrateAttention(bot, { prune: shown.heads }),
  ).resolves.toMatchObject({
    migrated: false,
    different: ["interest/default"],
    extra: ["interest/new", "interest/old"],
    skipped: [],
  });
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  const live = [...f.heads.values()].filter(
    (event) => event.tags.find((t) => t[0] === "op")?.[1] !== "delete",
  );
  for (const slug of ["interest/new", "interest/old"]) {
    const d = await attentionD(f.home, slug);
    expect(
      live.some((event) => event.tags.some((t) => t[0] === "d" && t[1] === d)),
    ).toBe(true);
  }
});

it("adopts the community's attention when the owner chooses it, copying there only what it lacks", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
      // Only here: copied, not dropped.
      "interest/new": {
        slug: "interest/new",
        value: { type: "interest", instructions: "New here." },
        modifiedAt: 2,
      },
    },
  });
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  await f.seed("interest/there", { type: "interest", instructions: "There." });
  // A choice is made on a refusal the owner saw; without one it is asked.
  const shown = await f.service.migrateAttention(bot, { adopt: {} });
  expect(shown).toMatchObject({
    migrated: false,
    different: ["interest/default", "interest/new"],
    extra: ["interest/there"],
  });
  expect(f.ownerWrites).toHaveLength(0);
  await expect(
    f.service.migrateAttention(bot, { adopt: shown.heads }),
  ).resolves.toMatchObject({
    migrated: true,
    different: ["interest/default"],
    extra: ["interest/there"],
  });
  // Only the one the community lacks; its own version of the other stays.
  expect(f.ownerWrites).toHaveLength(1);
  const tag = (event: RelayEvent | undefined, name: string) =>
    event?.tags.find((t) => t[0] === name)?.[1];
  expect(tag(f.ownerWrites[0], "d")).toBe(
    await attentionD(f.home, "interest/new"),
  );
  const agent = f.service.find(bot);
  expect(agent?.attentionStorage).toBe("relay");
  expect(Object.keys(agent?.attention ?? {}).sort()).toEqual([
    "interest/default",
    "interest/new",
    "interest/there",
  ]);
  expect(agent?.attention["interest/default"]?.value).toMatchObject({
    instructions: "Theirs.",
  });
});

it("refuses to adopt the community's attention while it holds objects it can't read", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await f.seed("interest/bad", {
    type: "interest",
    instructions: "",
  } as AttentionValue);
  const shown = await f.service.migrateAttention(bot);
  expect(shown).toMatchObject({ migrated: false, skipped: ["interest/bad"] });
  await expect(
    f.service.migrateAttention(bot, { adopt: shown.heads }),
  ).resolves.toMatchObject({ migrated: false, skipped: ["interest/bad"] });
  // Refused before and after the owner chose: nothing is written.
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(Object.keys(f.service.find(bot)?.attention ?? {})).toEqual([
    "interest/default",
  ]);
});

it("never writes a move over a community record it can't read", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  // Another client's form of the same slug, which this build can't read.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "",
  } as AttentionValue);
  const before = [...f.heads.values()].map((event) => event.id);
  const shown = await f.service.migrateAttention(bot);
  expect(shown).toMatchObject({
    migrated: false,
    skipped: ["interest/default"],
  });
  expect(f.ownerWrites).toHaveLength(0);
  expect([...f.heads.values()].map((event) => event.id)).toEqual(before);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  // A choice made on a head that changed since is refused, with nothing
  // written, and asked again.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "",
  } as AttentionValue);
  const again = await f.service.migrateAttention(bot, { prune: shown.heads });
  expect(again).toMatchObject({
    migrated: false,
    skipped: ["interest/default"],
  });
  expect(again.heads["interest/default"]).not.toBe(
    shown.heads["interest/default"],
  );
  expect(f.ownerWrites).toHaveLength(0);
  // At the head the owner saw, it deletes that record and restores this
  // device's value over it.
  await expect(
    f.service.migrateAttention(bot, { prune: again.heads }),
  ).resolves.toMatchObject({ migrated: true, skipped: [] });
  const tag = (event: RelayEvent | undefined, name: string) =>
    event?.tags.find((t) => t[0] === name)?.[1];
  // The ensure flow: its create is refused over the deletion, which it
  // then restores.
  expect(f.ownerWrites.map((event) => tag(event, "op"))).toEqual([
    "delete",
    "create",
    "restore",
  ]);
  expect(f.ownerWrites[0] && tag(f.ownerWrites[0], "prev")).toBe(
    again.heads["interest/default"],
  );
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
});

it("replaces confirmed unreadable records watches first", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
      "watch/chat": {
        slug: "watch/chat",
        value: chat["watch/chat"] as AttentionValue,
        modifiedAt: 1,
      },
    },
  });
  for (const slug of ["interest/default", "watch/chat"])
    await f.seed(slug, {
      type: "interest",
      instructions: "",
    } as AttentionValue);
  const shown = await f.service.migrateAttention(bot);
  expect(shown.skipped).toEqual(["interest/default", "watch/chat"]);
  await expect(
    f.service.migrateAttention(bot, { prune: shown.heads }),
  ).resolves.toMatchObject({ migrated: true, skipped: [] });
  const tag = (event: RelayEvent | undefined, name: string) =>
    event?.tags.find((t) => t[0] === name)?.[1];
  expect(
    f.ownerWrites
      .filter((event) => tag(event, "op") === "delete")
      .map((event) => tag(event, "d")),
  ).toEqual([
    await attentionD(f.home, "watch/chat"),
    await attentionD(f.home, "interest/default"),
  ]);
});

it("creates no attention channel where the relay has no artifact sync", async () => {
  const f = await relayAttentionSetup({
    noSync: true,
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "This community can't store attention",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(
    f.native?.publish.mock.calls.some(([, event]) => event.kind === 9007),
  ).toBe(false);
});

it("refuses to move attention with unreadable objects", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "" },
        modifiedAt: 1,
      },
    },
  });
  // Either choice would replace them unseen, so it is refused too, even
  // with no refusal shown (the community has nothing yet).
  for (const options of [{}, { adopt: {} }, { prune: {} }])
    await expect(f.service.migrateAttention(bot, options)).rejects.toThrow(
      "Fix or remove its unreadable attention first: interest/default",
    );
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.service.find(bot)?.skipped).toHaveProperty("interest/default");
});

it("moves nothing for an agent whose profile proves another owner", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  attested.set(bot, getPublicKey(generateSecretKey()));
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "Not an agent you own",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.changes()).toEqual([]);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("moves the attention of an agent this device has no record of yet", async () => {
  const f = await relayAttentionSetup({ device: {}, unsaved: true });
  await f.seed("interest/there", { type: "interest", instructions: "There." });
  const shown = await f.service.migrateAttention(bot);
  expect(shown).toMatchObject({ migrated: false, extra: ["interest/there"] });
  await expect(
    f.service.migrateAttention(bot, { adopt: shown.heads }),
  ).resolves.toMatchObject({ migrated: true });
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  // Its default record's objects, and the community's.
  expect(Object.keys(f.service.find(bot)?.attention ?? {})).toContain(
    "interest/there",
  );
  expect(f.ownerWrites.length).toBeGreaterThan(0);
});

it("asks again when this device's attention changes after the owner saw a refusal", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await f.seed("interest/default", {
    type: "interest",
    instructions: "There.",
  });
  const shown = await f.service.migrateAttention(bot);
  expect(shown.different).toEqual(["interest/default"]);
  await f.service.save(bot, {
    attention: {
      "interest/default": { type: "interest", instructions: "Edited here." },
    },
  });
  // The choice does not apply to a value the owner did not see.
  await expect(
    f.service.migrateAttention(bot, { adopt: shown.heads }),
  ).resolves.toMatchObject({ migrated: false });
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  // On the refusal that showed the edit, a choice applies.
  await expect(
    f.service.migrateAttention(bot, { prune: shown.heads }),
  ).resolves.toMatchObject({ migrated: true });
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Edited here." });
});

it("keeps attention here when an object it copied is gone from the community's set", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
      "interest/mine": {
        slug: "interest/mine",
        value: { type: "interest", instructions: "Mine." },
        modifiedAt: 1,
      },
    },
  });
  await f.seed("interest/default", {
    type: "interest",
    instructions: "There.",
  });
  const shown = await f.service.migrateAttention(bot);
  // Another writer removes the copy before the set is read back.
  const writer = f.session.configArtifactWriter as unknown as {
    publish(event: RelayEvent): Promise<void>;
  };
  const publish = writer.publish.bind(writer);
  writer.publish = async (event) => {
    await publish(event);
    await f.seed("interest/mine", null);
  };
  await expect(
    f.service.migrateAttention(bot, { adopt: shown.heads }),
  ).resolves.toMatchObject({ migrated: false });
  expect(f.ownerWrites).toHaveLength(1);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer]);
  expect(Object.keys(f.service.find(bot)?.attention ?? {}).sort()).toEqual([
    "interest/default",
    "interest/mine",
  ]);
});

it("applies a choice only to the refusal whose heads it names", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await f.seed("interest/there", { type: "interest", instructions: "There." });
  const shown = await f.service.migrateAttention(bot);
  expect(shown).toMatchObject({ migrated: false, extra: ["interest/there"] });
  // A caller that never showed this refusal can't apply either choice.
  for (const options of [{ prune: {} }, { adopt: {} }])
    await expect(
      f.service.migrateAttention(bot, options),
    ).resolves.toMatchObject({ migrated: false, extra: ["interest/there"] });
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  await expect(
    f.service.migrateAttention(bot, { prune: shown.heads }),
  ).resolves.toMatchObject({ migrated: true });
});

it("keeps attention here until the agent is in its channel, and adds it on the next try", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  f.uncertain();
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "The agent could not join its attention channel",
  );
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer]);
  const written = f.ownerWrites.length;
  expect(written).toBe(1);
  // The set is there already: the next try writes nothing and adds it.
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.ownerWrites).toHaveLength(written);
  expect(f.roster()).toEqual([viewer, bot]);
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
});

it("takes a writing agent out of its channel while the set moves, and keeps a guest a guest", async () => {
  const device = {
    "interest/default": {
      slug: "interest/default",
      value: { type: "interest", instructions: "Here." },
      modifiedAt: 1,
    },
  };
  const f = await relayAttentionSetup({ device });
  // In from an earlier move, which was moved back.
  f.role(bot, "member");
  const writer = f.session.configArtifactWriter as unknown as {
    publish(event: RelayEvent): Promise<void>;
  };
  const publish = writer.publish.bind(writer);
  const during: string[][] = [];
  writer.publish = async (event) => {
    during.push([...f.roster()]);
    await publish(event);
  };
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(during).toEqual([[viewer]]);
  expect(f.changes()).toEqual([
    { pubkey: bot, role: "remove" },
    { pubkey: bot, role: "member" },
  ]);
  // A move that stops puts it back: a runtime reading the channel keeps it.
  const r = await relayAttentionSetup({ device });
  r.role(bot, "member");
  await r.seed("interest/default", {
    type: "interest",
    instructions: "There.",
  });
  await expect(r.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: false,
  });
  expect(r.roster()).toEqual([viewer, bot]);
  expect(r.changes()).toEqual([
    { pubkey: bot, role: "remove" },
    { pubkey: bot, role: "member" },
  ]);
  // It comes back with the role it had.
  const a = await relayAttentionSetup({ device });
  a.role(bot, "admin");
  await a.seed("interest/default", {
    type: "interest",
    instructions: "There.",
  });
  await expect(a.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: false,
  });
  expect(a.changes()).toEqual([
    { pubkey: bot, role: "remove" },
    { pubkey: bot, role: "admin" },
  ]);
  // A guest can't write, so it stays in, and stays a guest.
  const g = await relayAttentionSetup({ device });
  g.role(bot, "guest");
  await expect(g.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(g.changes()).toEqual([]);
  expect(g.service.find(bot)?.attentionStorage).toBe("relay");
});

it("finishes a move to this device's set that keeps an Interest only the community holds", async () => {
  const f = await relayAttentionSetup({
    device: {
      // Its Interest is only in the community's set.
      "watch/chat": {
        slug: "watch/chat",
        value: chat["watch/chat"] as AttentionValue,
        modifiedAt: 1,
      },
    },
  });
  const interest = `interest/${(chat["watch/chat"] as { interest_id: string }).interest_id}`;
  await f.seed(interest, { type: "interest", instructions: "There." });
  await f.seed("interest/other", { type: "interest", instructions: "Other." });
  const shown = await f.service.migrateAttention(bot);
  expect(shown).toMatchObject({
    migrated: false,
    extra: [interest, "interest/other"].sort(),
    kept: [interest],
  });
  await expect(
    f.service.migrateAttention(bot, { prune: shown.heads }),
  ).resolves.toMatchObject({ migrated: true });
  const agent = f.service.find(bot);
  expect(agent?.attentionStorage).toBe("relay");
  expect(Object.keys(agent?.attention ?? {}).sort()).toEqual(
    [interest, "watch/chat"].sort(),
  );
});

it("moves without asking when the only Interest the community adds is one a watch here names", async () => {
  const f = await relayAttentionSetup({
    device: {
      "watch/chat": {
        slug: "watch/chat",
        value: chat["watch/chat"] as AttentionValue,
        modifiedAt: 1,
      },
    },
  });
  const interest = `interest/${(chat["watch/chat"] as { interest_id: string }).interest_id}`;
  await f.seed(interest, { type: "interest", instructions: "There." });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
    kept: [interest],
  });
  expect(f.service.find(bot)?.attention[interest]?.value).toMatchObject({
    instructions: "There.",
  });
});

it("runs the set it read back at the switch, with no wait for the agent's first sync", async () => {
  const f = await relayAttentionSetup({
    enabled: true,
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
      "watch/chat": {
        slug: "watch/chat",
        value: chat["watch/chat"] as AttentionValue,
        modifiedAt: 1,
      },
    },
  });
  // The move's two reads complete; the runtime's own sync after the switch
  // is still loading.
  const artifacts = f.session.artifacts as { sync(filter: unknown): unknown };
  const sync = artifacts.sync.bind(artifacts);
  let reads = 0;
  artifacts.sync = (filter) => {
    if (++reads === 3) f.unsync();
    return sync(filter);
  };
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  await vi.waitFor(() => expect(reads).toBe(3));
  const agent = f.service.find(bot);
  expect(agent?.attentionStorage).toBe("relay");
  expect(agent?.attentionProblem).toBeUndefined();
  expect(agent?.attentionPending).not.toBe(true);
  // A watched event at the switch runs at once, not after that sync.
  const switched = message(author, channel, "at the switch", nowSeconds());
  f.history.push(eventDto(switched));
  f.emit({ events: [switched], channelId: channel });
  await vi.waitFor(() => expect(heard(f.run)).toEqual(["at the switch"]));
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
});

const deviceHere = () => ({
  "interest/default": {
    slug: "interest/default",
    value: { type: "interest", instructions: "Here." },
    modifiedAt: 1,
  },
});
/** After this device's first write lands, `after` runs as another writer. */
const afterFirstWrite = (
  f: Awaited<ReturnType<typeof relayAttentionSetup>>,
  after: () => Promise<void>,
) => {
  const writer = f.session.configArtifactWriter as unknown as {
    publish(event: RelayEvent): Promise<void>;
  };
  const publish = writer.publish.bind(writer);
  let done = false;
  writer.publish = async (event) => {
    await publish(event);
    if (!done) {
      done = true;
      await after();
    }
  };
};

it("keeps attention here when another writer changes a copied object before the read-back", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  afterFirstWrite(f, () =>
    f.seed("interest/default", { type: "interest", instructions: "Theirs." }),
  );
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: false,
    different: ["interest/default"],
  });
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer]);
});

it("keeps attention here when the read-back holds an object this device lacks", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  afterFirstWrite(f, () =>
    f.seed("interest/added", { type: "interest", instructions: "Added." }),
  );
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: false,
    extra: ["interest/added"],
  });
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer]);
});

it("keeps attention here when the read-back holds a record it can't read", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  afterFirstWrite(f, () =>
    f.seed("interest/bad", {
      type: "interest",
      instructions: "",
    } as AttentionValue),
  );
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: false,
    skipped: ["interest/bad"],
  });
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("adopting keeps attention here when the read-back holds a record it can't read", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  await f.seed("interest/there", { type: "interest", instructions: "There." });
  const shown = await f.service.migrateAttention(bot);
  afterFirstWrite(f, () =>
    f.seed("interest/bad", {
      type: "interest",
      instructions: "",
    } as AttentionValue),
  );
  await expect(
    f.service.migrateAttention(bot, { adopt: shown.heads }),
  ).resolves.toMatchObject({ migrated: false, skipped: ["interest/bad"] });
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("switches only once Find shows the agent in the channel", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  // The add is confirmed, but the roster Find reads does not show the agent.
  const find = f.session.channels.findLabeled as ReturnType<typeof vi.fn>;
  const real = find.getMockImplementation() as (
    ...args: unknown[]
  ) => Promise<{ members: readonly string[] }[]>;
  find.mockImplementation(async (...args: unknown[]) =>
    (await real(...args)).map((channel) => ({
      ...channel,
      members: channel.members.filter((key) => key !== bot),
    })),
  );
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "The agent is not in its attention channel yet; move its attention again",
  );
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("a repeated move of an agent already moved leaves its channel's roster alone", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  const changes = f.changes();
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.changes()).toEqual(changes);
  expect(f.roster()).toContain(bot);
  // Taken out of its channel since, it moves again and is added back.
  f.members(f.roster().filter((key) => key !== bot));
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBe(
      "This agent is not a member of its attention channel",
    ),
  );
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.roster()).toContain(bot);
  // Its read starts again from the set the move read back, without waiting
  // for the relay's roster event or its backoff.
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
  expect(f.service.find(bot)?.attentionEnabled).toBe(true);
});

it("a first move creates the attention channel as its owner, without the agent", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  // No attention channel until this move creates one.
  const find = f.session.channels.findLabeled as ReturnType<typeof vi.fn>;
  const real = find.getMockImplementation() as (
    ...args: unknown[]
  ) => Promise<unknown[]>;
  let created: unknown;
  find.mockImplementation(async (...args: unknown[]) =>
    created ? real(...args) : [],
  );
  Object.assign(f.session, {
    channelCreation: {
      create: vi.fn(async (input: unknown) => {
        created = input;
      }),
    },
  });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(created).toEqual({
    name: "Attention",
    visibility: "private",
    labels: ["agent-attention", bot],
    system: true,
  });
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
});

it("moves no attention to a community whose sync limit can't hold a full set", async () => {
  const f = await relayAttentionSetup({
    maxEvents: 499,
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "This community can't store attention: its sync limit is under 500 records",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(
    f.native?.publish.mock.calls.some(([, event]) => event.kind === 9007),
  ).toBe(false);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("shows why a relay agent's attention is not current", async () => {
  const f = await relayAttentionSetup({ synced: false });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBe(
      "Loading from its community…",
    ),
  );
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
});
