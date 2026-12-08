import { useEffect, useReducer, useState } from "react";
import type { Agent } from "../../features/agents/service";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { PROTECTED_REMOVE, type SelfReviewHost } from "./self-review-host";

const when = (secs: number) =>
  new Date(secs * 1000).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });

/** Re-renders whenever Self-review's host changes something. */
export function useSelfReview(host: SelfReviewHost | undefined) {
  const [, changed] = useReducer((count: number) => count + 1, 0);
  useEffect(() => host?.subscribe(changed), [host]);
}

/** What Self-review last did and does next, with Remove for the lessons note
 * it keeps. */
export function SelfReviewStatus({
  host,
  agent,
  saving,
  setSaving,
}: {
  host: SelfReviewHost;
  agent: Agent;
  saving: boolean;
  setSaving(saving: boolean): void;
}) {
  useSelfReview(host);
  const [error, setError] = useState<string>();
  const status = host.status(agent);
  const last = status.last
    ? `Last run ${when(status.last.at)}: ${status.last.outcome}.`
    : "Hasn't run yet.";
  const next = status.running
    ? "Running now."
    : status.next !== undefined
      ? `Next run ${when(status.next)}.`
      : status.blocked === "Off."
        ? "Off: no review runs, and the note stays until you remove it."
        : (status.blocked ?? "");
  // Its memory isn't open to Self-review while it is protected: Remove
  // can't work, so it isn't offered, and the row says why.
  const locked = status.written && Boolean(agent.protection);
  const remove = async () => {
    setSaving(true);
    setError(undefined);
    try {
      await host.remove(agent);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <PreferenceRow
      title="Self-review lessons"
      subtitle={`${status.written ? `${status.lessons} ${status.lessons === 1 ? "lesson" : "lessons"} kept.` : "No lessons kept."} ${last} ${next}${locked ? ` ${PROTECTED_REMOVE}` : ""}`}
      feedback={
        error ? (
          <p role="alert" className="buzz-field-error">
            {error}
          </p>
        ) : undefined
      }
      trailing={
        status.written && !locked
          ? (label) => (
              <Button
                variant="outline"
                aria-describedby={label["aria-labelledby"]}
                disabled={saving}
                onClick={() => void remove()}
              >
                Remove lessons note
              </Button>
            )
          : undefined
      }
    />
  );
}
