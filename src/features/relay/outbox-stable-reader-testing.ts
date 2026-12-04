import type { OutgoingEvent } from "./outbox";

/**
 * How the Stable release (v1.0.11) restores a saved Outbox entry and decides
 * whether Retry may send it, copied from its `src/features/relay/outbox.ts`:
 * `decode` keeps `guarded` and `held` (lines 594-595 and 607-608 of that
 * release), and `retry` refuses an entry that is guarded without a renewed
 * `active` check, or held without a hold of this window (lines 1395-1398).
 * Its OutboxStatus shows no Retry button for either kind. Tests run what this
 * build saves through it, next to an ordinary message, to show an older Buzz
 * cannot send a held Solo ask unchecked. A copy, not the Stable build itself.
 */
export const STABLE_HELD_RETRY_REFUSED =
  "Retry this from the plugin that sent it.";

/** What Stable keeps of a saved entry (`decode`). Its delivery is "seen" only
 * for a signed entry that was seen, "failed" for a failed one, and "unknown"
 * for everything else, including an entry saved as "accepted" or "sending". */
export function stableDecode(item: OutgoingEvent) {
  return {
    delivery:
      item.delivery === "seen" && item.signed
        ? ("seen" as const)
        : item.delivery === "failed"
          ? ("failed" as const)
          : ("unknown" as const),
    ...(item.guarded ? { guarded: true } : {}),
    ...(item.held ? { held: true as const } : {}),
  };
}

/** What Stable's `retry(id, active?, hold?)` does with a restored entry: it
 * sends it ("sent"), or refuses ("refused") with the reason it throws. After
 * a reload it has no admission gate and no hold of this window. */
export function stableRetry(
  saved: OutgoingEvent,
  renewed: {
    active?: () => boolean;
    hold?: (id: string) => Promise<void>;
  } = {},
): { result: "sent" } | { result: "refused"; reason: string } {
  const item = stableDecode(saved);
  if (item.guarded && renewed.active?.() !== true)
    return { result: "refused", reason: "Channel addition cancelled" };
  if (item.held && !renewed.hold)
    return { result: "refused", reason: STABLE_HELD_RETRY_REFUSED };
  return { result: "sent" };
}

/** Whether Stable's OutboxStatus shows a Retry button for a restored entry:
 * not for a guarded or a held one. */
export function stableShowsRetry(saved: OutgoingEvent) {
  const item = stableDecode(saved);
  return !item.guarded && !item.held;
}
