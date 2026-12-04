export type ChannelNotificationMode = "all" | "mentions" | "none";

const prefix = "buzz-channel-notifications.v1:";

export interface ChannelNotificationModes {
  get(scope: string, channelId: string): ChannelNotificationMode | undefined;
  set(scope: string, channelId: string, mode: ChannelNotificationMode): void;
  subscribe(listener: () => void): () => void;
}

export function createChannelNotificationModes(
  host: Window | undefined = typeof window === "undefined" ? undefined : window,
) {
  const listeners = new Set<() => void>();
  const key = (scope: string, channelId: string) =>
    `${prefix}${JSON.stringify([scope, channelId])}`;
  const publish = () => {
    for (const listener of listeners) listener();
  };
  const changed = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(prefix)) publish();
  };
  host?.addEventListener("storage", changed);
  return {
    get(scope, channelId) {
      try {
        const value = host?.localStorage.getItem(key(scope, channelId));
        if (value === "all" || value === "mentions" || value === "none")
          return value;
      } catch {
        // Unavailable device storage falls back to the community's existing policy.
      }
    },
    set(scope, channelId, mode) {
      if (!host) throw new Error("Device storage is unavailable");
      host.localStorage.setItem(key(scope, channelId), mode);
      publish();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      host?.removeEventListener("storage", changed);
      listeners.clear();
    },
  } satisfies ChannelNotificationModes & { dispose(): void };
}
