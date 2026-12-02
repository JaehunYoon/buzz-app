import type { Context } from "@deepseek-ai/cordis";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { PluginManifest } from "../../plugins/api";

export type SecretSlot = NonNullable<
  NonNullable<PluginManifest["host"]>["secrets"]
>[number];
/** Whether a credential is saved for a slot. A failure to find out rejects. */
export type SecretStatus = "saved" | "missing" | "unreadable";

/** The slot's authority as native compares it: label, order and header case aside. */
export function slotPolicy(slot: SecretSlot) {
  return {
    origins: [...slot.origins].sort(),
    header: slot.header.toLowerCase(),
    scheme: slot.scheme,
    methods: [...(slot.methods ?? [])].sort(),
    pathPrefixes: [...(slot.pathPrefixes ?? [])].sort(),
  };
}

/** The calling plugin, if it is running and declares credential `slot`. */
export function declaredCredential(ctx: Context, slot: string) {
  const owner = ctx.pluginOwner;
  if (!owner || !isTauri())
    throw new Error("Saved credentials require an installed desktop plugin");
  if (ctx.fiber.uid === null) throw new Error("This plugin isn’t running");
  if (!owner.secretSlots?.includes(slot))
    throw new Error("This plugin doesn’t declare that credential");
  return owner;
}

type Slot = Readonly<{ id: string; revision: string; slot: string }>;
/** How a form opened from Settings ended; null when one was already open
 * and was only focused, since its own opener keeps that answer. */
export type EntryOutcome = "saved" | "cancelled" | null;
/** Native asks the main view to read this slot's status again. It never says
 * what changed. */
export type StatusInvalidated = Slot & Readonly<{ viewer: string }>;

/** The main window's saved-credential actions. Values never pass through
 * here: native opens its own isolated form to take one. */
export const savedCredentials = {
  /** With `viewer`, native refuses unless that is still the identity. */
  status: ({ viewer, ...target }: Slot & { viewer?: string }) =>
    invoke<SecretStatus>(
      "plugin_host_secret_status",
      viewer === undefined ? target : { ...target, viewer },
    ),
  /** Opens the native credential form and settles once it ends, or focuses
   * the one already open. */
  open: (target: Slot) =>
    invoke<EntryOutcome>("plugin_host_secret_open_entry", target),
  /** Opens a new native credential form and settles once it is saved or
   * cancelled; a form already open refuses. */
  requestEntry: (target: Slot) =>
    invoke<"saved" | "cancelled">("plugin_host_secret_request_entry", target),
  clear: (target: Slot) => invoke<void>("plugin_host_secret_clear", target),
  /** Deletes the current identity's saved plugin credentials. */
  reset: () => invoke<void>("plugin_host_secret_reset"),
  /** Resolves once native's invalidations reach `on`; the result stops them.
   * Its declared type keeps Tauri out of the plugin author package. */
  observeStatus: (
    on: (notice: StatusInvalidated) => void,
  ): Promise<() => void> =>
    listen<StatusInvalidated>("plugin-credential-status-invalidated", (event) =>
      on(event.payload),
    ),
};
/** What Settings uses: its forms answer through `open`, never a plugin's
 * `requestEntry`. */
export type SavedCredentials = Omit<typeof savedCredentials, "requestEntry">;
