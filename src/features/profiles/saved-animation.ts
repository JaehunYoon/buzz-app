import { imageType } from "../relay/attachment-limits";
import { ANIMATION_MAX } from "../relay/video-preparation";
import { avatarAnimation } from "./avatar-upload";

// Saved GIFs and WebPs checked against the playback budget: settled
// verdicts by source (the latest few), and checks in flight. A check nobody
// waits on any more is cancelled.
const VERDICTS_KEPT = 200;
const verdicts = new Map<string, boolean>();
const checking = new Map<
  string,
  { verdict: Promise<boolean>; waiting: number; cancel: AbortController }
>();
// Checks download at most this many files at once, so a page of old
// avatars doesn't fetch them all together.
const CHECKS_AT_ONCE = 2;
let checksRunning = 0;
const checksQueued: (() => void)[] = [];

function checkSlot(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      signal.removeEventListener("abort", leave);
      checksRunning++;
      resolve();
    };
    const leave = () => {
      checksQueued.splice(checksQueued.indexOf(start), 1);
      reject(signal.reason);
    };
    if (checksRunning < CHECKS_AT_ONCE) {
      start();
    } else {
      checksQueued.push(start);
      signal.addEventListener("abort", leave, { once: true });
    }
  });
}

function freeCheckSlot() {
  checksRunning--;
  checksQueued.shift()?.();
}

/** Whether a plain saved GIF or WebP moves within the budget new uploads must
 * meet. Asks for one byte past that budget, so an old, large file stays a
 * still without being downloaded whole. A failed request rejects. */
async function readSavedAnimationFits(
  source: string,
  type: "image/gif" | "image/webp",
  signal: AbortSignal,
) {
  await checkSlot(signal);
  try {
    const response = await fetch(source, {
      headers: { Range: `bytes=0-${ANIMATION_MAX}` },
      signal,
    });
    if ((response.status !== 200 && response.status !== 206) || !response.body)
      throw new Error(`Avatar animation ${response.status}`);
    const size =
      response.status === 206
        ? response.headers.get("content-range")?.split("/")[1]
        : response.headers.get("content-length");
    if (Number(size) > ANIMATION_MAX) {
      void response.body.cancel();
      return false;
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > ANIMATION_MAX) {
        void reader.cancel();
        return false;
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    try {
      return (
        imageType(bytes) === type && avatarAnimation(bytes, type) === "fits"
      );
    } catch {
      return false;
    }
  } finally {
    freeCheckSlot();
  }
}

/** Whether a saved GIF or WebP plays, with one shared check per source. It
 * rejects if the check fails, or if `signal` aborts first. */
export function savedAnimationFits(
  source: string,
  type: "image/gif" | "image/webp",
  signal: AbortSignal,
): Promise<boolean> {
  const known = verdicts.get(source);
  if (known !== undefined) return Promise.resolve(known);
  let check = checking.get(source);
  if (!check) {
    const cancel = new AbortController();
    const verdict = readSavedAnimationFits(source, type, cancel.signal);
    const entry = { verdict, waiting: 0, cancel };
    checking.set(source, entry);
    void verdict
      .then(
        (fits) => {
          verdicts.delete(source);
          verdicts.set(source, fits);
          for (const oldest of verdicts.keys()) {
            if (verdicts.size <= VERDICTS_KEPT) break;
            verdicts.delete(oldest);
          }
        },
        () => {
          // Not remembered: the next attempt asks again.
        },
      )
      .then(() => {
        if (checking.get(source) === entry) checking.delete(source);
      });
    check = entry;
  }
  const shared = check;
  shared.waiting++;
  return new Promise((resolve, reject) => {
    let joined = true;
    const leave = () => {
      joined = false;
      if (--shared.waiting === 0) {
        shared.cancel.abort();
        if (checking.get(source) === shared) checking.delete(source);
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", leave, { once: true });
    void shared.verdict.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", leave);
      if (joined) shared.waiting--;
    });
  });
}
