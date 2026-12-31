// Share an agent: send or export it, or list it in its community's Marketplace.
import {
  agentListing,
  catalogContent,
  shareable,
  snapshotJson,
  snapshotPng,
} from "../../features/agents/agent-share";
import { snapshotAttention } from "../../features/agents/snapshot-attention";
import type { Agent, RegisteredAgentType } from "../../features/agents/service";
import { cardModel, drawShareCard } from "../../features/agents/share-card";
import { agentCardColor } from "../../features/agents/agent-card-color";
import {
  type SharedAgent,
  sharedAgents,
} from "../../features/agents/shared-agents";
import type { RelaySession } from "../../features/relay/session";
import { bundledPoster } from "../../features/agents/avatar-packs";
import { useMarketplaceListing } from "./MarketplaceListing";
import { ARTWORK_MS, loadPicture, message, ShareDialog } from "./ShareDialog";

/** The model the agent runs, as its harness names it, including the default
 * it runs when none is chosen; its summary when the harness can't say. */
async function modelOf(agent: Agent, type: RegisteredAgentType | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([
      type?.models?.(agent),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ARTWORK_MS);
      }),
    ]);
    const label = found?.models.find(
      (model) => model.id === found.current,
    )?.label;
    if (label) return label;
  } catch {
    // Its summary stands in.
  } finally {
    clearTimeout(timer);
  }
  try {
    return type?.summary?.(agent) ?? "";
  } catch {
    return "";
  }
}

/** The agent's card as PNG bytes. A picture whose origin keeps the card from
 * being read back gives way to the agent's initial; a card that can't be
 * drawn at all leaves the snapshot without artwork. */
async function cardArt(
  agent: Agent,
  type: RegisteredAgentType | undefined,
  session: RelaySession,
) {
  const [picture, model] = await Promise.all([
    loadPicture(agent.picture, session),
    modelOf(agent, type),
  ]);
  const harness = type?.title ?? "";
  const accentColor = agentCardColor(agent.pubkey, picture);
  for (const art of picture ? [picture, undefined] : [undefined]) {
    try {
      const card = await drawShareCard({
        name: agent.name,
        harness,
        model: cardModel(harness, model),
        picture: art,
        accentColor,
      });
      return {
        bytes: new Uint8Array(await card.arrayBuffer()),
        accentColor,
        portrait:
          art && agent.picture ? bundledPoster(agent.picture) : undefined,
      };
    } catch {
      // Try without the picture, then give up.
    }
  }
  return undefined;
}

export function AgentShareDialog({
  agent,
  type,
  session,
  onViewListing,
  onClose,
}: {
  agent: Agent;
  type: RegisteredAgentType | undefined;
  session: RelaySession;
  /** Opens the agent as the Marketplace lists it. */
  onViewListing?: ((agent: SharedAgent) => void) | undefined;
  onClose(): void;
}) {
  // A share is a copy: edits reach the Marketplace only when it is updated.
  let definition: ReturnType<typeof shareable> | undefined;
  let refused = "";
  try {
    definition = shareable(agent, type);
  } catch (reason) {
    refused = message(reason);
  }
  const current = definition && catalogContent(definition);
  const listing = useMarketplaceListing({
    session,
    name: agent.name,
    address: agentListing(agent.owner, agent.pubkey),
    content: current,
    note: "Anyone in this community can add a copy, instructions included. Memories and chats stay with you.",
    onView:
      onViewListing &&
      ((head) => {
        const [listed] = sharedAgents([head]);
        if (listed) onViewListing(listed);
      }),
    onClose,
  });
  return (
    <ShareDialog
      noun="agent"
      name={agent.name}
      source={`agent-share:${agent.pubkey}`}
      content={current}
      artKey={agent.picture}
      file={
        definition && {
          png: (artwork) => snapshotPng(definition, artwork),
          // Only an exported JSON file carries the agent's attention: a card
          // sent to people or a channel shares the agent, not what wakes it.
          json: () =>
            new Blob(
              [snapshotJson(definition, snapshotAttention(agent.attention))],
              { type: "application/json" },
            ),
        }
      }
      art={() => cardArt(agent, type, session)}
      refused={refused}
      session={session}
      done={listing.done}
      onClose={onClose}
    >
      {listing.controls}
    </ShareDialog>
  );
}
