import { Button } from "../../shared/design-system/ui/Button";
import { ApiFailure } from "./communities/api";

export function isPubkeyAlreadyBound(error: unknown): error is ApiFailure {
  return error instanceof ApiFailure && error.code === "pubkey_already_bound";
}

/** A link refusal needs account guidance, not another attempt with this key. */
export function LinkSettingsAction({
  error,
  openSettings,
}: {
  error: unknown;
  openSettings?: (() => void) | undefined;
}) {
  if (!isPubkeyAlreadyBound(error) || !openSettings) return null;
  return (
    <Button variant="link" size="text" onClick={openSettings}>
      Open BuilderLab settings
    </Button>
  );
}
