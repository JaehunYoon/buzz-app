import { useEffect, useReducer, useSyncExternalStore } from "react";
import type { ChannelQueries, OfficialChannels } from "../relay/contracts";

const none: OfficialChannels = Object.freeze({
  status: "unknown",
  channels: Object.freeze([]),
});
const PREVIEW_REFRESH_INTERVAL = 60_000;
const noSubscribe = () => () => {};

/** The community's official channels, read again each time `active` turns
 * on. A failed read leaves the last set, marked `stale`, for `retry`. */
export function useOfficialChannels(
  channels: Pick<
    ChannelQueries,
    | "readOfficial"
    | "refreshOfficialPreviews"
    | "officialChannels"
    | "officialGeneration"
    | "subscribeOfficial"
  >,
  active: boolean,
) {
  const {
    readOfficial,
    refreshOfficialPreviews,
    officialGeneration,
    subscribeOfficial,
  } = channels;
  const subscribe =
    active && subscribeOfficial ? subscribeOfficial : noSubscribe;
  const generation = useSyncExternalStore(
    subscribe,
    () => officialGeneration?.() ?? 0,
  );
  const official = useSyncExternalStore(subscribe, () =>
    active ? (channels.officialChannels?.() ?? none) : none,
  );
  const [attempt, retry] = useReducer((count: number) => count + 1, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry restarts the same read.
  useEffect(() => {
    if (!active || (officialGeneration?.() ?? 0) !== generation) return;
    const controller = new AbortController();
    readOfficial?.({ signal: controller.signal }).catch(() => {});
    return () => controller.abort();
  }, [active, attempt, generation, officialGeneration, readOfficial]);
  const hasPreviews = official.channels.some(
    (channel) => channel.viewerMembership?.joined === false,
  );
  useEffect(() => {
    if (!active || !hasPreviews || !refreshOfficialPreviews) return;
    const controller = new AbortController();
    const schedule = () =>
      setTimeout(() => {
        if ((officialGeneration?.() ?? 0) !== generation) return;
        void refreshOfficialPreviews(controller.signal)
          .catch(() => {})
          .finally(() => {
            if (!controller.signal.aborted) timer = schedule();
          });
      }, PREVIEW_REFRESH_INTERVAL);
    let timer = schedule();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    active,
    generation,
    hasPreviews,
    officialGeneration,
    refreshOfficialPreviews,
  ]);
  return { ...official, retry };
}
