// The production agents service for one owner and one agent, over a community
// and native layer held in memory. Its Bestie is that agent, and its type's id
// is Claude's, so Self-review can be turned on. No model is reachable.
import { bundledOwner } from "../../src/plugins/provenance";
import { Context } from "@deepseek-ai/cordis";
import { AgentsService } from "../../src/features/agents/service";
import type {
  AgentIdentity,
  AgentsNative,
} from "../../src/features/agents/native";
import { memoryStorage } from "../../src/features/agents/test-fakes";
import { relayPartition } from "../../src/features/relay/partition";
import type { RelayData } from "../../src/features/relay/service";

export const OWNER = "f".repeat(64);
export const AGENT = "c".repeat(64);
const ORIGIN = "https://relay.example";
const CHANNEL = "0b8e2a3c-1d4f-4a5b-8c6d-7e8f9a0b1c2d";
const none = () => () => {};
const nothing = async () => {};
const unexpected = async (): Promise<never> => {
  throw new Error("Unexpected native call in the Self-review fixture");
};
const rows = [
  {
    id: CHANNEL,
    name: "family",
    channelType: "stream",
    members: [OWNER, AGENT],
  },
];
const choice = { pubkey: AGENT, name: "Ada", managed: true };
// Snapshots are stable objects, as the stores React reads them from keep them.
const list = { status: "ready", channels: rows };
const routes = {
  status: "connected",
  routes: rows.map(({ id }) => ({
    id: `channel:${id}`,
    channelId: id,
    status: "live",
    replay: "unknown",
  })),
};
const choices = {
  status: "ready",
  complete: true,
  pending: false,
  identities: [choice],
  selectable: [choice],
  archives: { status: "unavailable", archived: [] },
};
const archives = { status: "ready" };
const administration = { status: "ready", authority: { roles: {} } };
const session = {
  viewer: OWNER,
  archives: {
    snapshot: () => archives,
    supported: true,
    writable: true,
    consent: async () => ({ auth: ["auth"] }),
    ensure: nothing,
    refresh: nothing,
    state: () => "not-archived",
    request: nothing,
  },
  agentMemories: { read: async () => ({ entries: [], partial: false }) },
  read: async () => [],
  readRemote: async () => [],
  channelWrites: { starting: () => undefined },
  channels: {
    list: () => list,
    subscribeList: none,
    ensureList: () => {},
    get: () => undefined,
  },
  attend: () => () => {},
  attendPending: () => false,
  unattended: () => true,
  live: {
    snapshot: () => routes,
    subscribe: none,
  },
  subscribeLive: none,
  publishAgentPresence: async () => true,
  presence: { remoteRuntimes: () => {} },
  // What the Bestie tab reads: the saved Bestie is this agent.
  outbox: { supports: () => true },
  directMessages: { open: async () => "dm" },
  memberAdditions: { add: nothing },
  memberAdministration: {
    refresh: nothing,
    run: nothing,
    snapshot: () => administration,
  },
  mainAgent: { read: async () => AGENT, write: nothing },
  agentChoices: {
    refresh: nothing,
    snapshot: () => choices,
    subscribe: none,
    retain: none,
  },
};
const snapshot = {
  status: "ready",
  generation: 1,
  viewer: OWNER,
  origin: ORIGIN,
  scope: relayPartition(ORIGIN, OWNER),
  session,
};
export const relay = {
  snapshot: () => snapshot,
  subscribe: none,
  retry: () => {},
} as unknown as RelayData;
const joined = {
  viewer: OWNER,
  selected: ORIGIN,
  memberships: [{ id: ORIGIN, name: ORIGIN }],
};
const communities = {
  snapshot: () => joined,
  subscribe: none,
  open: () => relay,
};

let identities: AgentIdentity[] = [];
const native = {
  list: async () => identities,
  create: async (relay: string, owner: string, type: string, name: string) => {
    const identity = {
      pubkey: AGENT,
      relay,
      owner,
      type,
      name,
      deleted: false,
    };
    identities = [identity];
    return identity;
  },
  publish: async (pubkey: string, event: { tags?: string[][] }) => ({
    ...event,
    tags: event.tags?.map((tag) => [...tag]) ?? [],
    pubkey,
    id: crypto.randomUUID().replaceAll("-", "").padEnd(64, "0"),
    sig: "",
    created_at: Math.floor(Date.now() / 1000),
  }),
  query: async () => [],
  publishProfile: nothing,
  claim: async () => true,
  release: nothing,
  keepAwake: nothing,
  portable: unexpected,
  port: unexpected,
  setPicture: unexpected,
  media: unexpected,
  rename: unexpected,
  remove: unexpected,
  forget: unexpected,
  upload: unexpected,
  remember: unexpected,
} as unknown as AgentsNative;

/** The service with Claude's type, Attention on and the agent created, and
 * each plugin's view of it. `instructions` start the agent's config. */
export async function start(instructions: string) {
  const ctx = new Context();
  const owners = new Set(["buzz.claude-code", "buzz.watching", "buzz.bestie"]);
  ctx.provide("pluginStatus", {
    isActive: () => true,
    promptSections: () => undefined,
    on: (id: string) => owners.has(id),
    subscribe: none,
    settled: () => true,
  });
  const service = new AgentsService(
    ctx,
    communities as never,
    native,
    memoryStorage(),
  );
  // As the runtime marks the plugins it bundles.
  const as = (id: string) =>
    ctx.extend({
      pluginOwner: bundledOwner(Object.freeze({ id, revision: "bundled" })),
    });
  as("buzz.claude-code").agents.register({
    id: "claude-code",
    title: "Claude",
    adopt: () => ({}),
    defaults: () => ({ config: { instructions } }),
    // A turn would wait; none is started here.
    run: () => new Promise(() => {}),
  } as never);
  const watching = as("buzz.watching");
  await watching.plugin({
    inject: ["agents"],
    apply: (scope: Context) => scope.agents.controlAttention(),
  });
  while (service.snapshot().status !== "ready")
    await new Promise((resolve) => setTimeout(resolve, 10));
  const agent = await service.create({
    type: "buzz.claude-code/claude-code",
    name: "Ada",
  });
  while (!service.snapshot().running.some(({ key }) => key === agent.key))
    await new Promise((resolve) => setTimeout(resolve, 10));
  return {
    service,
    key: agent.key,
    bestie: as("buzz.bestie").agents,
    attention: watching.agents,
  };
}
