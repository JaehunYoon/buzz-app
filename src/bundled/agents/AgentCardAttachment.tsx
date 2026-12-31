// An agent card sent in a conversation, in the message's preview rail: the
// Marketplace's card laid out wide in the large slot, or a small card, each
// with an explicit Add agent action.
import { useRef } from "react";
import { readSnapshot } from "../../features/agents/agent-share";
import { useAgents } from "../../features/agents/react";
import type { Agent, Agents } from "../../features/agents/service";
import type {
  AttachmentRendererProps,
  CardSizes,
} from "../../features/conversation/contracts";
import { ModelIcon } from "../../features/agents/ModelPicker";
import { RobotIcon } from "../../shared/design-system/icons";
import type { Navigation } from "../../features/navigation/controller";
import type { Attachment } from "../../features/relay/contracts";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { SharedImportDialog } from "./AgentBrowse";
import {
  AgentCardBackdrop,
  AgentPortrait,
  useAgentPortraitSource,
} from "./AgentCard";
import cardStyles from "./AgentCard.module.css";
import styles from "./AgentCardAttachment.module.css";
import { agentTarget } from "./routes";
import { NotCardPicture, SharedCard, useSharedCard } from "./SharedCard";

const CARD = /\.agent\.png$/i;

/** Share names agent cards `<name>.agent.png`. */
export const isAgentCard = (attachment: Attachment) =>
  attachment.kind === "image" && CARD.test(attachment.name ?? "");

/** Landscape, so the card is wide enough for its text beside the portrait,
 * and large because the card is the agent itself. */
export const agentCardSizes = (): CardSizes => ({
  small: true,
  large: { aspect: 1.6 },
  prefer: "large",
});

export function AgentCardAttachment({
  attachment,
  source,
  onRemove,
  size,
  agents,
  relay,
  navigator,
}: AttachmentRendererProps & {
  agents: Agents;
  relay: RelayData;
  /** Opens an agent of yours on the Agents page, or a Settings section;
   * absent, nothing offers to. */
  navigator?: Navigation | undefined;
}) {
  const connection = useRelayConnection(relay);
  const { types } = useAgents(agents);
  const card = useSharedCard(source, readSnapshot);
  const { shared } = card;
  const trigger = useRef<HTMLButtonElement>(null);
  const notify = useToastNotification();
  const opener = (agent: Agent) =>
    navigator && (() => void navigator.open(agentTarget(agent.pubkey)));
  const name = (attachment.name ?? "").replace(CARD, "") || "Agent";
  const community =
    connection.status === "ready" ? connection.origin : undefined;
  const shown = shared ?? { name, model: "" };
  const portrait = useAgentPortraitSource(shown, community);
  if (shared === null) return <NotCardPicture source={source} name={name} />;
  return (
    <>
      <SharedCard
        card={card}
        source={source}
        size={size}
        onRemove={onRemove}
        add="Add agent"
        trigger={trigger}
        name={shown.name}
        caption={shown.model || undefined}
        picture={portrait.pack?.preview ?? portrait.src}
        icon={<RobotIcon size={20} aria-hidden="true" />}
        artwork={
          <>
            <AgentCardBackdrop agent={shown} community={community} />
            <span
              className={`${cardStyles.portrait} ${styles.portrait}`}
              aria-hidden="true"
            >
              <AgentPortrait agent={shown} community={community} />
            </span>
          </>
        }
        detail={
          shown.model && (
            <>
              <ModelIcon model={shown.model} />
              <span className={cardStyles.detailText}>{shown.model}</span>
            </>
          )
        }
        description={shared?.instructions}
      />
      {card.adding && shared && (
        <SharedImportDialog
          shared={shared}
          agents={agents}
          types={types.filter((type) => !type.remote)}
          onImported={(agent) => {
            card.close();
            const show = opener(agent);
            notify(
              `Added ${agent.name} to your agents.`,
              "success",
              show && { label: "Open", onClick: show },
            );
          }}
          {...(navigator && {
            onOpen: (agent: Agent) => {
              card.close();
              opener(agent)?.();
            },
            openSettings: (section: string) =>
              void navigator.open({ version: 1, kind: "settings", section }),
          })}
          onClose={card.close}
          finalFocus={trigger}
        />
      )}
    </>
  );
}
