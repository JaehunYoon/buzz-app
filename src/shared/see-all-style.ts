import { useSyncExternalStore } from "react";

/**
 * TEMPORARY: which "See more" experience the sidebar's cards use, so the two
 * can be compared side by side. "grow" grows the card in place over the list;
 * "subnav" slides the card in as a second page of the list, with a back
 * button. Remove this, its switch and the losing experience once one is
 * chosen.
 */
export type SeeAllStyle = "grow" | "subnav";

const KEY = "experiment:sidebar-see-all-style";
const listeners = new Set<() => void>();

function read(): SeeAllStyle {
  try {
    return localStorage.getItem(KEY) === "subnav" ? "subnav" : "grow";
  } catch {
    return "grow";
  }
}

export function setSeeAllStyle(style: SeeAllStyle) {
  try {
    localStorage.setItem(KEY, style);
  } catch {
    // Unsaved, it still applies until reload.
  }
  current = style;
  for (const listener of listeners) listener();
}

let current: SeeAllStyle | undefined;

export function useSeeAllStyle(): SeeAllStyle {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (current ??= read()),
    () => "grow",
  );
}
