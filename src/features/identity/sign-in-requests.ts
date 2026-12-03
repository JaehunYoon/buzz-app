// "Open Buzz" from the account pages (`buzz://sign-in`, sent after email
// verification) asks first-run to sign in again. The browser keeps the account
// session, so that sign-in finishes without a password. A request that arrives
// before Welcome listens, such as the link that launched the app, waits briefly;
// one that arrives after Welcome is gone is dropped by expiry rather than
// starting a sign-in after a later sign-out.

const FRESH_MS = 2 * 60_000;

// A restart Buzz starts itself (first-run sign-in replacing this device's key)
// asks the next launch to sign in the same way, through this note, and names
// the key the account it replaced the key for is linked to, or the account
// whose person chose a new identity. All live in one item, written in one step, so
// the note can't be saved without them.
const AFTER_RESTART = "buzz.sign-in-after-restart.v1";
// Signing out may wait on paired tools and agents before the restart.
const RESTART_MS = 5 * 60_000;

let requested: number | undefined;
// The linked key the restart note just taken expects, until taken itself.
let expected: string | undefined;
// The account the restart note just taken says chose a new identity.
let newIdentity: string | undefined;
const listeners = new Set<() => void>();

/** Whether `url` is the sign-in link, and only that: no path, query or fragment. */
export function isSignInLink(url: string): boolean {
  return /^buzz:\/\/sign-in\/?$/i.test(url);
}

export function requestSignIn(now = Date.now()): void {
  requested = now;
  for (const listener of [...listeners]) listener();
}

/** Consumes a fresh request, or a restart's note; true when one was waiting. */
export function takeSignInRequest(now = Date.now()): boolean {
  const fresh = requested !== undefined && now - requested <= FRESH_MS;
  requested = undefined;
  return takeRestartNote(now) || fresh;
}

/**
 * The key the account must be linked to for the sign-in `takeSignInRequest`
 * just started, when a restart replacing this device's key asked for it.
 * Taken once.
 */
export function takeExpectedKey(): string | undefined {
  const key = expected;
  expected = undefined;
  return key;
}

/**
 * The account, by subject, whose person asked for a new identity in the
 * restart note just taken: only that account's sign-in makes one without
 * asking again. Taken once.
 */
export function takeNewIdentity(): string | undefined {
  const chosen = newIdentity;
  newIdentity = undefined;
  return chosen;
}

/** Withdraws a restart's note that is no longer wanted. */
export function withdrawRestartNote(): void {
  try {
    localStorage.removeItem(AFTER_RESTART);
  } catch {
    // Nothing saved to withdraw.
  }
}

/**
 * Asks the launch after this restart to sign in again, to the account linked
 * to `linked`, or, with `create`, the subject of the account that chose to make
 * a new identity.
 * The returned function withdraws the request, for a restart that didn't
 * happen.
 */
export function requestSignInAfterRestart(
  linked?: string,
  now = Date.now(),
  create?: string,
): () => void {
  try {
    localStorage.setItem(
      AFTER_RESTART,
      JSON.stringify({
        at: now,
        ...(linked ? { expected: linked } : {}),
        ...(create ? { create } : {}),
      }),
    );
  } catch {
    // Storage refused: the landing shows Sign in instead.
  }
  return withdrawRestartNote;
}

/**
 * Whether a restart asked for this sign-in recently enough to still mean it:
 * the note is taken by the first landing that can act on it, and used once.
 */
function takeRestartNote(now: number): boolean {
  expected = undefined;
  newIdentity = undefined;
  try {
    const note = readNote(localStorage.getItem(AFTER_RESTART));
    localStorage.removeItem(AFTER_RESTART);
    const fresh = note.at > 0 && now - note.at <= RESTART_MS;
    if (fresh && note.expected) expected = note.expected;
    if (fresh && note.create) newIdentity = note.create;
    return fresh;
  } catch {
    return false;
  }
}

/** A note's time, key and choice; an earlier build's note is the bare time. */
function readNote(saved: string | null): {
  at: number;
  expected?: string;
  create?: string;
} {
  if (saved === null) return { at: 0 };
  try {
    const note: unknown = JSON.parse(saved);
    if (typeof note === "number") return { at: note };
    if (typeof note === "object" && note !== null) {
      const { at, expected, create } = note as Record<string, unknown>;
      const time = typeof at === "number" ? at : 0;
      return {
        at: time,
        ...(typeof expected === "string" ? { expected } : {}),
        ...(typeof create === "string" && create ? { create } : {}),
      };
    }
  } catch {
    // Not a note this build wrote.
  }
  return { at: 0 };
}

export function onSignInRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
