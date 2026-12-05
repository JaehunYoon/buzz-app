// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { browserDefaultMutes } from "./default-mutes";
import { createRelaySession } from "./session";
import { provideRelay } from "./service";
import type { LiveCallbacks } from "./live";
import type { ReadTransport } from "./transport";
import type { RelayData } from "../../plugins/author";
import { projectSidebarPreferences } from "./sidebar-preferences";
import { keypair, metadata, roster } from "./testing";

const owners: { dispose(): void }[] = [];
const roots: Context[] = [];
afterEach(async () => {
  for (const owner of owners.splice(0)) owner.dispose();
  for (const root of roots.splice(0)) await root.fiber.dispose();
  localStorage.clear();
  vi.restoreAllMocks();
});
function supported<T>(operation: T | undefined): T {
  if (!operation)
    throw new Error("Expected a supported default mute operation");
  return operation;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function fixture({
  scope = "https://relay.example.org",
  viewer = keypair(),
  writer = true,
  explicit = true,
}: {
  scope?: string;
  viewer?: ReturnType<typeof keypair>;
  writer?: boolean;
  explicit?: boolean;
} = {}) {
  const relay = keypair();
  let live!: LiveCallbacks;
  let channels: Record<string, { muted: boolean; updatedAt: number }> = {};
  let gate:
    | {
        started: ReturnType<typeof deferred>;
        release: ReturnType<typeof deferred>;
      }
    | undefined;
  const transport = {
    scope,
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    query: async () => [],
    media: () => undefined,
    decodeSidebarPreferences: async (_events, signal) => {
      const current = gate;
      if (current) {
        gate = undefined;
        current.started.resolve();
        await current.release.promise;
      }
      signal.throwIfAborted();
      const data = projectSidebarPreferences(undefined, undefined, {
        version: 1,
        channels,
      });
      if (explicit) return data;
      const { muteChoices: _choices, ...legacy } = data;
      return legacy;
    },
    ...(writer
      ? {
          writeSidebarMute: async () => {
            throw new Error("Unexpected signed mute");
          },
        }
      : {}),
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  } satisfies ReadTransport;
  const owner = createRelaySession(transport);
  owners.push(owner);
  const grant = (joined: boolean, at = 1_700_000_000, id = "alpha") =>
    live.receive([
      metadata(relay, id, id, at),
      roster(relay, id, joined ? [viewer.pubkey] : [], at),
    ]);
  grant(true);
  await vi.waitFor(() =>
    expect(owner.session.channels.get?.("alpha")?.members).toContain(
      viewer.pubkey,
    ),
  );
  const data = {
    snapshot: () => ({
      status: "ready",
      generation: 1,
      session: owner.session,
      viewer: viewer.pubkey,
      scope,
    }),
  } satisfies Pick<RelayData, "snapshot">;
  const api = data.snapshot().session.sidebarPreferences;
  const storage = browserDefaultMutes(`${scope}:${viewer.pubkey}`);
  return {
    owner,
    transport,
    api,
    viewer,
    storage,
    grant,
    choose(muted: boolean) {
      channels = { alpha: { muted, updatedAt: 2 } };
    },
    pause() {
      gate = { started: deferred(), release: deferred() };
      return gate;
    },
  };
}

it("requires ready, supported authoritative preferences and preserves a competing explicit Unmute", async () => {
  const h = await fixture();
  expect(h.api.applyDefaultMute).toBeUndefined();
  await h.api.ensure();
  const gate = h.pause();
  const pending = supported(h.api.applyDefaultMute)(
    "alpha",
    new AbortController().signal,
  );
  await gate.started.promise;
  h.choose(false);
  gate.release.resolve();
  await expect(pending).resolves.toEqual({ status: "preserved", muted: false });
  expect(h.storage.read().size).toBe(0);
  expect(h.api.snapshot().data?.muted).not.toContain("alpha");
});

it("applies many joined-channel defaults through the author surface without signing choices", async () => {
  const h = await fixture();
  const ids = Array.from({ length: 64 }, (_, index) => `joined-${index}`);
  for (const id of ids) h.grant(true, 1_700_000_000, id);
  await vi.waitFor(() =>
    expect(
      ids.every((id) =>
        h.owner.session.channels.get?.(id)?.members?.includes(h.viewer.pubkey),
      ),
    ).toBe(true),
  );
  await h.api.ensure();
  for (const id of ids)
    await expect(
      supported(h.api.applyDefaultMute)(id, new AbortController().signal),
    ).resolves.toEqual({ status: "applied", muted: true });
  expect(h.api.snapshot().data?.muted).toEqual(ids);
  expect(h.storage.read().size).toBe(ids.length);
});

it.each(["cancel", "dispose", "clear", "permission"] as const)(
  "%s prevents a pending default from saving after its final strong read",
  async (change) => {
    const h = await fixture();
    await h.api.ensure();
    const intent = new AbortController();
    const gate = h.pause();
    const pending = supported(h.api.applyDefaultMute)("alpha", intent.signal);
    const rejected = expect(pending).rejects.toThrow();
    await gate.started.promise;
    if (change === "cancel") intent.abort();
    else if (change === "dispose") h.owner.dispose();
    else if (change === "clear") await h.owner.clearCache();
    else {
      h.grant(false, 1_700_000_001);
      await vi.waitFor(() =>
        expect(
          h.owner.session.channels.get?.("alpha")?.members ?? [],
        ).not.toContain(h.viewer.pubkey),
      );
    }
    gate.release.resolve();
    await rejected;
    expect(h.storage.read().size).toBe(0);
  },
);

it("binds saved defaults and retained callbacks to the originating viewer, community and session", async () => {
  const h = await fixture();
  await h.api.ensure();
  const apply = supported(h.api.applyDefaultMute);
  await expect(apply("alpha", new AbortController().signal)).resolves.toEqual({
    status: "applied",
    muted: true,
  });
  const otherViewer = await fixture();
  const otherCommunity = await fixture({
    viewer: h.viewer,
    scope: "https://second.example.org",
  });
  for (const other of [otherViewer, otherCommunity]) {
    await other.api.ensure();
    expect(other.api.snapshot().data?.muted).not.toContain("alpha");
    expect(other.storage.read().size).toBe(0);
  }
  h.owner.dispose();
  await expect(apply("alpha", new AbortController().signal)).rejects.toThrow();
  const reopened = await fixture({ viewer: h.viewer });
  await reopened.api.ensure();
  expect(reopened.api.snapshot().data?.muted).toContain("alpha");
  reopened.choose(false);
  await reopened.api.refresh();
  expect(reopened.api.snapshot().data?.muted).not.toContain("alpha");
});

it.each(["viewer", "community", "session"] as const)(
  "retires a pending default when the relay service replaces its %s",
  async (change) => {
    const h = await fixture();
    h.owner.dispose();
    let source: ReadTransport = h.transport;
    const root = new Context();
    roots.push(root);
    const data = provideRelay(root, async () => source);
    await vi.waitFor(() => expect(data.snapshot().status).toBe("ready"));
    h.grant(true);
    const old = data.snapshot().session;
    await vi.waitFor(() =>
      expect(old.channels.get?.("alpha")?.members).toContain(h.viewer.pubkey),
    );
    await old.sidebarPreferences.ensure();
    const gate = h.pause();
    const pending = supported(old.sidebarPreferences.applyDefaultMute)(
      "alpha",
      new AbortController().signal,
    );
    const rejected = expect(pending).rejects.toThrow();
    await gate.started.promise;
    if (change === "viewer") source = { ...source, viewer: keypair().pubkey };
    else if (change === "community")
      source = { ...source, scope: "https://next.example.org" };
    data.retry();
    await vi.waitFor(() => {
      expect(data.snapshot().status).toBe("ready");
      expect(data.snapshot().session).not.toBe(old);
    });
    gate.release.resolve();
    await rejected;
    expect(h.storage.read().size).toBe(0);
    await data.snapshot().session.sidebarPreferences.ensure();
    expect(
      data.snapshot().session.sidebarPreferences.snapshot().data?.muted,
    ).not.toContain("alpha");
  },
);

it("keeps a cancelled dismissal muted without issuing a signed Unmute", async () => {
  const h = await fixture();
  await h.api.ensure();
  await supported(h.api.applyDefaultMute)(
    "alpha",
    new AbortController().signal,
  );
  const gate = h.pause();
  const intent = new AbortController();
  const pending = supported(h.api.dismissDefaultMute)("alpha", intent.signal);
  const rejected = expect(pending).rejects.toThrow();
  await gate.started.promise;
  intent.abort();
  gate.release.resolve();
  await rejected;
  expect(h.storage.read().get("alpha")).toBe(true);
  expect(h.api.snapshot().data?.muted).toContain("alpha");
});

it("omits defaults from disconnected and cache-only hosts", () => {
  const disconnected = createRelaySession(null);
  const cached = createRelaySession(
    {
      viewer: keypair().pubkey,
      relayAuthor: keypair().pubkey,
      query: async () => [],
      media: () => undefined,
      decodeSidebarPreferences: async () =>
        projectSidebarPreferences(undefined, undefined),
      writeSidebarMute: async () => {
        throw new Error("A cache-only host must not write");
      },
    },
    { cachedOnly: true },
  );
  owners.push(disconnected, cached);
  for (const owner of [disconnected, cached]) {
    expect(owner.session.sidebarPreferences.applyDefaultMute).toBeUndefined();
    expect(owner.session.sidebarPreferences.dismissDefaultMute).toBeUndefined();
  }
});

it.each([{ writer: false }, { explicit: false }])(
  "does not offer automatic writes on an unsupported host %j",
  async (options) => {
    const h = await fixture(options);
    await h.api.ensure();
    expect(h.api.applyDefaultMute).toBeUndefined();
    expect(h.api.dismissDefaultMute).toBeUndefined();
    expect(h.storage.read().size).toBe(0);
  },
);

it("reports failed saves without manufacturing success or erasing an earlier dismissal", async () => {
  const h = await fixture();
  await h.api.ensure();
  const saved = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementationOnce(() => {
      throw new Error("Storage full");
    });
  await expect(
    supported(h.api.applyDefaultMute)("alpha", new AbortController().signal),
  ).rejects.toThrow("Storage full");
  expect(h.storage.read().size).toBe(0);
  saved.mockRestore();
  await supported(h.api.applyDefaultMute)(
    "alpha",
    new AbortController().signal,
  );
  await supported(h.api.dismissDefaultMute)(
    "alpha",
    new AbortController().signal,
  );
  // A stale window's first-default commit cannot replace a saved dismissal.
  h.storage.set("alpha", true);
  expect(h.storage.read().get("alpha")).toBe(false);
  await expect(
    supported(h.api.applyDefaultMute)("alpha", new AbortController().signal),
  ).resolves.toEqual({ status: "preserved", muted: false });
});
