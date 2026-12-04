import { afterEach, expect, it, vi } from "vitest";
import { eventDto, type RelayEvent } from "./events";
import { createProfileDirectory } from "./profile-directory";
import { createRelayReader } from "./reader";
import { keypair, scriptedTransport, signed } from "./testing";

// A controlled verifier: each owner check waits for the test to settle it.
const verifier = vi.hoisted(() => ({
  calls: [] as {
    event: { pubkey: string; created_at: number };
    resolve: (owner: string | undefined) => void;
    reject: (reason: unknown) => void;
  }[],
}));
vi.mock("../agents/owner-attestation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/owner-attestation")>()),
  checkedAttestedOwner: (event: { pubkey: string; created_at: number }) =>
    new Promise<string | undefined>((resolve, reject) =>
      verifier.calls.push({ event, resolve, reject }),
    ),
}));

afterEach(() => {
  verifier.calls.length = 0;
});

const owner = keypair();
const agent = keypair();
/** The agent's profile head with an owner proof; the verifier decides it. */
const head = (created_at: number): RelayEvent =>
  eventDto(
    signed(agent, {
      kind: 0,
      created_at,
      content: JSON.stringify({ name: "Agent", bot: true }),
      tags: [["auth", owner.pubkey, "", "f".repeat(128)]],
    }),
  );

function mount() {
  const wire = scriptedTransport(keypair().pubkey, keypair().pubkey);
  const reader = createRelayReader(wire.transport);
  const directory = createProfileDirectory(reader.reader);
  return {
    directory,
    [Symbol.dispose]() {
      directory.dispose();
      reader.dispose();
    },
  };
}

it("reports an agent's owner check while it runs, and settles once the owner reads verified", async () => {
  using m = mount();
  const { queries } = m.directory;
  expect(queries.ownerPending?.(agent.pubkey)).toBeUndefined();
  m.directory.accept([head(1_700_000_000)]);
  const pending = queries.ownerPending?.(agent.pubkey);
  expect(pending).toBeInstanceOf(Promise);
  expect(queries.owner?.(agent.pubkey)).toBeUndefined();
  // Only the agent with a proof is checked.
  expect(queries.ownerPending?.(keypair().pubkey)).toBeUndefined();
  expect(verifier.calls).toHaveLength(1);
  verifier.calls[0]?.resolve(owner.pubkey);
  await pending;
  expect(queries.owner?.(agent.pubkey)).toBe(owner.pubkey);
  expect(queries.ownerPending?.(agent.pubkey)).toBeUndefined();
});

it("reports the newer head's check once it replaces one still being checked", async () => {
  using m = mount();
  const { queries } = m.directory;
  m.directory.accept([head(1_700_000_000)]);
  const first = queries.ownerPending?.(agent.pubkey);
  m.directory.accept([head(1_700_000_100)]);
  const second = queries.ownerPending?.(agent.pubkey);
  expect(verifier.calls).toHaveLength(2);
  // The old head verifying says nothing about the retained one.
  verifier.calls[0]?.resolve(owner.pubkey);
  await first;
  expect(queries.owner?.(agent.pubkey)).toBeUndefined();
  // The retained head is still being checked.
  expect(queries.ownerPending?.(agent.pubkey)).toBeInstanceOf(Promise);
  verifier.calls[1]?.resolve(owner.pubkey);
  await second;
  expect(queries.owner?.(agent.pubkey)).toBe(owner.pubkey);
});

it("rejects a check that couldn't finish, and checks again when asked again", async () => {
  using m = mount();
  const { queries } = m.directory;
  const changed = vi.fn();
  queries.subscribe(changed);
  m.directory.accept([head(1_700_000_000)]);
  const pending = queries.ownerPending?.(agent.pubkey);
  verifier.calls[0]?.reject(new Error("crypto unavailable"));
  await expect(pending).rejects.toThrow("crypto unavailable");
  expect(queries.owner?.(agent.pubkey)).toBeUndefined();
  const notified = changed.mock.calls.length;
  // Asking again starts a new check rather than reading "no owner".
  const retry = queries.ownerPending?.(agent.pubkey);
  expect(retry).toBeInstanceOf(Promise);
  expect(verifier.calls).toHaveLength(2);
  // While it runs, asking shares it.
  void queries.ownerPending?.(agent.pubkey);
  expect(verifier.calls).toHaveLength(2);
  verifier.calls[1]?.resolve(owner.pubkey);
  await retry;
  expect(queries.owner?.(agent.pubkey)).toBe(owner.pubkey);
  expect(queries.ownerPending?.(agent.pubkey)).toBeUndefined();
  // Readers of `owner` hear that it changed.
  expect(changed.mock.calls.length).toBeGreaterThan(notified);
});
