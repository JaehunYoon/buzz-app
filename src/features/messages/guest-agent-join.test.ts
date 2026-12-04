import { finalizeEvent, getPublicKey } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { guestKeys } from "../channel-members/guests";
import { PublishRejected } from "../relay/outbox";
import { matchesEvent } from "../relay/projection";
import type { ChannelSummary } from "../relay/contracts";
import type { RelayEvent } from "../relay/events";
import { createRelaySession } from "../relay/session";
import {
  joinOffer,
  StillViewingOnly,
  type UnheardAgent,
} from "./useGuestAgentMentions";

// "Make member and send" runs the members panel's role change against a real
// session: the roster read, the signed kind 9000, and the readback that the
// chooser label follows.
const relayKey = new Uint8Array(32).fill(3);
const author = getPublicKey(relayKey);
const owner = getPublicKey(new Uint8Array(32).fill(2));
const agent = getPublicKey(new Uint8Array(32).fill(4));
const id = "11111111-1111-4111-8111-111111111111";
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function channel(
  viewerRole: string,
  {
    refuse = false,
    signing,
  }: {
    refuse?: boolean;
    /** Runs while the role change is being signed. */
    signing?: () => void;
  } = {},
) {
  let clock = 100;
  const record = (kind: number, tags: string[][]) =>
    finalizeEvent({ kind, tags, content: "", created_at: clock++ }, relayKey);
  const roles = new Map([
    [owner, viewerRole],
    [agent, "guest"],
  ]);
  const roster = () =>
    record(39002, [
      ["d", id],
      ...[...roles].map(([key, role]) => ["p", key, "", role]),
    ]);
  let events: RelayEvent[] = [
    record(39000, [["d", id], ["t", "stream"], ["private"], ["name", "foo-3"]]),
    record(39001, [
      ["d", id],
      ...(viewerRole === "owner" ? [["p", owner, "owner"]] : []),
    ]),
    roster(),
  ];
  const published: RelayEvent[] = [];
  const { session, dispose } = createRelaySession({
    viewer: owner,
    relayAuthor: author,
    media: () => undefined,
    query: async (filters) =>
      events.filter((event) =>
        filters.some((filter) => matchesEvent(event, filter)),
      ),
    memberAdministration: {
      sign: async (template) => {
        signing?.();
        return finalizeEvent(template, new Uint8Array(32).fill(2));
      },
      publish: async (event) => {
        if (refuse)
          throw new PublishRejected(
            "restricted: only owners and admins can change roles",
          );
        published.push(event);
        const key = event.tags.find(([tag]) => tag === "p")?.[1] ?? "";
        const role = event.tags.find(([tag]) => tag === "role")?.[1] ?? "";
        roles.set(key, role);
        events = [...events.filter((item) => item.kind !== 39002), roster()];
      },
    },
  });
  stops.push(dispose);
  session.channels.ensureList();
  await vi.waitFor(() => expect(session.channels.list().status).toBe("ready"));
  await session.memberAdministration.refresh(id);
  const summary = session.channels.list().channels.find((c) => c.id === id);
  if (!summary) throw new Error("No channel");
  // Another admin removes the agent: the relay republishes the roster.
  const remove = () => {
    roles.delete(agent);
    events = [...events.filter((item) => item.kind !== 39002), roster()];
  };
  return { session, summary, published, remove };
}

const pollen: UnheardAgent = {
  pubkey: agent,
  name: "Pollen",
  reason: "viewing-only",
  own: true,
};

it("makes a Viewing-only agent a member, and the roster shows it can post", async () => {
  const { session, summary, published } = await channel("owner");
  expect([...guestKeys(listed(session))]).toEqual([agent]);

  const join = joinOffer(session, summary, pollen);
  expect(join).toBeDefined();
  await join?.(new AbortController().signal);

  expect(published).toHaveLength(1);
  expect(published[0]?.kind).toBe(9000);
  expect(published[0]?.tags).toEqual([
    ["h", id],
    ["p", agent],
    ["role", "member"],
  ]);
  // The readback reaches the channel list the chooser label reads, with no
  // further request.
  expect(guestKeys(listed(session)).size).toBe(0);
});

it("neither re-adds nor confirms an agent removed while the dialog was open", async () => {
  const { session, summary, published, remove } = await channel("owner");
  const join = joinOffer(session, summary, pollen);
  remove();
  // Rejecting keeps the dialog open, so the composer never sends.
  await expect(join?.(new AbortController().signal)).rejects.toThrow(
    "Membership or permissions changed.",
  );
  expect(published).toEqual([]);
});

it("publishes no role change once the draft it was for was replaced while it was signing", async () => {
  let draft = true;
  const { session, summary, published } = await channel("owner", {
    // Another window replaces the draft while the change is being signed.
    signing: () => {
      draft = false;
    },
  });
  const join = joinOffer(session, summary, pollen, () => draft);
  await expect(join?.(new AbortController().signal)).rejects.toThrow();
  expect(published).toEqual([]);
  expect([...guestKeys(listed(session))]).toEqual([agent]);
});

it("keeps the agent Viewing only and rejects when the relay refuses", async () => {
  const { session, summary } = await channel("owner", { refuse: true });
  const join = joinOffer(session, summary, pollen);
  await expect(join?.(new AbortController().signal)).rejects.toThrow(
    /only owners and admins/,
  );
  expect([...guestKeys(listed(session))]).toEqual([agent]);
});

it("publishes nothing once the send is abandoned", async () => {
  const { session, summary, published } = await channel("owner");
  const abandoned = new AbortController();
  abandoned.abort();
  await expect(
    joinOffer(session, summary, pollen)?.(abandoned.signal),
  ).rejects.toThrow();
  expect(published).toEqual([]);
});

it("offers nothing for someone else's agent, even to the channel owner", async () => {
  const { session, summary } = await channel("owner");
  expect(
    joinOffer(session, summary, { ...pollen, own: false }),
  ).toBeUndefined();
  expect(
    joinOffer(session, summary, {
      ...pollen,
      own: false,
      reason: "not-in-channel",
    }),
  ).toBeUndefined();
});

it("offers nothing to a viewer who can't change roles", async () => {
  const { session, summary } = await channel("member");
  expect(joinOffer(session, summary, pollen)).toBeUndefined();
});

it("adds an outside agent like Invite, only where the viewer may add people", async () => {
  const add = vi.fn(async () => {});
  const session = {
    viewer: owner,
    outbox: { supports: (kind: number) => kind === 9000 },
    memberAdditions: { add },
    // The roster, read again after the addition, shows it a member.
    channelWrites: {
      refreshMembership: async () => ({
        id,
        name: "foo-3",
        channelType: "stream",
        members: [owner, agent],
      }),
    },
  } as unknown as Parameters<typeof joinOffer>[0];
  const outside: UnheardAgent = { ...pollen, reason: "not-in-channel" };
  const here = {
    id,
    name: "foo-3",
    channelType: "stream",
    members: [owner],
  } as never;
  const send = new AbortController();
  await joinOffer(session, here, outside)?.(send.signal);
  expect(add).toHaveBeenCalledWith(id, agent, { admit: expect.any(Function) });
  // Its last check lets the addition through until the send is abandoned.
  const { admit } = (
    add.mock.calls[0] as unknown as [string, string, { admit: () => void }]
  )[2];
  expect(() => admit()).not.toThrow();
  send.abort();
  expect(() => admit()).toThrow();
  const asGuest = { ...(here as object), viewerRole: "guest" } as never;
  expect(joinOffer(session, asGuest, outside)).toBeUndefined();
});

/** A private channel the agent is not in, whose relay admits people as
 * `joinsAs`: an addition with no role takes that one. */
async function outside(viewerRole: string, joinsAs: "guest" | "member") {
  let clock = 100;
  const record = (kind: number, tags: string[][]) =>
    finalizeEvent({ kind, tags, content: "", created_at: clock++ }, relayKey);
  const roles = new Map<string, string>([[owner, viewerRole]]);
  const roster = () =>
    record(39002, [
      ["d", id],
      ...[...roles].map(([key, role]) => ["p", key, "", role]),
    ]);
  let events: RelayEvent[] = [];
  const refreshEvents = () => {
    events = [
      record(39000, [
        ["d", id],
        ["t", "stream"],
        ["private"],
        ["join_role", joinsAs],
        ["name", "foo-3"],
      ]),
      record(39001, [
        ["d", id],
        ...(viewerRole === "owner" ? [["p", owner, "owner"]] : []),
      ]),
      roster(),
    ];
  };
  refreshEvents();
  const published: RelayEvent[] = [];
  let records: Parameters<
    NonNullable<
      NonNullable<Parameters<typeof createRelaySession>[1]>["outboxStorage"]
    >["save"]
  >[0] = [];
  const apply = (event: RelayEvent) => {
    const key = event.tags.find(([tag]) => tag === "p")?.[1] ?? "";
    const role = event.tags.find(([tag]) => tag === "role")?.[1];
    // A channel that admits people as Viewing only keeps an agent added
    // there so, whatever agent role the addition asked for; a change to
    // member after that is applied as asked.
    roles.set(
      key,
      joinsAs === "guest" && role === "bot" ? "guest" : (role ?? joinsAs),
    );
    published.push(event);
    refreshEvents();
  };
  const { session, dispose } = createRelaySession(
    {
      viewer: owner,
      relayAuthor: author,
      media: () => undefined,
      readAgentLibrary: async () => ({
        definitions: [],
        identities: [{ pubkey: agent, name: "Pollen" }],
      }),
      query: async (filters) =>
        events.filter((event) =>
          filters.some((filter) => matchesEvent(event, filter)),
        ),
      writer: {
        kinds: [9, 9000],
        sign: async (template) =>
          finalizeEvent({ ...template }, new Uint8Array(32).fill(2)),
        publish: async (event) => apply(event),
      },
      memberAdministration: {
        sign: async (template) =>
          finalizeEvent({ ...template }, new Uint8Array(32).fill(2)),
        publish: async (event) => apply(event),
      },
    },
    {
      outboxStorage: {
        load: () => structuredClone(records),
        save: (next) => {
          records = structuredClone(next);
        },
      },
    },
  );
  stops.push(dispose);
  session.channels.ensureList();
  await vi.waitFor(() => expect(session.channels.list().status).toBe("ready"));
  await session.agentChoices.refresh();
  await session.memberAdministration.refresh(id);
  const summary = session.channels.list().channels.find((c) => c.id === id);
  if (!summary) throw new Error("No channel");
  return { session, summary, published };
}

const outsider: UnheardAgent = { ...pollen, reason: "not-in-channel" };

it("sends on once an added agent shows as a member on the signed roster", async () => {
  const { session, summary, published } = await outside("owner", "member");
  const join = joinOffer(session, summary, outsider);
  await expect(join?.(new AbortController().signal)).resolves.toBeUndefined();
  expect(published).toHaveLength(1);
  expect(guestKeys(listed(session)).size).toBe(0);
});

it("doesn't send on when an added agent turns out Viewing only, and offers Make member and send to someone who may change roles", async () => {
  const { session, summary, published } = await outside("owner", "guest");
  const join = joinOffer(session, summary, outsider);
  const refused = await join?.(new AbortController().signal).then(
    () => undefined,
    (error: unknown) => error,
  );
  // Added, but still Viewing only on the signed roster: not a reason to send.
  expect(refused).toBeInstanceOf(StillViewingOnly);
  expect((refused as StillViewingOnly).message).toContain("viewing only");
  expect([...guestKeys(listed(session))]).toEqual([agent]);
  expect(published).toHaveLength(1);
  // The way on is the members panel's own role change.
  const promote = (refused as StillViewingOnly).promote;
  expect(promote).toBeDefined();
  await promote?.(new AbortController().signal);
  expect(published).toHaveLength(2);
  expect(published[1]?.tags).toEqual([
    ["h", id],
    ["p", agent],
    ["role", "member"],
  ]);
  expect(guestKeys(listed(session)).size).toBe(0);
});

it("offers no Make member and send to someone who may not change roles, though the agent turns out Viewing only", async () => {
  const { session, summary, published } = await outside("member", "guest");
  const refused = await joinOffer(
    session,
    summary,
    outsider,
  )?.(new AbortController().signal).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(StillViewingOnly);
  expect((refused as StillViewingOnly).promote).toBeUndefined();
  expect([...guestKeys(listed(session))]).toEqual([agent]);
  expect(published).toHaveLength(1);
});

function listed(session: {
  channels: { list(): { channels: readonly ChannelSummary[] } };
}) {
  return session.channels.list().channels.find((item) => item.id === id);
}
