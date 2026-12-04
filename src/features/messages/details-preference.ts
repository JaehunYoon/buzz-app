import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

export type DetailsDisplay = "collapsed" | "open" | "all";
const preferenceKey = "buzz-latest-details-display.v1";
const changedEvent = "buzz-latest-details-display-changed";
let unsavedPreference: DetailsDisplay | undefined;

/** Device-local display of details messages: the latest from one of the
 * viewer's agents in a conversation open in full, the default; every one open
 * in full with no Show more; or each as its brief with Show more. */
export function detailsDisplayPreference(): DetailsDisplay {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    const saved = localStorage.getItem(preferenceKey);
    return saved === "collapsed" || saved === "all" ? saved : "open";
  } catch {
    return "open";
  }
}
function subscribe(listener: () => void) {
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
}
export function useDetailsDisplayPreference() {
  const display = useSyncExternalStore(subscribe, detailsDisplayPreference);
  // Saving the same active choice changes recovery state, not its behavior.
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { display, unsaved };
}
export function setDetailsDisplayPreference(value: DetailsDisplay): void {
  unsavedPreference = value;
  try {
    localStorage.setItem(preferenceKey, value);
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** How details messages show, as a device setting. */
export const detailsDisplaySetting: DeviceSetting = {
  key: "conversations.latest_agent_message",
  description:
    "How longer messages show: open, your agent's latest in a channel or thread opens in full and earlier ones show their opening summary with Show more; all, every one opens in full with no Show more or Show less; collapsed, every one shows its opening summary with Show more.",
  schema: { type: "string", enum: ["collapsed", "open", "all"] },
  read: () => ({
    value: detailsDisplayPreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setDetailsDisplayPreference(value as DetailsDisplay),
};
