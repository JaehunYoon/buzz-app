import { useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { ToastNotice } from "../../shared/design-system/ui/Toast";
import type { NotificationsService } from "./service";

/** At most weekly, after an alert the system wouldn't show: once denied, the
 * system never asks again, so only its own settings can turn alerts back on. */
export function MissedAlertsNotice({
  notifications,
  onOpenSettings,
}: {
  notifications: NotificationsService;
  /** Buzz's own Notifications settings, for hosts that can't open the system's. */
  onOpenSettings: () => void;
}) {
  const state = useSyncExternalStore(
    notifications.subscribe,
    notifications.snapshot,
    notifications.snapshot,
  );
  if (!state.reminder || state.permission !== "denied") return null;
  return (
    <ToastNotice
      title="Notifications are off for Buzz"
      description={
        state.opensSettings
          ? "Buzz couldn’t show you an alert just now. Turn on notifications for Buzz in System Settings so you don’t miss mentions and direct messages."
          : "Buzz couldn’t show you an alert just now. Allow notifications for this site in your browser so you don’t miss mentions and direct messages."
      }
      tone="warning"
    >
      <Button
        type="button"
        size="sm"
        variant="prominent"
        onClick={() => {
          if (state.opensSettings) notifications.openSettings();
          else onOpenSettings();
          notifications.dismissReminder();
        }}
      >
        {state.opensSettings ? "Open System Settings" : "Notification settings"}
      </Button>
      <Button type="button" size="sm" onClick={notifications.dismissReminder}>
        Not now
      </Button>
    </ToastNotice>
  );
}
