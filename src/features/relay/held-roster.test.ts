import { afterEach, expect, it, vi } from "vitest";
import { matchFilter } from "nostr-tools";
import { createRelaySession } from "./session";
import {
  cachedRoster,
  flush,
  keypair,
  metadata,
  roster,
  scriptedTransport,
  signed,
} from "./testing";
import type { LiveCallbacks, LiveSnapshot } from "./live";
import type { RelayEvent } from "./events";

type Persistence = NonNullable<
  NonNullable<Parameters<typeof createRelaySession>[1]>["persistence"]
>;

const relay = keypair(),
  viewer = keypair(),
  pinky = keypair();
const owners: { dispose(): void }[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

const up: LiveSnapshot = {
  status: "connected",
  routes: [
    { id: "channel:a", channelId: "a", status: "live", replay: "unknown" },
  ],
};
const down: LiveSnapshot = { status: "retrying", routes: [] };

/** A session whose live stream the test drives and whose reads the relay
 * answers from `stored`, counting the full roster reads. */
async function connect(persistence?: Persistence) {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession(
    {
      ...wire.transport,
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      readStateFloor: () => 0,
      prepared: true,
      ...(persistence ? { persistence } : {}),
    },
  );
  owners.push(owner);
  if (persistence) await owner.restore();
  const stored: RelayEvent[] = [
    roster(relay, "a", [viewer.pubkey, pinky.pubkey], 1_700_000_000),
    metadata(relay, "a", "A"),
  ];
  let passes = 0;
  /** Answers every read until none is left. */
  const serve = async () => {
    for (let round = 0; round < 10; round++) {
      await flush();
      const pending = wire.pending.splice(0);
      if (!pending.length) return;
      for (const entry of pending) {
        if (
          entry.filters.some(
            (filter) => filter.kinds?.includes(39002) && filter["#p"],
          )
        )
          passes++;
        entry.respond(
          stored.filter((event) =>
            entry.filters.some((filter) =>
              matchFilter(filter as Parameters<typeof matchFilter>[0], event),
            ),
          ),
        );
      }
    }
  };
  const q = owner.session.channels;
  q.ensureList();
  if (!persistence) await serve();
  return {
    owner,
    q,
    live: () => live,
    serve,
    passes: () => passes,
  };
}
/** The relay's full roster read, as the membership route asks for after a
 * replay it cut. */
async function fullRead(session: Awaited<ReturnType<typeof connect>>) {
  session.live().established(undefined, {
    route: "membership",
    continuous: false,
  });
  await session.serve();
}

it("holds a joined channel's roster that a full read confirmed after its route established", async () => {
  const session = await connect();
  const heard = vi.fn();
  session.q.subscribeHeldRosters?.(heard);
  session.live().state(up);
  session.live().established("a");
  await session.serve();
  // The startup read ran before the route established.
  expect(session.q.heldRoster?.("a")).toBeUndefined();
  heard.mockClear();
  await fullRead(session);
  const held = session.q.heldRoster?.("a");
  expect(held).toEqual({
    members: expect.arrayContaining([viewer.pubkey, pinky.pubkey]),
    owners: [],
    generation: expect.any(Number),
    asOf: 1_700_000_000,
  });
  expect(held?.members).toHaveLength(2);
  expect(session.q.heldRoster?.("a")).toBe(held);
  expect(heard).toHaveBeenCalled();
  // Live traffic keeps it current.
  const removal = roster(relay, "a", [viewer.pubkey], 1_700_000_100);
  session.live().receive([removal], { phase: "live", channelId: "a" });
  expect(session.q.heldRoster?.("a")?.members).toEqual([viewer.pubkey]);
});

it("holds nothing while the stream is down, nor after a cut replay until a roster read", async () => {
  const session = await connect();
  session.live().state(up);
  session.live().established("a");
  await fullRead(session);
  const held = session.q.heldRoster?.("a");
  expect(held).toBeDefined();
  session.live().state(down);
  expect(session.q.heldRoster?.("a")).toBeUndefined();
  session.live().state(up);
  // Up again, but the route has not established on this connection.
  expect(session.q.heldRoster?.("a")).toBeUndefined();
  // Its replay was cut: the roster may have changed unseen.
  session.live().established("a", undefined, []);
  await session.serve();
  expect(session.q.heldRoster?.("a")).toBeUndefined();
  // A membership check's own strong read of the roster confirms it.
  const check = session.owner.session.channelWrites.refreshMembership("a");
  await session.serve();
  await check;
  expect(session.q.heldRoster?.("a")).toEqual({
    ...held,
    generation: expect.any(Number),
  });
  expect(session.q.heldRoster?.("a")?.generation).not.toBe(held?.generation);
  // A continuous replay after the next drop keeps it with no read.
  const passes = session.passes();
  session.live().state(down);
  session.live().state(up);
  session.live().established("a", undefined, ["a"]);
  await session.serve();
  expect(session.passes()).toBe(passes);
  expect(session.q.heldRoster?.("a")).toBeDefined();
});

it("holds no roster saved on this device", async () => {
  const saved = roster(
    relay,
    "a",
    [viewer.pubkey, pinky.pubkey],
    1_700_000_000,
  );
  const session = await connect({
    roster: cachedRoster(relay.pubkey, [saved, metadata(relay, "a", "A")]),
    read: async () => [],
    write: async () => {},
    retain: async () => {},
    remove: async () => {},
    clear: async () => {},
    close() {},
  });
  // The relay has not answered the roster read: the roster is the saved one.
  await flush();
  session.live().state(up);
  session.live().established("a", undefined, ["a"]);
  await flush();
  expect(session.q.get?.("a")?.cached).toBe(true);
  expect(session.q.heldRoster?.("a")).toBeUndefined();
});
