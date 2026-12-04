import { canMessageAgent, type AgentChoicesSnapshot } from "./choices";

/** The agent in the viewer's own one-to-one DM with an agent they may
 * message: a DM of exactly the viewer and one agent that is selectable (not
 * archived or deleting) and theirs to message. Returns that agent's pubkey.
 * Someone else's catalog agent, a person, or a larger DM returns undefined. */
export function ownAgentDm(
  channel:
    | Readonly<{
        channelType?: string | undefined;
        members?: readonly string[] | undefined;
        archived?: boolean | undefined;
      }>
    | undefined,
  viewer: string | undefined,
  choices: Pick<AgentChoicesSnapshot, "selectable">,
): string | undefined {
  const members = channel?.members;
  if (
    channel?.channelType !== "dm" ||
    channel.archived ||
    !viewer ||
    members?.length !== 2 ||
    !members.includes(viewer)
  )
    return undefined;
  const other = members.find((key) => key !== viewer);
  const agent = choices.selectable.find((row) => row.pubkey === other);
  return agent && canMessageAgent(agent) ? agent.pubkey : undefined;
}

/** Whether this is the viewer's one-to-one DM and agent discovery has yet to
 * say if its other member is an agent of theirs: neither a known person (a
 * loaded kind-0 profile with no agent flag) nor a decided agent. A verified
 * name can arrive before the profile, so a name alone decides nothing. Until
 * it ends, a send can neither queue behind that agent nor safely go ahead of
 * the queue. Discovery that ended with an error decided nothing either. */
export function ownAgentDmPending(
  channel: Parameters<typeof ownAgentDm>[0],
  viewer: string | undefined,
  choices: Pick<AgentChoicesSnapshot, "selectable" | "pending"> &
    Partial<Pick<AgentChoicesSnapshot, "complete" | "error">>,
  profiles: ReadonlyMap<string, { isAgent?: boolean | undefined }>,
  /** Whether the identity's kind-0 profile is loaded. */
  metadata: (pubkey: string) => boolean,
): boolean {
  const failed = choices.complete === false && !!choices.error;
  if (!(choices.pending || failed) || ownAgentDm(channel, viewer, choices))
    return false;
  const members = channel?.members;
  if (
    channel?.channelType !== "dm" ||
    channel.archived ||
    !viewer ||
    members?.length !== 2 ||
    !members.includes(viewer)
  )
    return false;
  const other = members.find((key) => key !== viewer);
  if (!other) return false;
  const person = metadata(other) && !profiles.get(other)?.isAgent;
  return !person;
}
