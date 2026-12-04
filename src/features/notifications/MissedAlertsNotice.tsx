import { useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { ToastNotice } from "../../shared/design-system/ui/Toast";
import type { NotificationsService } from "./service";

/** At most weekly, after an alert the system wouldn't show: once denied, the
 * system never asks again, so only its own settings can turn alerts back on. */
export function MissedAlertsNotice({
  notifications,
}: {
  notifications: NotificationsService;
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
      onDismiss={notifications.dismissReminder}
      closeLabel="Dismiss notifications reminder"
    >
      {state.opensSettings && (
        <Button
          type="button"
          size="sm"
          variant="prominent"
          onClick={() => {
            notifications.openSettings();
            notifications.dismissReminder();
          }}
        >
          Open System Settings
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        onClick={() => {
          notifications.updatePreferences({ enabled: false });
          notifications.dismissReminder();
        }}
      >
        Turn off desktop alerts
      </Button>
    </ToastNotice>
  );
}
