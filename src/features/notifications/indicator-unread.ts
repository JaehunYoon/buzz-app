import type { Communities } from "../communities/service";
import type { RelaySession } from "../relay/session";
import { communityDestination } from "../communities/destination";
import { activityUnread } from "../relay/inbox";
import { observeCommunityUnread, type UnreadGates } from "./community-unread";
import type { DockDot } from "./indicator";

/** Notification gates: only conversations they allow light the indicator. */
export type IndicatorGates = UnreadGates;
export type IndicatorDot = Readonly<{
  snapshot(): DockDot;
  subscribe(listener: () => void): () => void;
}>;

/** What the Activity tab counts as unread: its badge's rule and mutes. */
function observeCommunityActivity(
  session: RelaySession,
  scope: Readonly<{ viewer: string; communityOrigin: string }>,
  publish: (unread: boolean) => void,
  gates?: IndicatorGates,
) {
  const changed = () => {
    const preferences = session.sidebarPreferences.snapshot();
    const muted = new Set(
      preferences.cached ? undefined : preferences.data?.muted,
    );
    publish(
      activityUnread(
        session.unread.inbox(),
        muted,
        gates &&
          ((channelId) =>
            gates.allows({
              version: 1,
              kind: "conversation",
              scope,
              channelId,
            })),
      ),
    );
  };
  const stops = [
    session.unread.subscribeInbox(changed),
    session.sidebarPreferences.subscribe(changed),
    gates?.subscribe(changed) ?? (() => {}),
  ];
  changed();
  return () => {
    for (const stop of stops) stop();
  };
}

/** A host projection of the selected community's existing evidence, never a
 * count or a new read owner. */
export function bindUnreadIndicator(
  communities: Communities,
  project: (unread: boolean) => void,
  gates?: IndicatorGates,
  dot?: IndicatorDot,
) {
  let closed = false;
  let session: RelaySession | undefined;
  let identity = "";
  let previous: boolean | undefined;
  let stopObserving = () => {};
  const publish = (unread: boolean) => {
    if (unread === previous) return;
    previous = unread;
    project(unread);
  };
  const update = () => {
    if (closed) return;
    const client = communities.snapshot();
    const relay = communities.relay.snapshot();
    const mode = dot?.snapshot() ?? "unread";
    const next = `${client.viewer ?? ""}:${client.selected ?? ""}:${mode}`;
    const owned =
      relay.status === "ready" &&
      client.viewer &&
      relay.viewer === client.viewer &&
      client.memberships.some((item) => item.id === client.selected)
        ? relay.session
        : undefined;
    if (session === owned && identity === next) return;
    stopObserving();
    stopObserving = () => {};
    session = owned;
    identity = next;
    publish(false);
    if (!owned) return;
    const viewer = client.viewer as string;
    const communityOrigin = communityDestination(client.selected as string).url;
    stopObserving =
      mode === "activity"
        ? observeCommunityActivity(
            owned,
            { viewer, communityOrigin },
            publish,
            gates,
          )
        : observeCommunityUnread(
            owned,
            viewer,
            communityOrigin,
            (state) => publish(!!state?.unread),
            gates,
          );
  };
  const stop = communities.subscribe(update);
  const stopRelay = communities.relay.subscribe(update);
  const stopDot = dot?.subscribe(update) ?? (() => {});
  update();
  return () => {
    if (closed) return;
    closed = true;
    stop();
    stopRelay();
    stopDot();
    stopObserving();
    session = undefined;
    publish(false);
  };
}
