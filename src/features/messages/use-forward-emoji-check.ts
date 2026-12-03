import { useEffect, useSyncExternalStore } from "react";
import { FORWARD_EMOJI_FRESH_MS } from "../relay/emoji-directory";
import type { RelaySession } from "../relay/session";

const noSubscribe = () => () => {};
const noSnapshot = () => undefined;

/** A forward of a message with custom emoji checks the community catalog
 * (emoji-directory verify) once it opens and again whenever that confirmation
 * goes stale, outside render, and re-renders when the catalog changes so
 * `forwardProblem` can be rechecked. */
export function useForwardEmojiCheck(
  session: RelaySession | undefined,
  hasCustomEmoji: boolean,
) {
  const emoji = session?.emoji;
  // Only a forward with custom emoji depends on the catalog.
  const watched = hasCustomEmoji ? emoji : undefined;
  const verifiedAt = useSyncExternalStore(
    watched?.subscribe ?? noSubscribe,
    watched?.snapshot ?? noSnapshot,
    watched?.snapshot ?? noSnapshot,
  )?.verifiedAt;
  useEffect(() => {
    if (hasCustomEmoji) void emoji?.verify();
  }, [emoji, hasCustomEmoji]);
  // An open forward must not sit on "checking" once its confirmation expires.
  useEffect(() => {
    if (!hasCustomEmoji || verifiedAt === undefined) return;
    const timer = setTimeout(
      () => void emoji?.verify(),
      Math.max(0, verifiedAt + FORWARD_EMOJI_FRESH_MS - Date.now()) + 1,
    );
    return () => clearTimeout(timer);
  }, [emoji, hasCustomEmoji, verifiedAt]);
}
