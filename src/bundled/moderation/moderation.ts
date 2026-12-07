// Community moderation from the message menu. The roster only shapes the menu;
// the relay authorizes every removal and timeout.
import { communityRequest } from "../../features/communities/api";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import { MODERATOR, type Member } from "./api";

const rank = (member: Member | undefined) => {
  if (member?.role === "owner") return 3;
  if (member?.role === "admin") return 2;
  return member?.grants.includes(MODERATOR) ? 1 : 0;
};

export type ModerationMode = "remove" | "timeout";

export const mayRemoveInChannel = (channel: ChannelSummary | undefined) =>
  !!channel &&
  !channel.archived &&
  !channel.cached &&
  !channel.readOnly &&
  (channel.viewerRole === "owner" || channel.viewerRole === "admin");

export function subscribeModerationChannels(
  relay: RelayData,
  listener: () => void,
) {
  const currentChannels = () => {
    const connection = relay.snapshot();
    return connection.status === "ready"
      ? connection.session.channels
      : undefined;
  };
  let channels = currentChannels();
  let stopChannels = channels?.subscribeList(listener);
  const stopRelay = relay.subscribe(() => {
    const nextChannels = currentChannels();
    if (channels !== nextChannels) {
      stopChannels?.();
      channels = nextChannels;
      stopChannels = channels?.subscribeList(listener);
    }
    listener();
  });
  return () => {
    stopRelay();
    stopChannels?.();
  };
}

export const mayModerate = (
  mode: ModerationMode,
  actor: Member | undefined,
  target: Member | undefined,
) => {
  const actorRank = rank(actor);
  return (
    actorRank > rank(target) &&
    (mode === "remove" || actorRank > 1 || target !== undefined)
  );
};

export type ModerationChange =
  | { action: "remove"; channel: string; event: string; reason?: string }
  | { action: "timeout"; pubkey: string; until: number; reason?: string }
  | { action: "untimeout"; pubkey: string };

export async function moderate(community: string, change: ModerationChange) {
  const receipt = await communityRequest<{
    accepted?: boolean;
    message?: string;
  }>(community, "moderation", change);
  if (!receipt.accepted)
    throw new Error(receipt.message || "The relay did not accept the change");
}
