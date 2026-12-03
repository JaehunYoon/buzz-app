import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { ComposerSession } from "../messages/composer-session";
import type { ChannelSummary } from "../relay/contracts";
import { useListedChannel } from "../relay/listed-channel";

type Roles = NonNullable<ComposerSession["memberAdministration"]>;

const none: ReadonlySet<string> = new Set();
const unsubscribed = () => () => {};
/** The members each session last read roles for, per channel. */
const refreshed = new WeakMap<Roles, Map<string, string>>();

/** The members the relay-signed roster marks Guest ("Viewing only"), straight
 * from the channel list, so no role read under way can hold an older roster.
 * Presentation only: the relay still decides who may post. A downloaded
 * roster the relay hasn't confirmed gives no guests. */
export function guestKeys(channel: ChannelSummary | undefined) {
  return channel && !channel.cached && channel.guests?.length
    ? new Set(channel.guests)
    : none;
}

/** `guestKeys` for a listed channel, following its roster. */
export function useChannelGuests(
  session: Pick<ComposerSession, "channels">,
  channelId: string | undefined,
) {
  // The store keeps `guests` while the Guests stay the same.
  const guests = useListedChannel(session.channels, channelId, (channel) =>
    channel && !channel.cached ? channel.guests : undefined,
  );
  return useMemo(() => (guests?.length ? new Set(guests) : none), [guests]);
}

/** Reads a channel's roles once the relay confirms its roster and again when
 * its members change, so a send knows whether the viewer can make a
 * Viewing-only agent a member. Who is Viewing only comes from
 * `useChannelGuests`, not from these roles. Like the members panel, it waits
 * out downloaded membership: role reads fail until the relay confirms it. */
export function useChannelRoles(
  session: ComposerSession,
  channelId: string | undefined,
) {
  const roles = session.memberAdministration;
  const state = useSyncExternalStore(
    roles?.subscribe ?? unsubscribed,
    () => (roles && channelId ? roles.snapshot(channelId) : undefined),
    () => (roles && channelId ? roles.snapshot(channelId) : undefined),
  );
  // What the roles depend on: who is in the channel, and the viewer's own
  // role there, which changes what they may do with the same members.
  const roster = useListedChannel(session.channels, channelId, (channel) =>
    channel && !channel.cached
      ? `${channel.viewerRole ?? ""}|${(channel.members ?? []).join(":")}`
      : undefined,
  );
  useEffect(() => {
    if (!roles || !channelId || roster === undefined) return;
    let asked = refreshed.get(roles);
    if (!asked) {
      asked = new Map();
      refreshed.set(roles, asked);
    }
    // The composer remounts often; read once per roster, but a read that
    // failed is not remembered, so a later visit tries again.
    if (asked.get(channelId) === roster) return;
    asked.set(channelId, roster);
    const forget = () => {
      if (asked.get(channelId) === roster) asked.delete(channelId);
    };
    let cancelled = false;
    let done = false;
    let wake: (() => void) | undefined;
    // The next change to this channel's roles, or leaving.
    const changed = () =>
      new Promise<void>((resolve) => {
        const stop = roles.subscribe(() => {
          stop();
          resolve();
        });
        wake = () => {
          stop();
          resolve();
        };
      });
    void (async () => {
      // A read asked for while another is under way returns at once, and that
      // one began before this roster existed. A read that ran leaves a new
      // state; otherwise wait out the one under way, then ask again.
      for (let attempt = 0; attempt < 3 && !cancelled; attempt++) {
        const before = roles.snapshot(channelId);
        await roles.refresh(channelId);
        if (roles.snapshot(channelId) !== before) break;
        await changed();
        // The read that just settled is still being released.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      // A failed read settles with an error state rather than rejecting.
      if (roles.snapshot(channelId).status === "error") forget();
      done = true;
    })().catch(forget);
    return () => {
      cancelled = true;
      wake?.();
      // Left before it was read: the next visit reads again.
      if (!done) forget();
    };
  }, [roles, channelId, roster]);
  // Session access invalidation can clear roles without changing the roster.
  const idle = state?.status === "idle";
  useEffect(() => {
    if (roles && channelId && roster !== undefined && idle)
      void roles.refresh(channelId).catch(() => {});
  }, [roles, channelId, roster, idle]);
}
