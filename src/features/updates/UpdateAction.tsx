import { useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { DownloadIcon } from "../../shared/design-system/icons";
import type { Updates } from "./updates";

/** Top-bar restart action, shown while a downloaded update is ready or installing. */
export function UpdateAction({ updates }: { updates: Updates }) {
  const status = useSyncExternalStore(
    updates.subscribe,
    updates.snapshot,
    updates.snapshot,
  );
  const { state } = status;
  if (state !== "ready" && state !== "installing") return null;
  const action = status.isOlder
    ? `Install older version ${status.version}`
    : `Update to ${status.version}`;
  const label =
    state === "ready" ? `${action}. Buzz will restart.` : "Updating Buzz";
  return (
    <Button
      type="button"
      size="sm"
      variant="prominent"
      aria-label={label}
      title={label}
      loading={state === "installing"}
      onClick={() => void updates.installAndRelaunch(status)}
    >
      <DownloadIcon size={16} />
      {action}
    </Button>
  );
}
