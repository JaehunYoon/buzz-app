import type { EventData } from "../../features/relay/events";
import type { RelayData } from "../../features/relay/service";
import { communityFromScope } from "../../features/relay/gifs";
import {
  MEMBERSHIP_KIND,
  MODERATOR,
  membersFromSnapshot,
  type Member,
  type Role,
} from "./api";

export type MembershipSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  members: readonly Member[] | null;
  role?: Role;
  /** The viewer's own roster entry, with its grants. */
  self?: Member;
  refreshing: boolean;
  error?: string;
}>;

const initial: MembershipSnapshot = Object.freeze({
  status: "idle",
  members: null,
  refreshing: false,
});
const INITIAL_READ_RETRY_MS = 1_000;
const MAX_READ_RETRY_MS = 30_000;
const newestFirst = (a: EventData, b: EventData) =>
  b.created_at - a.created_at || a.id.localeCompare(b.id);
const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** One verified community roster owner shared by Settings navigation and content. */
export function createCommunityMembership(relay: RelayData) {
  let value = initial;
  let key = "";
  let latestRoster: EventData | undefined;
  let controller: AbortController | undefined;
  let explicitRefresh = false;
  let disposed = false;
  let demands = 0;
  let stopLive: (() => void) | undefined;
  let refreshAfterRead = false;
  let cancellationRetried = "";
  const listeners = new Set<() => void>();
  const publish = (next: MembershipSnapshot) => {
    value = Object.freeze(next);
    for (const listener of listeners) listener();
  };
  const current = () => {
    const connection = relay.snapshot();
    const nextKey = `${connection.generation}:${connection.status === "ready" ? (connection.scope ?? "") : ""}`;
    if (nextKey !== key) {
      key = nextKey;
      controller?.abort();
      stopLive?.();
      stopLive = undefined;
      refreshAfterRead = false;
      value = initial;
      latestRoster = undefined;
    }
    return connection;
  };
  const publishRoster = (
    event: EventData | undefined,
    author: string,
    viewer: string,
    refreshing = false,
  ) => {
    const members = event ? membersFromSnapshot(event, author) : null;
    if (event) latestRoster = event;
    const self = members?.find((member) => member.pubkey === viewer);
    publish({
      status: "ready",
      members,
      ...(self ? { role: self.role, self } : {}),
      refreshing,
    });
  };
  const load = async ({
    fresh = false,
    reacquired = false,
    retryDelay = INITIAL_READ_RETRY_MS,
    recovery = false,
  } = {}) => {
    const connection = current();
    if (
      disposed ||
      connection.status !== "ready" ||
      !connection.scope ||
      !connection.viewer
    )
      return;
    const viewer = connection.viewer;
    if (demands && !stopLive) {
      const session = connection.session;
      const subscribedKey = key;
      const stopEvents = session.subscribeLive(
        ({ events }) => {
          if (disposed || !demands || subscribedKey !== key) return;
          const author = session.relayAuthor;
          if (!author) return;
          const latest = events
            .filter(
              (event) =>
                event.kind === MEMBERSHIP_KIND && event.pubkey === author,
            )
            .sort(newestFirst)[0];
          if (
            !latest ||
            (latestRoster && newestFirst(latest, latestRoster) >= 0)
          )
            return;
          const confirming = explicitRefresh && value.refreshing;
          if (!confirming) controller?.abort();
          publishRoster(latest, author, viewer, confirming);
        },
        { replay: true },
      );
      const membershipIsLive = () => {
        const state = session.live?.snapshot();
        return (
          state?.status === "connected" &&
          state.routes.some(
            (route) => route.id === "membership" && route.status === "live",
          )
        );
      };
      let wasLive = membershipIsLive();
      const stopStatus = session.live?.subscribe(() => {
        const isLive = membershipIsLive();
        const established = isLive && !wasLive;
        wasLive = isLive;
        if (!established || disposed || !demands || subscribedKey !== key)
          return;
        if (value.refreshing) refreshAfterRead = true;
        else void load({ fresh: true, recovery: true });
      });
      stopLive = () => {
        stopEvents();
        stopStatus?.();
      };
    }
    if (
      !fresh &&
      (value.status === "loading" || (value.status === "ready" && !reacquired))
    )
      return;
    controller?.abort();
    const owner = new AbortController();
    controller = owner;
    refreshAfterRead = false;
    explicitRefresh = fresh && !recovery;
    const capturedKey = key;
    const retained = value.status === "ready" ? value.members : null;
    publish({
      status: retained ? "ready" : "loading",
      members: retained,
      ...(value.role ? { role: value.role } : {}),
      ...(value.self ? { self: value.self } : {}),
      refreshing: true,
    });
    try {
      const community = communityFromScope(connection.scope);
      if (!community) throw new Error("Choose a connected community");
      const author = connection.session.relayAuthor;
      if (!author) throw new Error("Community authority unavailable");
      const events = await connection.session.read(
        [{ kinds: [MEMBERSHIP_KIND], authors: [author], limit: 1 }],
        { fresh: true, signal: owner.signal },
      );
      if (owner.signal.aborted || capturedKey !== key) return;
      const latest = [...events].sort(newestFirst)[0];
      if (latestRoster && (!latest || newestFirst(latest, latestRoster) > 0)) {
        publish({ ...value, refreshing: false });
        return;
      }
      publishRoster(latest, author, viewer);
    } catch (reason) {
      if (owner.signal.aborted || capturedKey !== key || disposed) return;
      if (
        reason instanceof DOMException &&
        reason.name === "AbortError" &&
        cancellationRetried !== capturedKey
      ) {
        cancellationRetried = capturedKey;
        return load({ fresh: true, recovery });
      }
      publish({
        status: value.members ? "ready" : "error",
        members: value.members,
        ...(value.role ? { role: value.role } : {}),
        ...(value.self ? { self: value.self } : {}),
        refreshing: false,
        error: `Could not load members: ${message(reason)}`,
      });
      if ((!retained || recovery) && demands) {
        setTimeout(() => {
          if (demands && !owner.signal.aborted && controller === owner)
            void load({
              fresh: true,
              recovery,
              retryDelay: Math.min(retryDelay * 2, MAX_READ_RETRY_MS),
            });
        }, retryDelay);
      }
    } finally {
      if (refreshAfterRead && controller === owner && demands && !disposed) {
        refreshAfterRead = false;
        void load({ fresh: true, recovery: true });
      }
    }
  };
  const relayChanged = () => {
    const before = key;
    const connection = current();
    for (const listener of listeners) listener();
    if (before !== key && demands && connection.status === "ready") void load();
  };
  const stop = relay.subscribe(relayChanged);
  return {
    snapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure() {
      const reacquired = demands === 0;
      demands++;
      void load({ reacquired });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        demands--;
        if (!demands) {
          stopLive?.();
          stopLive = undefined;
          refreshAfterRead = false;
        }
      };
    },
    refresh: () => load({ fresh: true }),
    dispose() {
      disposed = true;
      stop();
      stopLive?.();
      controller?.abort();
      listeners.clear();
    },
  };
}

export type CommunityMembership = ReturnType<typeof createCommunityMembership>;
export const canManageMembership = (snapshot: MembershipSnapshot) =>
  snapshot.status === "ready" &&
  (snapshot.role === "owner" || snapshot.role === "admin");
/** Owners and admins manage the roster; moderators use only the message actions. */
export const canUseModeration = (snapshot: MembershipSnapshot) =>
  canManageMembership(snapshot) ||
  (snapshot.status === "ready" && !!snapshot.self?.grants.includes(MODERATOR));
