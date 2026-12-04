import { useEffect, useState } from "react";
import type { RelaySession } from "../relay/session";
import {
  huddleDiscoveryFilters,
  readHuddleDiscovery,
  recentHuddles,
} from "./discovery";
import type { EventData } from "../relay/events";
import { huddleLifecycle } from "./lifecycle";

/** Incoming room evidence belongs to the viewed conversation, not the local call. */
export function useIncomingHuddle(
  session: RelaySession | undefined,
  parent: string,
  root?: string,
) {
  const [state, setState] = useState<{
    session: RelaySession;
    parent: string;
    root?: string;
    room: { id: string; participants: number } | undefined;
  }>();
  useEffect(() => {
    if (!session) return;
    const filters = huddleDiscoveryFilters(parent);
    const view = session.observe([
      ...filters,
      { kinds: [48101, 48102], "#h": [parent], limit: 200 },
    ]);
    const abort = new AbortController();
    let extra: readonly EventData[] = [];
    let scanned: string | undefined;
    let attempted: ReturnType<typeof view.snapshot> | undefined;
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      const snapshot = view.snapshot();
      const tail = filters.map((filter) => {
        const matching = snapshot.events.filter((event) =>
          filter.kinds?.includes(event.kind),
        );
        return matching.length >= filter.limit
          ? matching.at(-1)?.id
          : undefined;
      });
      const cursor = tail.join(":");
      if (
        snapshot.status === "ready" &&
        tail.some(Boolean) &&
        !loading &&
        cursor !== scanned &&
        snapshot !== attempted
      ) {
        attempted = snapshot;
        loading = true;
        void readHuddleDiscovery(session, parent, abort.signal, snapshot.events)
          .then(
            (events) => {
              if (abort.signal.aborted) return;
              scanned = cursor;
              extra = events;
            },
            () => {},
          )
          .finally(() => {
            loading = false;
            // A refresh can finish while the earlier page request is pending.
            // Recheck new snapshots without retrying the same failed snapshot.
            if (!abort.signal.aborted) update();
          });
      }
      const events = [
        ...new Map(
          [...snapshot.events, ...extra].map((event) => [event.id, event]),
        ).values(),
      ];
      const now = Date.now() / 1000;
      // A failed finite refresh does not invalidate verified live evidence.
      const room = recentHuddles(events, parent, session.relayAuthor).find(
        (candidate) => candidate.root === root,
      );
      setState({
        session,
        parent,
        ...(root && { root }),
        room: room && {
          id: room.id,
          participants: huddleLifecycle(
            events,
            room.id,
            parent,
            session.relayAuthor,
          ).participants.length,
        },
      });
      if (room)
        timer = setTimeout(update, (room.startedAt + 3600 - now) * 1000);
    };
    const stop = view.subscribe(update);
    update();
    void view.refresh();
    return () => {
      abort.abort();
      clearTimeout(timer);
      stop();
      view.dispose();
    };
  }, [session, parent, root]);
  return state?.session === session &&
    state?.parent === parent &&
    state?.root === root
    ? state.room
    : undefined;
}
