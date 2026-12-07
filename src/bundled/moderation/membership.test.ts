import { expect, it, vi } from "vitest";
import type { RelayData } from "../../features/relay/service";
import { createCommunityMembership, canManageMembership } from "./membership";

const relayKey = "f".repeat(64);
const viewer = "a".repeat(64);
const roster = (role: "owner" | "admin" | "member", created_at = 1) => ({
  id: role.padEnd(64, "0"),
  kind: 13534,
  pubkey: relayKey,
  created_at,
  content: "",
  sig: "",
  tags: [["member", viewer, role]],
});

function setup(role: "owner" | "admin" | "member") {
  const listeners = new Set<() => void>();
  let currentRole = role;
  let rosterTime = 1;
  const read = vi.fn(async () => [roster(currentRole, rosterTime)]);
  const routeListeners = new Set<() => void>();
  let routeStatus: "pending" | "live" = "pending";
  const live = new Set<
    (batch: { events: ReturnType<typeof roster>[] }) => void
  >();
  const replay = new Set<
    (batch: { events: ReturnType<typeof roster>[] }) => void
  >();
  const ensureProfiles = vi.fn(async () => {});
  const value = {
    status: "ready",
    generation: 1,
    scope: `https://primary.example:${viewer}`,
    viewer,
    session: {
      relayAuthor: relayKey,
      read,
      live: {
        snapshot: () => ({
          status: "connected",
          routes: [{ id: "membership", status: routeStatus }],
        }),
        subscribe(listener: () => void) {
          routeListeners.add(listener);
          return () => routeListeners.delete(listener);
        },
      },
      subscribeLive(
        listener: (batch: { events: ReturnType<typeof roster>[] }) => void,
        options?: { replay?: boolean },
      ) {
        live.add(listener);
        if (options?.replay) replay.add(listener);
        return () => {
          live.delete(listener);
          replay.delete(listener);
        };
      },
      profiles: { ensure: ensureProfiles },
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ relayAuthor: relayKey })),
  );
  const membership = createCommunityMembership({
    snapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RelayData);
  return {
    membership,
    live,
    replay,
    read,
    ensureProfiles,
    role(next: "owner" | "admin" | "member", createdAt = rosterTime + 1) {
      currentRole = next;
      rosterTime = createdAt;
    },
    membershipRoute(status: "pending" | "live") {
      routeStatus = status;
      for (const listener of routeListeners) listener();
    },
  };
}

it("repairs a retained roster when the membership stream establishes without replaying the change", async () => {
  const f = setup("member");
  const release = f.membership.ensure();
  try {
    await vi.waitFor(() => expect(f.membership.snapshot().role).toBe("member"));
    f.role("admin");
    f.membershipRoute("live");
    await vi.waitFor(() => expect(f.membership.snapshot().role).toBe("admin"));

    f.membershipRoute("pending");
    f.role("member");
    f.membershipRoute("live");
    await vi.waitFor(() => expect(f.membership.snapshot().role).toBe("member"));
    expect(f.read).toHaveBeenCalledTimes(3);
    f.membershipRoute("live");
    expect(f.read).toHaveBeenCalledTimes(3);
  } finally {
    release();
    f.membership.dispose();
  }
});

for (const [role, allowed] of [
  ["owner", true],
  ["admin", true],
  ["member", false],
] as const)
  it(`projects ${role} navigation authorization from the verified roster`, async () => {
    const { membership, read, ensureProfiles } = setup(role);
    const changed = new Promise<void>((resolve) => {
      const stop = membership.subscribe(() => {
        if (membership.snapshot().status === "ready") {
          stop();
          resolve();
        }
      });
    });
    const release = membership.ensure();
    await changed;
    release();
    expect(canManageMembership(membership.snapshot())).toBe(allowed);
    expect(ensureProfiles).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(
      [{ kinds: [13534], authors: [relayKey], limit: 1 }],
      expect.objectContaining({ fresh: true }),
    );
    membership.dispose();
    vi.unstubAllGlobals();
  });

it("refreshes verified authorization after demand is released and reacquired", async () => {
  const { membership, read, role } = setup("member");
  const ready = () =>
    new Promise<void>((resolve) => {
      const stop = membership.subscribe(() => {
        if (!membership.snapshot().refreshing) {
          stop();
          resolve();
        }
      });
    });

  let changed = ready();
  const firstRelease = membership.ensure();
  await changed;
  expect(canManageMembership(membership.snapshot())).toBe(false);
  firstRelease();

  role("admin");
  changed = ready();
  const secondRelease = membership.ensure();
  await changed;
  expect(canManageMembership(membership.snapshot())).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  secondRelease();
  membership.dispose();
});

it("restores the live listener when reacquired during the initial read", async () => {
  const { membership, live } = setup("member");
  const release = membership.ensure();
  release();
  const releaseAgain = membership.ensure();
  expect(live.size).toBe(1);
  await vi.waitFor(() => expect(membership.snapshot().status).toBe("ready"));
  releaseAgain();
  expect(live.size).toBe(0);
  membership.dispose();
});

it("recovers a verified roster after repeated read failures while demand remains", async () => {
  const { membership, read } = setup("admin");
  vi.useFakeTimers();
  read
    .mockRejectedValueOnce(new Error("Timed out"))
    .mockRejectedValueOnce(new Error("Still offline"));
  const release = membership.ensure();
  try {
    await vi.runAllTimersAsync();
    expect(canManageMembership(membership.snapshot())).toBe(true);
  } finally {
    release();
    membership.dispose();
    vi.useRealTimers();
  }
});

it("applies authoritative live rosters without refetching", async () => {
  const { membership, live, read } = setup("member");
  const release = membership.ensure();
  await vi.waitFor(() => expect(membership.snapshot().status).toBe("ready"));
  for (const listener of live)
    listener({ events: [{ ...roster("admin", 3), pubkey: viewer }] });
  expect(membership.snapshot().role).toBe("member");
  for (const listener of live) listener({ events: [roster("admin", 2)] });
  expect(membership.snapshot().role).toBe("admin");
  expect(read).toHaveBeenCalledTimes(1);

  read.mockResolvedValueOnce([]);
  await membership.refresh();
  expect(canManageMembership(membership.snapshot())).toBe(true);
  expect(membership.snapshot().refreshing).toBe(false);

  const remainingMember = "b".repeat(64);
  const removal = {
    ...roster("member", 3),
    tags: [["member", remainingMember, "member"]],
  };
  for (const listener of live) {
    listener({ events: [removal] });
    listener({ events: [roster("admin", 2)] });
  }
  expect(membership.snapshot().members?.map((member) => member.pubkey)).toEqual(
    [remainingMember],
  );
  expect(membership.snapshot().role).toBeUndefined();
  expect(membership.snapshot().self).toBeUndefined();
  expect(canManageMembership(membership.snapshot())).toBe(false);

  release();
  expect(live.size).toBe(0);
  membership.dispose();
});

it("applies newer roster replay without allowing old reads or replays to restore a grant", async () => {
  const { membership, replay, read } = setup("admin");
  let finishRead: (events: ReturnType<typeof roster>[]) => void = () => {};
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  const release = membership.ensure();
  for (const listener of replay) {
    listener({ events: [roster("member", 3)] });
    listener({ events: [roster("admin", 2), roster("member", 3)] });
  }
  finishRead([roster("admin")]);
  await Promise.resolve();
  expect(membership.snapshot()).toMatchObject({
    status: "ready",
    role: "member",
    refreshing: false,
  });
  expect(read).toHaveBeenCalledTimes(1);
  release();
  expect(replay.size).toBe(0);
  membership.dispose();
});

it("keeps an explicit refresh pending when a delayed live roster arrives", async () => {
  const { membership, live, read, role, membershipRoute } = setup("owner");
  const release = membership.ensure();
  await vi.waitFor(() => expect(membership.snapshot().role).toBe("owner"));
  let finish!: (events: ReturnType<typeof roster>[]) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = membership.refresh();
  membershipRoute("live");
  for (const listener of live) listener({ events: [roster("admin", 2)] });
  expect(membership.snapshot()).toMatchObject({
    role: "admin",
    refreshing: true,
  });
  expect(read).toHaveBeenCalledTimes(2);
  role("admin", 4);
  finish([roster("member", 3)]);
  await pending;
  await vi.waitFor(() =>
    expect(membership.snapshot()).toMatchObject({
      role: "admin",
      refreshing: false,
    }),
  );
  expect(read).toHaveBeenCalledTimes(3);
  release();
  membership.dispose();
});
