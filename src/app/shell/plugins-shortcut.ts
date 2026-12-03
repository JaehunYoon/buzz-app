import type { KeyBinding } from "../../features/shortcuts/bindings";

export const GO_TO_PLUGINS = "go-to-plugins";
/** Free in the app and the composer. Only the main view hears it, so a page
 * open inside Buzz that has the keyboard keeps its own ⌘D. */
export const GO_TO_PLUGINS_BINDING: KeyBinding = Object.freeze({
  key: "d",
  mod: true,
});
