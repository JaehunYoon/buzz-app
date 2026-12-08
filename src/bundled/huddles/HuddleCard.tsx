import { useEffect, useState, useSyncExternalStore } from "react";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import type { Huddles } from "../../features/huddle/service";
import { huddleLifecycle } from "../../features/huddle/lifecycle";
import { readEventPages } from "../../features/relay/event-pages";
import type { EventData } from "../../features/relay/events";
import { HeadphonesIcon, PhoneEndIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { useRelayConnection } from "../../features/relay/react";
import { useHuddleJoin } from "./HuddleJoinDialog";
import { HuddleAvatarStack } from "./HuddleAvatarStack";
import styles from "./HuddleCard.module.css";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const huddleTarget = (parent: string, room: string) =>
  `buzz://huddle/${room}?parent=${parent}`;
export function parseHuddleTarget(target: string) {
  try {
    const url = new URL(target),
      room = url.pathname.slice(1),
      parent = url.searchParams.get("parent") ?? "";
    if (
      url.protocol === "buzz:" &&
      url.hostname === "huddle" &&
      uuid.test(room) &&
      uuid.test(parent) &&
      room !== parent
    )
      return { room, parent };
  } catch {
    /* Not a Huddle panel target. */
  }
  return undefined;
}
const duration = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
export function HuddleCard({
  message,
  open,
  relay,
  huddles,
  showWindow,
}: {
  message: ChannelMessage;
  open?: ((target: string) => boolean) | undefined;
  relay: RelayData;
  huddles: Huddles;
  showWindow(): Promise<void>;
}) {
  const connection = useRelayConnection(relay);
  const call = useSyncExternalStore(huddles.subscribe, huddles.snapshot);
  const [history, setHistory] = useState<ReturnType<typeof huddleLifecycle>>({
    participants: [],
    startedAt: undefined,
    endedAt: undefined,
  });
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const room = message.huddle?.room ?? "";
  const join = useHuddleJoin(huddles, `${connection.scope}:${room}`);
  const current =
    call.room === room &&
    call.destination?.scope === connection.scope &&
    call.phase === "connected";
  const threaded = message.huddle?.threaded === true;
  const advertisedEnd =
    message.huddle?.state === "ended" || message.huddle?.endedAt !== undefined;
  useEffect(() => {
    setLoaded(false);
    const abort = new AbortController();
    const session = connection.session;
    let fallback: readonly EventData[] = [];
    let attempts = 0;
    let lookingUp = false;
    let fallbackComplete = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const view = session.observe([
      {
        kinds: [48100, 48101, 48102, 48103],
        "#h": [message.channelId],
        limit: 200,
      },
    ]);
    const update = () => {
      const state = view.snapshot();
      const lifecycle = huddleLifecycle(
        [...state.events, ...fallback].filter(
          (event) =>
            !threaded ||
            event.kind !== 48100 ||
            event.pubkey === message.authorId,
        ),
        room,
        message.channelId,
        session.relayAuthor,
      );
      setHistory(lifecycle);
      const settled = state.status === "ready" || state.status === "error";
      const linked = lifecycle.cardId === message.id;
      setLoaded(settled);
      const expiryCutoff = Date.now() / 1000 - 3600;
      const expired = message.createdAt <= expiryCutoff;
      const ended = lifecycle.endedAt !== undefined;
      if (
        !settled ||
        fallbackComplete ||
        !threaded ||
        linked ||
        lookingUp ||
        retry !== undefined ||
        attempts >= 3
      )
        return;
      lookingUp = true;
      attempts++;
      // Participation traffic can crowd out both announcements. Read each
      // kind separately, with the same authority used by the lifecycle fold.
      const read = (filters: Parameters<typeof session.readRemote>[0]) =>
        session.readRemote(filters, {
          signal: abort.signal,
          priority: "foreground",
        });
      const scope = {
        "#h": [message.channelId],
        since: message.createdAt,
        limit: 30,
      };
      const endAuthors =
        session.relayAuthor && session.relayAuthor !== message.authorId
          ? [message.authorId, session.relayAuthor]
          : [message.authorId];
      void (async () => {
        const readEnds = async () => {
          if (!ended)
            fallback = await readEventPages(read, {
              ...scope,
              kinds: [48103],
              authors: endAuthors,
            });
        };
        // Check for ends before exposing a recovered start that can offer Join.
        if (!expired) await readEnds();
        const starts = await readEventPages(read, {
          ...scope,
          until: message.createdAt + 3600,
          kinds: [48100],
          authors: [message.authorId],
        });
        // The card can be timestamped before the start announcement.
        if (expired) {
          const start = huddleLifecycle(starts, room, message.channelId);
          if (start.startedAt !== undefined && start.startedAt > expiryCutoff)
            await readEnds();
        }
        return [...starts, ...fallback];
      })().then(
        (events) => {
          if (abort.signal.aborted) return;
          lookingUp = false;
          fallbackComplete = true;
          fallback = events;
          update();
        },
        () => {
          if (abort.signal.aborted) return;
          lookingUp = false;
          if (attempts < 3) {
            retry = setTimeout(() => {
              retry = undefined;
              update();
            }, attempts * 1000);
          }
          update();
        },
      );
    };
    const stop = view.subscribe(update);
    update();
    void view.refresh();
    return () => {
      abort.abort();
      clearTimeout(retry);
      stop();
      view.dispose();
    };
  }, [
    connection.session,
    message.authorId,
    message.channelId,
    message.createdAt,
    message.id,
    room,
    threaded,
  ]);
  const endedAt = message.huddle?.endedAt ?? history.endedAt;
  const ended = advertisedEnd || endedAt !== undefined;
  // A standalone start row is itself a relay-verified announcement. A
  // threaded card needs a separate start that links back to the card.
  const start =
    history.startedAt ??
    (message.huddle?.state === "started" && !message.huddle.threaded
      ? message.createdAt
      : undefined);
  const linked = !threaded || history.cardId === message.id;
  const withinWindow = start !== undefined && now - start < 3600;
  const active =
    !ended && (current || (loaded && linked && withinWindow && start <= now));
  const finished =
    ended ||
    (loaded &&
      linked &&
      start !== undefined &&
      !active &&
      (!threaded || !withinWindow));
  const ticking = active || (threaded && linked && withinWindow && !ended);
  useEffect(() => {
    if (!ticking) return;
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const people = current ? call.participants : history.participants;
  const parent = connection.session.channels
    .list()
    .channels.find((c) => c.id === message.channelId);
  const busy = ["connecting", "connected", "leaving"].includes(call.phase);
  return (
    <section
      className={styles.card}
      aria-label={finished ? "Huddle ended" : "Huddle"}
    >
      <div
        className={styles.status}
        data-ended={finished || undefined}
        aria-hidden="true"
      >
        {active ? (
          <span className={styles.wave}>
            <i />
            <i />
            <i />
            <i />
            <i />
          </span>
        ) : finished ? (
          <PhoneEndIcon size={22} />
        ) : (
          <HeadphonesIcon size={22} />
        )}
      </div>
      <div className={styles.details}>
        <strong>
          {finished ? "Huddle ended" : active ? "Huddle in progress" : "Huddle"}
        </strong>
        <div className={`${styles.summary} text-secondary`}>
          {(active || endedAt !== undefined) && (
            <time>
              {duration(
                Math.max(0, (endedAt ?? now) - (start ?? message.createdAt)),
              )}
            </time>
          )}
          {people.length > 0 && (
            <HuddleAvatarStack participants={people} relay={relay} />
          )}
        </div>
      </div>
      <div className={styles.actions}>
        {active && (
          <Button
            size="sm"
            variant="subtle"
            disabled={
              !current &&
              (busy ||
                !parent ||
                parent.readOnly ||
                parent.archived ||
                !connection.viewer ||
                !connection.scope ||
                !huddles.canJoin(connection.scope, room))
            }
            onClick={() => {
              if (current) {
                void showWindow().catch(() => {});
                return;
              }
              if (!parent || !connection.viewer || !connection.scope) return;
              join.ask(
                {
                  scope: connection.scope,
                  viewer: connection.viewer,
                  relayUrl: connection.scope.slice(0, -65),
                  channelId: message.channelId,
                  channelName: parent.name,
                },
                room,
                () =>
                  relay.snapshot().scope === connection.scope &&
                  huddles.canJoin(connection.scope ?? "", room),
              );
            }}
          >
            {current ? "Open" : "Join"}
          </Button>
        )}
        {finished &&
          open &&
          (!threaded || (linked && !history.transcriptsInOrigin)) && (
            <Button
              size="sm"
              variant="subtle"
              onClick={() => open(huddleTarget(message.channelId, room))}
            >
              View
            </Button>
          )}
      </div>
      {active && join.dialog}
    </section>
  );
}
