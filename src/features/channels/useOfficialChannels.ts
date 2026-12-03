import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ChannelQueries, OfficialChannels } from "../relay/contracts";

const none: OfficialChannels = Object.freeze({
  status: "unknown",
  channels: Object.freeze([]),
});
const noSubscribe = () => () => {};

/** The community's official channels, read again each time `active` turns
 * on. A failed read leaves the last set, marked `stale`, for `retry`. */
export function useOfficialChannels(
  channels: Pick<
    ChannelQueries,
    | "readOfficial"
    | "officialChannels"
    | "officialGeneration"
    | "subscribeOfficial"
  >,
  active: boolean,
) {
  const { readOfficial, officialGeneration, subscribeOfficial } = channels;
  const subscribe =
    active && subscribeOfficial ? subscribeOfficial : noSubscribe;
  const generation = useSyncExternalStore(
    subscribe,
    () => officialGeneration?.() ?? 0,
  );
  const official = useSyncExternalStore(subscribe, () =>
    active ? (channels.officialChannels?.() ?? none) : none,
  );
  const read = useCallback(
    (signal?: AbortSignal) => {
      if ((officialGeneration?.() ?? 0) === generation)
        readOfficial?.({ signal }).catch(() => {});
    },
    [generation, officialGeneration, readOfficial],
  );
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    read(controller.signal);
    return () => controller.abort();
  }, [active, read]);
  return { ...official, retry: () => read() };
}
