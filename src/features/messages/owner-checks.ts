import type { ProfileQueries } from "../relay/profile-directory";

/** How long Send waits, in all, for agents' owner checks before it keeps the
 * draft. */
export const OWNER_CHECK_TIMEOUT_MS = 10_000;
// A newer profile head brings its own check; a stream of them gives up.
const MAX_ROUNDS = 4;

type OwnerChecked = { waited: boolean; unfinished: readonly string[] };
type Pending = { key: string; check: Promise<void> };

type Keys = readonly string[] | (() => readonly string[]);

function pendingChecks(
  profiles: Pick<ProfileQueries, "ownerPending">,
  keys: Keys,
): Pending[] {
  return (typeof keys === "function" ? keys() : keys).flatMap((key) => {
    const check = profiles.ownerPending?.(key);
    return check ? [{ key, check }] : [];
  });
}

/** Waits for the owner checks still running for `keys`' profile heads, and no
 * others, until none is pending. A function is read again each round, so a
 * key that comes to need a check during the wait is waited for too. Then `profiles.owner` then reflects each head's
 * proof. With none pending it answers at once, not in a promise, so a send
 * with nothing to check runs as before. `onWait` runs once, before the first
 * wait. `waited` says whether there was one. `unfinished` lists the keys
 * whose check could not finish, or did not in `timeoutMs`; asking again
 * checks again. Rejects with the signal's reason once it aborts. */
export function ownerChecks(
  profiles: Pick<ProfileQueries, "ownerPending">,
  keys: Keys,
  signal: AbortSignal,
  options: { onWait?: () => void; timeoutMs?: number } = {},
): OwnerChecked | Promise<OwnerChecked> {
  signal.throwIfAborted();
  const pending = pendingChecks(profiles, keys);
  if (!pending.length) return { waited: false, unfinished: [] };
  options.onWait?.();
  return waitFor(profiles, keys, signal, options.timeoutMs, pending);
}

async function waitFor(
  profiles: Pick<ProfileQueries, "ownerPending">,
  keys: Keys,
  signal: AbortSignal,
  timeoutMs = OWNER_CHECK_TIMEOUT_MS,
  first: Pending[],
): Promise<OwnerChecked> {
  // One deadline for the whole wait, however many heads replace each other.
  const deadline = Date.now() + timeoutMs;
  let pending = first;
  for (let round = 0; ; round += 1) {
    if (round) {
      signal.throwIfAborted();
      pending = pendingChecks(profiles, keys);
      if (!pending.length) return { waited: true, unfinished: [] };
      // Only checks still running count as unfinished. Reading them may have
      // started them, so their outcome is observed though no one waits.
      if (round >= MAX_ROUNDS) {
        for (const item of pending) item.check.catch(() => {});
        return { waited: true, unfinished: pending.map((item) => item.key) };
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    try {
      const outcome = await Promise.race([
        Promise.allSettled(pending.map((item) => item.check)),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(
            () => resolve("timeout"),
            Math.max(0, deadline - Date.now()),
          );
        }),
        new Promise<"aborted">((resolve) => {
          stop = () => resolve("aborted");
          signal.addEventListener("abort", stop, { once: true });
        }),
      ]);
      if (outcome === "aborted") {
        signal.throwIfAborted();
        throw new DOMException("Aborted", "AbortError");
      }
      if (outcome === "timeout")
        return { waited: true, unfinished: pending.map((item) => item.key) };
      const failed = pending.filter(
        (_, index) => outcome[index]?.status === "rejected",
      );
      if (failed.length)
        return { waited: true, unfinished: failed.map((item) => item.key) };
    } finally {
      clearTimeout(timer);
      if (stop) signal.removeEventListener("abort", stop);
    }
  }
}
