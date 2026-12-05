import { validSidebarChannelId } from "./sidebar-edits";

const prefix = (scope: string) => `buzz.default-mutes.v1:${scope}:`;
const changed = "buzz-default-mutes-changed";

/** Local defaults and their explicit dismissals, separate from synced choices. */
export function browserDefaultMutes(scope: string) {
  const namespace = prefix(scope);
  return {
    read(): ReadonlyMap<string, boolean> {
      const choices = new Map<string, boolean>();
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(namespace)) continue;
        const [decision, encoded] = key.slice(namespace.length).split(":");
        const channelId = decodeURIComponent(encoded ?? "");
        const value = localStorage.getItem(key);
        if (
          !validSidebarChannelId(channelId) ||
          value !== "1" ||
          (decision !== "mute" && decision !== "dismiss")
        )
          throw new Error("Saved default mutes are unreadable on this device");
        if (decision === "dismiss" || !choices.has(channelId))
          choices.set(channelId, decision === "mute");
      }
      return choices;
    },
    set(channelId: string, muted: boolean) {
      // Separate monotonic decisions keep a racing default below a dismissal.
      localStorage.setItem(
        namespace +
          (muted ? "mute:" : "dismiss:") +
          encodeURIComponent(channelId),
        "1",
      );
      queueMicrotask(() =>
        window.dispatchEvent(new CustomEvent(changed, { detail: scope })),
      );
    },
    subscribe(listener: () => void) {
      const local = (event: Event) => {
        if ((event as CustomEvent).detail === scope) listener();
      };
      const storage = (event: StorageEvent) => {
        if (event.key === null || event.key.startsWith(namespace)) listener();
      };
      window.addEventListener(changed, local);
      window.addEventListener("storage", storage);
      return () => {
        window.removeEventListener(changed, local);
        window.removeEventListener("storage", storage);
      };
    },
  };
}

export type DefaultMuteStorage = ReturnType<typeof browserDefaultMutes>;
export type DefaultMuteResult = Readonly<{
  status: "applied" | "preserved";
  muted: boolean;
}>;

/** Leaving a community forgets only that viewer's local defaults. */
export function forgetDefaultMutes(scope: string) {
  const namespace = prefix(scope);
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith(namespace)) keys.push(key);
  }
  for (const key of keys) localStorage.removeItem(key);
}
