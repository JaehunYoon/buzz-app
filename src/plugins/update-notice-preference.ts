import { useSyncExternalStore } from "react";

/** How long a new plugin update waits after the last automatic notice before
 * it shows in the top bar. Checks, the Plugins menu and Settings are not
 * throttled. */
export type UpdateNoticeInterval = "1h" | "2h" | "4h" | "1d";

const HOUR = 3_600_000;
export const updateNoticeIntervals: Readonly<
  Record<UpdateNoticeInterval, number>
> = { "1h": HOUR, "2h": 2 * HOUR, "4h": 4 * HOUR, "1d": 24 * HOUR };
const DEFAULT: UpdateNoticeInterval = "2h";
const intervalKey = "buzz-plugin-update-notices.v1";
const shownKey = "buzz-plugin-update-notice-shown.v1";
const changedEvent = "buzz-plugin-update-notices-changed";
// Kept when storage fails, so this window still throttles.
let unsavedInterval: UpdateNoticeInterval | undefined;
let unsavedShown: number | undefined;

const isInterval = (value: unknown): value is UpdateNoticeInterval =>
  typeof value === "string" && Object.hasOwn(updateNoticeIntervals, value);

export function updateNoticeInterval(): UpdateNoticeInterval {
  if (unsavedInterval) return unsavedInterval;
  try {
    const saved = localStorage.getItem(intervalKey);
    return isInterval(saved) ? saved : DEFAULT;
  } catch {
    return DEFAULT;
  }
}

/** When the last automatic notice appeared, in any window on this device. */
export function lastUpdateNotice(): number | undefined {
  if (unsavedShown !== undefined) return unsavedShown;
  try {
    const saved = Number(localStorage.getItem(shownKey));
    return Number.isFinite(saved) && saved > 0 ? saved : undefined;
  } catch {
    return undefined;
  }
}

/** Milliseconds until a new notice may appear; 0 when it may appear now. A
 * saved time in the future (the clock moved back) doesn't hold notices. */
export function updateNoticeWait(now = Date.now()) {
  const shown = lastUpdateNotice();
  const interval = updateNoticeIntervals[updateNoticeInterval()];
  if (shown === undefined || shown > now) return 0;
  return Math.max(0, shown + interval - now);
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function setUpdateNoticeInterval(value: UpdateNoticeInterval) {
  unsavedInterval = write(intervalKey, value) ? undefined : value;
  window.dispatchEvent(new Event(changedEvent));
}

export function recordUpdateNotice(at = Date.now()) {
  unsavedShown = write(shownKey, String(at)) ? undefined : at;
  window.dispatchEvent(new Event(changedEvent));
}

function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (
      event.key !== null &&
      event.key !== intervalKey &&
      event.key !== shownKey
    )
      return;
    unsavedInterval = undefined;
    unsavedShown = undefined;
    listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("storage", storage);
  };
}

export function useUpdateNoticeInterval() {
  return useSyncExternalStore(subscribe, updateNoticeInterval);
}

/** Changes when the interval or another window's notice moves the next one. */
export function useUpdateNoticeSchedule() {
  return useSyncExternalStore(
    subscribe,
    () => `${updateNoticeInterval()}:${lastUpdateNotice() ?? ""}`,
  );
}
