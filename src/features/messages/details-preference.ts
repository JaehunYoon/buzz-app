import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

export type DetailsDisplay = "collapsed" | "open";

/** A device-local open-or-collapsed choice, kept active even when this device
 * can't save it. */
function displayPreference(
  preferenceKey: string,
  changedEvent: string,
  fallback: DetailsDisplay,
) {
  let unsavedPreference: DetailsDisplay | undefined;
  const read = (): DetailsDisplay => {
    if (unsavedPreference !== undefined) return unsavedPreference;
    try {
      const saved = localStorage.getItem(preferenceKey);
      return saved === "collapsed" || saved === "open" ? saved : fallback;
    } catch {
      return fallback;
    }
  };
  const subscribe = (listener: () => void) => {
    const storage = (event: StorageEvent) => {
      if (event.key !== preferenceKey && event.key !== null) return;
      unsavedPreference = undefined;
      listener();
    };
    window.addEventListener(changedEvent, listener);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener(changedEvent, listener);
      window.removeEventListener("storage", storage);
    };
  };
  const use = () => {
    const display = useSyncExternalStore(subscribe, read);
    // Saving the same active choice changes recovery state, not its behavior.
    const unsaved = useSyncExternalStore(
      subscribe,
      () => unsavedPreference !== undefined,
    );
    return { display, unsaved };
  };
  const set = (value: DetailsDisplay) => {
    unsavedPreference = value;
    try {
      localStorage.setItem(preferenceKey, value);
      unsavedPreference = undefined;
    } catch {
      // Retain the active choice and its recovery state across settings remounts.
    }
    window.dispatchEvent(new Event(changedEvent));
  };
  const setting = (key: string, description: string): DeviceSetting => ({
    key,
    description,
    schema: { type: "string", enum: ["collapsed", "open"] },
    read: () => ({
      value: read(),
      unsaved:
        unsavedPreference === undefined
          ? null
          : "This choice is active, but could not be saved on this device.",
    }),
    write: (value) => set(value as DetailsDisplay),
  });
  return { read, use, set, setting };
}

/** Device-local display of the latest details message from one of the
 * viewer's agents in a conversation: open in full, the default, or its brief
 * with Show more like the rest. */
const latest = displayPreference(
  "buzz-latest-details-display.v1",
  "buzz-latest-details-display-changed",
  "open",
);
export const detailsDisplayPreference = latest.read;
export const useDetailsDisplayPreference = latest.use;
export const setDetailsDisplayPreference = latest.set;

/** How your agent's latest details message shows, as a device setting. */
export const detailsDisplaySetting = latest.setting(
  "conversations.latest_agent_message",
  "Open your agent's latest longer message in a channel or thread in full, or show it collapsed to its opening summary with Show more like earlier ones.",
);

/** Device-local display of every details message in a Solo chat: its brief
 * with Show more, the default, or open in full. */
const solo = displayPreference(
  "buzz-solo-details-display.v1",
  "buzz-solo-details-display-changed",
  "collapsed",
);
export const soloDetailsPreference = solo.read;
export const useSoloDetailsPreference = solo.use;
export const setSoloDetailsPreference = solo.set;

/** How longer messages show in Solo, as a device setting. */
export const soloDetailsSetting = solo.setting(
  "conversations.solo_details",
  "In Solo, show every longer message collapsed to its opening summary with Show more, or open them all in full.",
);
