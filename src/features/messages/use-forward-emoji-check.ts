import { useEffect, useSyncExternalStore } from "react";
import type { RelaySession } from "../relay/session";

const noSubscribe = () => () => {};
const noSnapshot = () => undefined;

/** A forward of a message with custom emoji checks the community catalog
 * (emoji-directory verify) once it opens, outside render, and re-renders when
 * the catalog changes so `forwardProblem` can be rechecked. */
export function useForwardEmojiCheck(
  session: RelaySession | undefined,
  hasCustomEmoji: boolean,
) {
  const emoji = session?.emoji;
  // Only a forward with custom emoji depends on the catalog.
  const watched = hasCustomEmoji ? emoji : undefined;
  useSyncExternalStore(
    watched?.subscribe ?? noSubscribe,
    watched?.snapshot ?? noSnapshot,
    watched?.snapshot ?? noSnapshot,
  );
  useEffect(() => {
    if (hasCustomEmoji) void emoji?.verify();
  }, [emoji, hasCustomEmoji]);
}
