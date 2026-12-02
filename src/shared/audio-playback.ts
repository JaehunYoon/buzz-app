export type ActiveMediaOwner = Readonly<{
  element: HTMLMediaElement;
  messageId?: string | undefined;
}>;

type ActiveMediaEntry = {
  owner: ActiveMediaOwner;
  stop(): void;
};

/** One active inline media owner across built-in and plugin players, including pending playback. */
let current: ActiveMediaEntry | undefined;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of [...listeners]) listener();
}

function resolveMessageId(
  element: HTMLMediaElement,
  meta?: Readonly<{ messageId?: string | undefined }>,
): string | undefined {
  if (meta && "messageId" in meta) return meta.messageId;
  if (typeof element.closest !== "function") return undefined;
  return element.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
}

export function claimMedia(
  element: HTMLMediaElement,
  stop?: () => void,
  meta?: Readonly<{ messageId?: string | undefined }>,
): void {
  const hasExplicitMessageId = !!meta && "messageId" in meta;
  const messageId = resolveMessageId(element, meta);
  if (current?.owner.element === element) {
    if (stop) current.stop = stop;
    const nextMessageId = hasExplicitMessageId
      ? messageId
      : (messageId ?? current.owner.messageId);
    if (current.owner.messageId !== nextMessageId) {
      current = {
        owner: Object.freeze(
          nextMessageId !== undefined
            ? { element, messageId: nextMessageId }
            : { element },
        ),
        stop: current.stop,
      };
      notify();
    }
    return;
  }
  const previous = current;
  current = {
    owner: Object.freeze(
      messageId !== undefined ? { element, messageId } : { element },
    ),
    stop: stop ?? (() => element.pause()),
  };
  try {
    previous?.stop();
  } finally {
    notify();
  }
}

export function releaseMedia(element: HTMLMediaElement | null): void {
  if (!element || current?.owner.element !== element) return;
  current = undefined;
  notify();
}

export function getActiveMedia(): ActiveMediaOwner | undefined {
  return current?.owner;
}

export function subscribeActiveMedia(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function claimAudio(
  element: HTMLAudioElement,
  stop?: () => void,
  meta?: Readonly<{ messageId?: string | undefined }>,
): void {
  claimMedia(element, stop, meta);
}

export function releaseAudio(element: HTMLAudioElement | null): void {
  releaseMedia(element);
}
