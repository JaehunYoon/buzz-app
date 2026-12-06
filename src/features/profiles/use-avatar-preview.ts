import {
  animatedAvatar,
  avatarMedia,
  savedAnimation,
} from "../../shared/avatar-source";
import {
  onImageRecovery,
  RETRY_DELAYS_MS,
  rememberLoadedImage,
} from "../../shared/design-system/useReadyImage";
import { usePrefersReducedMotion } from "../agents/PackedAgentAvatar";
import { useEffect, useState } from "react";
import { communityDestination } from "../communities/destination";
import { registerBrokerCommunity } from "../relay/transport";
import { avatarAnimation, avatarPreview } from "./avatar-upload";
import { imageType } from "../relay/attachment-limits";
import { ANIMATION_MAX } from "../relay/video-preparation";

/** A protected image must not mount before its destination is registered. */
export function useAvatarPreview(
  value: string,
  community?: string,
  size?: "small",
  /** An already-bound session's thumbnail resolver needs no second registration. */
  thumbnailMedia?: (url: string, size: "small") => string | undefined,
) {
  const source = thumbnailMedia
    ? avatarMedia(value, thumbnailMedia)
    : avatarPreview(value, community, size);
  const destination =
    !thumbnailMedia && source?.startsWith("/api/relay/") && community
      ? communityDestination(community).id
      : undefined;
  const [registered, setRegistered] = useState<string>();
  useEffect(() => {
    if (!destination) return;
    const request = new AbortController();
    setRegistered(undefined);
    void registerBrokerCommunity(destination, request.signal).then(
      () => {
        if (!request.signal.aborted) setRegistered(destination);
      },
      () => {
        // Keep the existing initials fallback; never expose an unregistered URL.
      },
    );
    return () => request.abort();
  }, [destination]);
  return !destination || registered === destination ? source : undefined;
}

// Saved GIFs and WebPs checked against the playback budget, by source.
const fits = new Map<string, Promise<boolean>>();

/** Whether a plain saved GIF or WebP moves within the budget new uploads must
 * meet. Reads at most that budget, so an old, large file stays a still. */
function savedAnimationFits(source: string, type: "image/gif" | "image/webp") {
  let verdict = fits.get(source);
  if (!verdict) {
    verdict = (async () => {
      const response = await fetch(source);
      if (!response.ok || !response.body)
        throw new Error(`Avatar animation ${response.status}`);
      if (Number(response.headers.get("content-length")) > ANIMATION_MAX) {
        void response.body.cancel();
        return false;
      }
      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > ANIMATION_MAX) {
          void reader.cancel();
          return false;
        }
        parts.push(value);
      }
      const bytes = new Uint8Array(size);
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
    })();
    // A failed request is asked again by the next mount.
    verdict.catch(() => fits.delete(source));
    fits.set(source, verdict);
  }
  return verdict;
}

function useFittingSavedAnimation(
  source: string | undefined,
  type: "image/gif" | "image/webp" | undefined,
) {
  const [fitting, setFitting] = useState<string>();
  useEffect(() => {
    if (!source || !type) return;
    let live = true;
    savedAnimationFits(source, type).then(
      (ok) => {
        if (live && ok) setFitting(source);
      },
      () => {
        // The still stays.
      },
    );
    return () => {
      live = false;
    };
  }, [source, type]);
  return source && fitting === source ? source : undefined;
}

// Animation loads still waiting, by source, so one mount's success wakes the
// rest.
const waiting = new Map<string, Set<() => void>>();

/** An animated avatar's full-size animation once it has decoded. The poster
 * shows until then, and whenever motion is reduced. A failed load retries on
 * the same schedule as a mounted image, and when a connection recovers. */
export function useAvatarAnimation(
  picture: string | undefined,
  community?: string,
): string | undefined {
  const still = usePrefersReducedMotion();
  // Reduced motion never fetches the animation.
  const parts = still ? undefined : animatedAvatar(picture);
  const saved = still || parts ? undefined : savedAnimation(picture);
  // Full size: the relay's thumbnail is only the first frame.
  const candidate = useAvatarPreview(
    parts?.animation ?? saved?.animation ?? "",
    community,
  );
  const fitting = useFittingSavedAnimation(saved && candidate, saved?.type);
  const source = saved ? fitting : candidate;
  const [loaded, setLoaded] = useState<string>();
  useEffect(() => {
    if (!source) return;
    let live = true;
    let failures = 0;
    let timer = 0;
    // One request at a time; a recovery during it earns an immediate retry
    // if it fails, as a mounted image's does.
    let pending = false;
    let recovered = false;
    const peers = waiting.get(source) ?? new Set<() => void>();
    waiting.set(source, peers);
    const load = () => {
      if (!live) return;
      if (pending) {
        recovered = true;
        return;
      }
      window.clearTimeout(timer);
      pending = true;
      recovered = false;
      const image = new Image();
      image.src = source;
      const decoded =
        typeof image.decode === "function"
          ? image.decode()
          : new Promise((done, fail) => {
              image.onload = done;
              image.onerror = fail;
            });
      decoded.then(
        () => {
          pending = false;
          if (!live) return;
          stop();
          rememberLoadedImage(source);
          setLoaded(source);
          // Other mounts still waiting on it can play it now.
          for (const peer of [...peers]) peer();
        },
        () => {
          // The poster stays meanwhile.
          pending = false;
          if (!live) return;
          const delay = recovered ? 0 : RETRY_DELAYS_MS[failures++];
          if (delay !== undefined) timer = window.setTimeout(load, delay);
        },
      );
    };
    const unsubscribe = onImageRecovery(load);
    peers.add(load);
    const stop = () => {
      unsubscribe();
      peers.delete(load);
      if (!peers.size && waiting.get(source) === peers) waiting.delete(source);
    };
    load();
    return () => {
      live = false;
      window.clearTimeout(timer);
      stop();
    };
  }, [source]);
  return loaded === source ? source : undefined;
}
