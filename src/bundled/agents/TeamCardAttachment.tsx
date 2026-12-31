// A team card sent in a conversation, in the message's preview rail, with an
// explicit Add team action.
import { useRef } from "react";
import { plural } from "../../features/agents/attention";
import { useAgents } from "../../features/agents/react";
import type { Agents } from "../../features/agents/service";
import { readTeamSnapshot } from "../../features/agents/team-share";
import type {
  AttachmentRendererProps,
  CardSizes,
} from "../../features/conversation/contracts";
import type { Navigation } from "../../features/navigation/controller";
import type { Attachment } from "../../features/relay/contracts";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import { RobotIcon } from "../../shared/design-system/icons";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { AgentCardBackdrop, TeamCrew } from "./AgentCard";
import cardStyles from "./AgentCard.module.css";
import styles from "./AgentCardAttachment.module.css";
import { teamTarget } from "./routes";
import { NotCardPicture, SharedCard, useSharedCard } from "./SharedCard";
import { TeamImportDialog } from "./TeamImportDialog";

const CARD = /\.team\.png$/i;

/** Share names team cards `<name>.team.png`. */
export const isTeamCard = (attachment: Attachment) =>
  attachment.kind === "image" && CARD.test(attachment.name ?? "");

/** Wider than an agent's card, for the row of portraits beside the text. */
export const teamCardSizes = (): CardSizes => ({
  small: true,
  large: { aspect: 2 },
  prefer: "large",
});

export function TeamCardAttachment({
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
  /** Opens a team of yours on the Agents page, or a Settings section; absent,
   * nothing offers to. */
  navigator?: Navigation | undefined;
}) {
  const connection = useRelayConnection(relay);
  const { types } = useAgents(agents);
  const card = useSharedCard(source, readTeamSnapshot);
  const { shared } = card;
  const trigger = useRef<HTMLButtonElement>(null);
  const notify = useToastNotification();
  const fileName = (attachment.name ?? "").replace(CARD, "") || "Team";
  if (shared === null)
    return <NotCardPicture source={source} name={fileName} />;
  const community =
    connection.status === "ready" ? connection.origin : undefined;
  const members = shared?.members ?? [];
  const names = members.map((member) => member.name).join(", ");
  const [first] = members;
  return (
    <>
      <SharedCard
        card={card}
        source={source}
        size={size}
        onRemove={onRemove}
        add="Add team"
        trigger={trigger}
        name={shared?.name ?? fileName}
        caption={names || undefined}
        icon={<RobotIcon size={20} aria-hidden="true" />}
        artwork={
          first && (
            <>
              <AgentCardBackdrop agent={first} community={community} />
              <span className={styles.crew}>
                <TeamCrew
                  members={members.map((member) => ({ ...member, community }))}
                />
              </span>
            </>
          )
        }
        detail={
          names && (
            <span className={cardStyles.detailText}>
              {plural(members.length, "agent")}: {names}
            </span>
          )
        }
        description={shared?.instructions}
      />
      {card.adding && shared && (
        <TeamImportDialog
          shared={shared}
          agents={agents}
          types={types.filter((type) => !type.remote)}
          onImported={(team) => {
            card.close();
            notify(
              `Added ${team.name} to your teams.`,
              "success",
              navigator && {
                label: "Open",
                onClick: () => void navigator.open(teamTarget(team.id)),
              },
            );
          }}
          openSettings={
            navigator &&
            ((section) =>
              void navigator.open({ version: 1, kind: "settings", section }))
          }
          onClose={card.close}
          finalFocus={trigger}
        />
      )}
    </>
  );
}
