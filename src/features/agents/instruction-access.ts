import { freezeArray } from "../../shared/freeze-array";
import { mentionAuthority, workflowOf } from "./owner-attestation";
import { type AgentReads, workflowMarked } from "./reads";
import type { AgentHandle, Delivery } from "./service";
import { hasEventProof, type RelayEvent } from "../relay/events";
import type { ChannelSummary } from "../relay/contracts";
import type { AgentStore } from "./store";
import { addressedTo } from "./attention";

// A grant belongs to a single local membership and the plugin revision the
// owner reviewed. Old hosts ignore it when rewriting the agent record.
export const instructionAccessKey = (key: string) =>
  `buzz.agent.mention-grant.v1:${key}`;

// The public store supports arbitrary plugin settings. Reserve grant writes
// for the host so plugins cannot bypass the owner review via set or add.
export function protectMentionGrants(store: AgentStore): AgentStore {
  const reserved = (key: string) =>
    typeof key !== "string" || key.startsWith(instructionAccessKey(""));
  const exposed: AgentStore = {
    ...store,
    async set(key, value, until) {
      if (reserved(key)) throw new Error("Mention grants require owner review");
      return store.set(key, value, until);
    },
    async add(key, value) {
      if (reserved(key)) throw new Error("Mention grants require owner review");
      return store.add(key, value);
    },
  };
  return Object.freeze(exposed);
}

export type MentionAccess = "members" | readonly string[];

export function mentionAccess(value: unknown): MentionAccess | undefined {
  if (value === "members") return value;
  if (!Array.isArray(value)) return;
  const keys: string[] = [];
  for (const key of value) {
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) return;
    keys.push(key);
  }
  return freezeArray([...new Set(keys)]);
}

/** Only an original signed message in a confirmed shared channel can use
 * this grant. DMs auto-tag their participants and workflows have a separate
 * delegation check. Never change the event's author. */
export function allowsChannelInstruction(
  access: MentionAccess | undefined,
  agent: string,
  event: RelayEvent,
  channel: ChannelSummary | undefined,
) {
  return (
    (access === "members" ||
      (Array.isArray(access) && access.includes(event.pubkey))) &&
    hasEventProof(event) &&
    addressedTo(event, agent) &&
    event.kind === 9 &&
    !event.tags.some(([name]) => name === "buzz:workflow") &&
    !!channel &&
    !channel.cached &&
    !channel.metadataCached &&
    !channel.metadataPending &&
    !channel.archived &&
    !channel.huddle &&
    (channel.channelType === "stream" || channel.channelType === "forum") &&
    channel.members?.includes(agent) === true &&
    channel.members.includes(event.pubkey) &&
    event.tags.filter(([name]) => name === "h").length === 1 &&
    event.tags.some(([name, id]) => name === "h" && id === channel.id)
  );
}

/** Each sender has a separate session, including when the agent normally
 * keeps the owner's conversations in one community session. The leading
 * channel and thread still identify where the request was made. */
export function instructionSession(
  channel: string,
  root: string,
  author: string,
) {
  return `${channel}/${root}/@instructions/${author}`;
}

/** Harnesses that serve tools by session must use the calling session's
 * authority, even if a different turn is now active. */
export function sessionInstructionHandle(
  agent: AgentHandle | undefined,
  key: string | undefined,
) {
  return (
    agent && instructionHandle(agent, key?.includes("/@instructions/") === true)
  );
}

/** Applied to the handle of the session that called the tool. */
export function instructionHandle(
  agent: AgentHandle,
  shared: boolean,
): AgentHandle {
  if (!shared) return agent;
  const { workspaces: _workspaces, handoff: _handoff, ...handle } = agent;
  return handle;
}

/** Apply the same authority check before a local harness starts work.
 * A workflow may need fresh relay reads after reconnect. */
export async function admitInstructions(
  delivery: Delivery,
  read: () => AgentReads | undefined,
  ready?: (
    agent: AgentHandle,
    signal: AbortSignal,
    channel: string | undefined,
  ) => Promise<AgentReads | undefined>,
) {
  const { trigger, agent, signal } = delivery;
  const current = () => delivery.current?.() !== false;
  let reads: AgentReads | undefined;
  if (
    trigger.type === "mention" &&
    ready &&
    workflowMarked(trigger.event, agent.owner)
  ) {
    reads = await ready(
      agent,
      signal,
      delivery.channelId ??
        trigger.event.tags.find(([name]) => name === "h")?.[1],
    );
    signal.throwIfAborted();
    if (!current()) {
      delivery.ignored?.();
      return;
    }
  } else reads = read();
  if (trigger.type === "mention") {
    const authority = await mentionAuthority(
      trigger.event,
      agent.owner,
      workflowOf(reads, agent.pubkey),
    );
    if (authority !== "owner") {
      const grant = delivery.sharedInstruction;
      if (authority === undefined && grant?.())
        return { reads, shared: true, current: () => current() && grant() };
      delivery.ignored?.(authority);
      return;
    }
  }
  return { reads, shared: false, current };
}
