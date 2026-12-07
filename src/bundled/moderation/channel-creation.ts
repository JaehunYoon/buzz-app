// Who may create shared channels in a community, from its public NIP-11
// document. Shapes the UI only: the relay refuses a shared channel from
// anyone the policy leaves out, so a stale answer can never grant creation.
import { useEffect, useSyncExternalStore } from "react";
import { communityRequest } from "../../features/communities/api";
import { readPublicRelayInfo } from "../../features/communities/community-icon";
import { maintainsCommunity } from "../../features/communities/roster";
import type { CommunityMembership } from "./membership";

export type ChannelCreation = "members" | "maintainers";

const TTL = 5 * 60_000;
type Snapshot = Readonly<{
  value?: ChannelCreation;
  supportsPolicyEdits?: boolean;
  supportsMaintainerGrants?: boolean;
  error?: string;
  nextReadAt: number;
}>;
type Entry = { snapshot?: Snapshot; read?: Promise<boolean> };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export function channelCreationFromInfo(info: unknown): ChannelCreation {
  return (info as { channel_creation?: unknown } | null)?.channel_creation ===
    "maintainers"
    ? "maintainers"
    : "members";
}

function loadChannelCreation(
  community: string,
  fresh = false,
): Promise<boolean> {
  const entry = entries.get(community) ?? {};
  entries.set(community, entry);
  if (entry.read) {
    if (fresh)
      return entry.read.then(() => loadChannelCreation(community, true));
    return entry.read;
  }
  if (
    !fresh &&
    entry.snapshot &&
    !entry.snapshot.error &&
    performance.now() < entry.snapshot.nextReadAt
  )
    return Promise.resolve(true);
  entry.read = readPublicRelayInfo(community, AbortSignal.timeout(12_000), {
    fresh,
  })
    .then(
      (info) => {
        entry.snapshot = {
          value: channelCreationFromInfo(info),
          supportsPolicyEdits:
            info.channel_creation === "members" ||
            info.channel_creation === "maintainers",
          supportsMaintainerGrants:
            Array.isArray(info.supported_extensions) &&
            info.supported_extensions.includes("buzz-community-maintainers"),
          nextReadAt: performance.now() + TTL,
        };
        return true;
      },
      () => {
        const value = entry.snapshot?.value;
        entry.snapshot = {
          ...(value === undefined ? {} : { value }),
          error: "Could not read who can create channels.",
          nextReadAt: performance.now() + TTL,
        };
        return false;
      },
    )
    .finally(() => {
      delete entry.read;
      notify();
    });
  return entry.read;
}

/** Sends the owner/admin kind 9037 change, then re-reads what the relay serves. */
export async function saveChannelCreation(
  community: string,
  value: ChannelCreation,
) {
  const receipt = await communityRequest<{
    accepted?: boolean;
    message?: string;
  }>(community, "settings", { channel_creation: value });
  if (!receipt.accepted)
    throw new Error(receipt.message || "The relay did not accept the change");
  if (!(await loadChannelCreation(community, true)))
    throw new Error(
      "The relay accepted the change, but its policy could not be refreshed.",
    );
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useChannelCreation(community: string | undefined) {
  const snapshot = useSyncExternalStore(subscribe, () =>
    community ? entries.get(community)?.snapshot : undefined,
  );
  useEffect(() => {
    if (community) void loadChannelCreation(community);
  }, [community]);
  useEffect(() => {
    if (!community || !snapshot) return;
    const timer = setTimeout(
      () => void loadChannelCreation(community),
      Math.max(0, Math.ceil(snapshot.nextReadAt - performance.now())),
    );
    return () => clearTimeout(timer);
  }, [community, snapshot]);
  return {
    policy: snapshot?.value,
    supportsPolicyEdits: snapshot?.supportsPolicyEdits === true,
    supportsMaintainerGrants: snapshot?.supportsMaintainerGrants === true,
    readError: snapshot?.error,
    retry: () => community && loadChannelCreation(community, true),
  };
}

/**
 * Whether the viewer may create shared channels, or why not. Unknown policy
 * or roster leaves creation offered: the relay still decides.
 */
export function useSharedChannelCreation(
  community: string | undefined,
  membership: CommunityMembership | undefined,
): { allowed: boolean; reason?: string } {
  const { policy } = useChannelCreation(community);
  const requiredMembership = policy === "maintainers" ? membership : undefined;
  const roster = useSyncExternalStore(
    requiredMembership?.subscribe ?? subscribe,
    () => requiredMembership?.snapshot(),
  );
  useEffect(() => requiredMembership?.ensure(), [requiredMembership]);
  if (
    roster?.status !== "ready" ||
    !roster.members ||
    maintainsCommunity(roster.self)
  )
    return { allowed: true };
  return {
    allowed: false,
    reason:
      "Only community maintainers, admins and the owner can create shared channels here. You can create a private channel for yourself.",
  };
}
