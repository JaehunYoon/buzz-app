import { useState } from "react";
import type { ComposerAccessoryProps } from "../../features/conversation/contracts";
import { Button } from "../../shared/design-system/ui/Button";
import type { SelfReviewHost } from "./self-review-host";
import { useSelfReview } from "./SelfReviewStatus";

/** Self-review's suggested rule, above the composer of the owner's private
 * DM with Bestie only, after Bestie owed them a reply there. It shows the
 * exact edit and where it goes; Apply saves that edit and nothing else. An
 * older app has no card, so it can't apply anything. */
export function SelfReviewCard({
  host,
  channelId,
}: Pick<ComposerAccessoryProps, "channelId"> & { host: SelfReviewHost }) {
  useSelfReview(host);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const shown = host.card(channelId);
  if (!shown) return null;
  const { proposal } = shown;
  const act = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await task();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const result =
    proposal.state === "applied"
      ? "Applied to Bestie's instructions."
      : proposal.state === "superseded"
        ? "Applied to Bestie's instructions, which have changed again since."
        : proposal.state === "conflict"
          ? "Bestie's instructions changed since this was suggested, so nothing was applied."
          : proposal.state === "applying"
            ? "Applying…"
            : proposal.state === "unknown"
              ? "Buzz couldn't confirm whether this was saved, and won't send it again. It updates once the relay shows it."
              : undefined;
  return (
    <section
      aria-label="Suggested rule from Self-review"
      className="mx-3 mb-2 grid gap-2 rounded-md border border-[var(--buzz-border)] p-3 text-body-sm"
    >
      <p className="font-medium">Suggested rule from Self-review</p>
      <p>{proposal.lesson}</p>
      <p>
        Goes in: Bestie's Instructions, which all of Bestie's communities share.
      </p>
      {proposal.edit.kind === "replace" ? (
        <>
          <p>Replaces this line:</p>
          <pre className="whitespace-pre-wrap">{proposal.edit.find}</pre>
          <p>With:</p>
          <pre className="whitespace-pre-wrap">{proposal.edit.line}</pre>
        </>
      ) : (
        <>
          <p>Adds this line at the end:</p>
          <pre className="whitespace-pre-wrap">{proposal.edit.line}</pre>
        </>
      )}
      {result && <p role="status">{result}</p>}
      {(error ?? proposal.error) && (
        <p role="alert" className="buzz-field-error">
          {error ?? proposal.error}
        </p>
      )}
      <div className="flex gap-2">
        {proposal.state === "pending" && (
          <Button
            disabled={busy}
            onClick={() => void act(() => host.apply(channelId, proposal.id))}
          >
            Apply this edit
          </Button>
        )}
        {proposal.state !== "unknown" && proposal.state !== "applying" && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void act(() => host.dismiss(channelId, proposal.id))}
          >
            {proposal.state === "pending" ? "Dismiss" : "Close"}
          </Button>
        )}
      </div>
    </section>
  );
}
