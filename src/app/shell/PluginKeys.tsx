import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { inTerminal } from "../../bundled/channels/conversation-rows";
import type { Communities } from "../../features/communities/service";
import type { RegisteredPage } from "../../features/pages/service";
import { isApplePlatform } from "../../features/shortcuts/format";
import { focusWithKeyboard } from "../../shared/design-system/useKeyboardFocusVisibility";
import { HOST_SHORTCUT_ORDER } from "../shortcuts";
import { BESTIE_PAGE } from "./bestie-context";
import { GO_TO_PLUGINS, GO_TO_PLUGINS_BINDING } from "./plugins-shortcut";
import type { SearchServices } from "./PageSearch";

/** The visually hidden instructions every numbered row names while the
 * Plugins keys are on. */
export const PLUGIN_KEYS_HINT_ID = "shell-plugin-keys-hint";
export const PLUGIN_KEYS_HINT =
  "Press 1 to 9 to open a plugin, Up and Down to move, Return to open, Escape to go back.";
/** Frames to wait for a sidebar or card that was just shown to render its
 * rows. */
const SHOW_FRAMES = 4;

export type PluginKeyState = Readonly<{ active: boolean }>;

type Shown = {
  revealed: boolean;
  expanded: boolean;
  restore?: (() => void) | undefined;
  /** Armed while entry waits for the list to show. */
  pending?: ReturnType<typeof armPending> | undefined;
  /** The next entry attempt, queued for a frame. */
  frame?: number | undefined;
};

const MODIFIER_KEYS = ["Meta", "Shift", "Control", "Alt", "AltGraph"];

/**
 * Armed while a press waits a frame for the list to show: a click, another
 * key, focus moving, the window losing focus or a community change means the
 * person has moved on, so the press never takes focus. Escape before then
 * takes back the press itself, so it is consumed here.
 */
function armPending(
  communities: Communities,
  onEscape: (event: KeyboardEvent) => void,
) {
  const inScope = pressScope(communities);
  let moved = false;
  // The latest key is held apart: when it turns out to be Go to Plugins again,
  // the person hasn't moved on.
  let keyed = false;
  const cancel = () => {
    moved = true;
  };
  const key = (event: KeyboardEvent) => {
    if (event.repeat || MODIFIER_KEYS.includes(event.key)) return;
    if (
      event.key === "Escape" &&
      !moved &&
      !keyed &&
      inScope() &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      onEscape(event);
      cancel();
      return;
    }
    if (keyed) cancel();
    keyed = true;
  };
  window.addEventListener("pointerdown", cancel, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", cancel);
  document.addEventListener("focusin", cancel, true);
  return {
    stale: () => moved || keyed || !inScope(),
    /** Only the key being handled now came after the press. */
    joinable: () => !moved && inScope(),
    dispose() {
      window.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("focusin", cancel, true);
    },
  };
}

/** The sidebar renders a Plugins list, shown or not. A contributed sidebar
 * can leave it out. */
const pluginListRendered = () => !!document.querySelector("nav.shell-pages");
/** The sidebar's Plugins list, when it is rendered and shown. */
const pluginList = () => {
  const list = document.querySelector<HTMLElement>("nav.shell-pages");
  return list && !unavailable(list) ? list : null;
};
/** Every row the arrows step through, the All plugins row included. */
const listRows = (list: HTMLElement) =>
  [...list.querySelectorAll<HTMLElement>(".navigation-item")].filter(
    (row) => !unavailable(row),
  );
const rowKey = (element: Element | null | undefined) =>
  element?.closest<HTMLElement>("[data-page-key]")?.dataset.pageKey;
/** The control that expands the collapsed region holding the Plugins list,
 * such as a sidebar card's header, when it can be used now. */
const collapsedControl = () => {
  const region = document
    .querySelector("nav.shell-pages")
    ?.closest<HTMLElement>("[hidden]");
  if (!region?.id) return null;
  const control = document.querySelector<HTMLElement>(
    `[aria-controls="${CSS.escape(region.id)}"]`,
  );
  return control && !unavailable(control) ? control : null;
};
const mainContent = () => document.getElementById("main-content");
const unavailable = (element: Element) =>
  !element.isConnected ||
  !!element.closest("[hidden], [inert]") ||
  !element.getClientRects().length;

/** The press-time viewer, community and relay session still apply. */
function pressScope(communities: Communities) {
  const pressed = communities.snapshot();
  const session = communities.relay.snapshot().session;
  return () => {
    const now = communities.snapshot();
    return (
      now.viewer === pressed.viewer &&
      now.selected === pressed.selected &&
      communities.relay.snapshot().session === session
    );
  };
}

/** Nothing else took focus for the page: it is on the body or still in the
 * Plugins list, so the main content should have it. */
function focusLeftBehind() {
  const focused = document.activeElement;
  return (
    !focused ||
    focused === document.body ||
    !!pluginList()?.contains(focused) ||
    !focused.isConnected
  );
}

/** The rows' own keys while the mode is on. */
type ListKeys = {
  open(key: string): void;
  leave(): void;
  end(): void;
  /** The press-time viewer, community and relay session still apply. */
  inScope(): boolean;
  /** Calls back on a viewer, community or relay session change. */
  watchScope(changed: () => void): () => void;
  /** Holds a key the list used until it is released. */
  hold(code: string): void;
  pages(): readonly RegisteredPage[];
};

/**
 * While on, the list takes digits, arrows, Return, Space and Escape before its
 * rows do; Tab and anything modified go on as usual. Focus leaving the list,
 * a click, the window losing focus, the list going, or a viewer, community
 * or relay session change ends it. Attached as the mode starts, so
 * the very first key or blur after entry already reaches it.
 */
function listenWhileOn(list: HTMLElement, keys: ListKeys) {
  const keydown = (event: KeyboardEvent) => {
    // The numbers belong to the press's community and session. Escape still
    // leaves, to the main content when the field it found is out of scope.
    if (!keys.inScope() && event.key !== "Escape") {
      keys.end();
      return;
    }
    // Tab moves on through the page as it always does; the numbers go.
    if (event.key === "Tab") {
      keys.end();
      return;
    }
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.getModifierState("AltGraph") ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    )
      return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const rows = listRows(list);
      const at = rows.findIndex((row) => row.contains(event.target as Node));
      const step = event.key === "ArrowDown" ? 1 : -1;
      rows[(at + step + rows.length) % rows.length]?.focus();
      return;
    }
    if (event.repeat) return;
    // Keypad keys are digits only with Num Lock on; off, they move.
    const pad = /^Numpad([1-9])$/.exec(event.code)?.[1];
    const digit =
      /^Digit([1-9])$/.exec(event.code)?.[1] ??
      (pad === event.key ? pad : undefined);
    const focused = rowKey(event.target as Element | null);
    const key = digit
      ? keys.pages()[Number(digit) - 1]?.key
      : event.key === "Enter" || event.key === " "
        ? focused
        : undefined;
    if (!digit && !key && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    keys.hold(event.code);
    if (event.key === "Escape") keys.leave();
    else if (key) keys.open(key);
  };
  const focusout = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !list.contains(next)) keys.end();
  };
  const pointer = () => keys.end();
  // A click into a guest page or another app takes the keyboard without a
  // focusout or a pointerdown here.
  const blurred = () => keys.end();
  // WebKit sends no focusout when the focused row is removed, such as by
  // unpinning its plugin, or when the whole list is, as a community switch
  // renders a new one. The document is watched so the list's own removal is
  // seen too.
  const removed = new MutationObserver(() => {
    if (
      !list.isConnected ||
      !list.contains(document.activeElement) ||
      !keys.inScope()
    )
      keys.end();
  });
  removed.observe(document.body, { childList: true, subtree: true });
  // A session can change under the same rows, with nothing removed.
  const unwatch = keys.watchScope(() => {
    if (!keys.inScope()) keys.end();
  });
  list.addEventListener("keydown", keydown, true);
  list.addEventListener("focusout", focusout);
  window.addEventListener("pointerdown", pointer, true);
  window.addEventListener("blur", blurred);
  return () => {
    window.removeEventListener("blur", blurred);
    removed.disconnect();
    unwatch();
    list.removeEventListener("keydown", keydown, true);
    list.removeEventListener("focusout", focusout);
    window.removeEventListener("pointerdown", pointer, true);
  };
}

/**
 * ⌘D ("Go to Plugins") moves keyboard focus to the sidebar's Plugins list,
 * on Bestie when it is listed, and numbers the first nine rows. Then ⌘D again
 * or Return opens the focused row, 1–9 opens the nth, Up and Down move, and
 * Escape goes back to where focus was. Opening a row is clicking it, so the
 * page gets the focus a click gives it.
 *
 * Only the main view hears the chord: a page open inside Buzz that has the
 * keyboard keeps ⌘D for itself.
 */
export function usePluginKeys({
  shortcuts,
  communities,
  pages,
  reveal,
  desktop = isTauri(),
  platform = navigator.platform,
}: {
  shortcuts: SearchServices["shortcuts"] | undefined;
  communities: Communities;
  /** The Plugins list's live order; digits read it at the press. */
  pages: readonly RegisteredPage[];
  /** Shows a hidden sidebar, returning how to hide it again; false when it
   * can't be shown. */
  reveal?: (() => (() => void) | false) | undefined;
  desktop?: boolean;
  platform?: string;
}): PluginKeyState {
  const [active, setActive] = useState(false);
  const mode = useRef<{
    returnTo: Element | null;
    inScope: () => boolean;
    /** Puts back a sidebar or drawer this press showed. */
    restore: (() => void) | undefined;
    detach: () => void;
  }>(undefined);
  /** A press waiting a frame for the list to show. */
  const showing = useRef<{ returnTo: Element | null; shown: Shown }>(undefined);
  const latest = useRef({ pages, reveal });
  latest.current = { pages, reveal };
  // A key the list used stays its own until it is released: its repeats, and
  // the release Space activates on, must not reach the row, what opened, or
  // the field Escape went back to.
  const held = useRef<string>(undefined);

  const actions = useRef<{
    enter(returnTo: Element | null, frames?: number, shown?: Shown): void;
    stopShowing(): Shown | undefined;
    open(key: string): void;
    leave(): void;
    end(): void;
  }>(undefined);
  actions.current = {
    end() {
      const state = mode.current;
      if (!state) return;
      mode.current = undefined;
      state.detach();
      setActive(false);
    },
    /** Lets go of a press still waiting for the list, returning what it
     * showed. */
    stopShowing() {
      const waiting = showing.current;
      showing.current = undefined;
      if (!waiting) return;
      const { shown } = waiting;
      if (shown.frame !== undefined) cancelAnimationFrame(shown.frame);
      shown.frame = undefined;
      shown.pending?.dispose();
      shown.pending = undefined;
      return shown;
    },
    enter(
      returnTo,
      frames = SHOW_FRAMES,
      shown: Shown = { revealed: false, expanded: false },
    ) {
      const pending = shown.pending;
      const list = pluginList();
      if (pending?.stale() || (!list && frames <= 0)) {
        actions.current?.stopShowing();
        // A press that gives up hides the sidebar it showed.
        shown.restore?.();
        shown.restore = undefined;
        return;
      }
      if (!list) {
        // A hidden sidebar is shown first, then a collapsed Plugins card is
        // expanded; the rows arrive a frame or two after each.
        showing.current = { returnTo, shown };
        if (!shown.pending)
          shown.pending = armPending(communities, (event) => {
            // The drawer this press opened goes, and the field keeps the
            // release.
            held.current = event.code;
            shown.restore?.();
            shown.restore = undefined;
          });
        const control = collapsedControl();
        if (control) {
          if (!shown.expanded) {
            shown.expanded = true;
            control.click();
          }
        } else if (!shown.revealed) {
          shown.revealed = true;
          const restore = latest.current.reveal?.();
          if (!restore) {
            actions.current?.stopShowing();
            return;
          }
          shown.restore = restore;
        }
        shown.frame = requestAnimationFrame(() => {
          shown.frame = undefined;
          actions.current?.enter(returnTo, frames - 1, shown);
        });
        return;
      }
      actions.current?.stopShowing();
      const rows = listRows(list);
      const target =
        rows.find((row) => rowKey(row) === BESTIE_PAGE) ??
        rows.find((row) => rowKey(row) !== undefined) ??
        rows[0];
      if (!target) return;
      const inScope = pressScope(communities);
      // Refocusing an already-focused row can blur it first. Start the mode
      // only after, so a previous mode's focusout cannot end this one.
      focusWithKeyboard(target);
      // The list can sit below the sidebar's scrolled view.
      target.scrollIntoView?.({ block: "nearest" });
      if (!list.contains(document.activeElement)) return;
      const detach = listenWhileOn(list, {
        open: (key) => actions.current?.open(key),
        leave: () => actions.current?.leave(),
        end: () => actions.current?.end(),
        inScope,
        watchScope: (changed) => {
          const community = communities.subscribe(changed);
          const relay = communities.relay.subscribe(changed);
          return () => {
            community();
            relay();
          };
        },
        hold: (code) => {
          held.current = code;
        },
        pages: () => latest.current.pages,
      });
      mode.current = { returnTo, inScope, restore: shown.restore, detach };
      setActive(true);
    },
    open(key) {
      if (!mode.current) return;
      const row = pluginList()?.querySelector<HTMLElement>(
        `[data-page-key="${CSS.escape(key)}"]`,
      );
      actions.current?.end();
      // The row's own click opens the page and moves focus into it.
      row?.click();
    },
    leave() {
      const state = mode.current;
      if (!state) return;
      actions.current?.end();
      const { returnTo, inScope, restore } = state;
      // A drawer this press opened would stay over the field focus goes to.
      restore?.();
      if (
        returnTo instanceof HTMLElement &&
        returnTo !== document.body &&
        returnTo.isConnected &&
        !returnTo.closest("[inert]") &&
        inScope()
      ) {
        returnTo.focus({ preventScroll: true });
        if (document.activeElement === returnTo) return;
      }
      if (!focusLeftBehind()) return;
      const main = mainContent();
      if (main) focusWithKeyboard(main);
    },
  };

  // When the shell goes, a press waiting on a frame lets go without taking
  // focus, and the mode's listeners go with it.
  useEffect(
    () => () => {
      actions.current?.stopShowing();
      actions.current?.end();
    },
    [],
  );

  useEffect(() => {
    if (!shortcuts || !desktop) return;
    return shortcuts.registerHost(
      {
        id: GO_TO_PLUGINS,
        title: "Go to Plugins",
        binding: GO_TO_PLUGINS_BINDING,
        order: HOST_SHORTCUT_ORDER.goToPlugins,
        allowInEditable: true,
        // Ctrl+D in a terminal is end of input; with no Plugins list to show
        // the chord is left alone. A hidden sidebar counts only when it holds
        // the list.
        when: () =>
          !(!isApplePlatform(platform) && inTerminal()) &&
          (!!pluginList() ||
            !!collapsedControl() ||
            (!!latest.current.reveal && pluginListRendered())),
        run: () => {
          if (mode.current) {
            const focused = document.activeElement;
            if (
              focused instanceof HTMLElement &&
              pluginList()?.contains(focused)
            ) {
              const key = rowKey(focused);
              if (key) actions.current?.open(key);
              else {
                // A row that isn't a page, such as All plugins, does what
                // Return would.
                actions.current?.end();
                focused.click();
              }
              return;
            }
            // Focus left the list without a focusout, as WebKit does when the
            // focused row is removed: start again from here.
            actions.current?.end();
          }
          // A press while the list is still showing joins it: focus still goes
          // back where the first press found it, and what it showed goes too.
          const waiting = showing.current;
          const joins = !!waiting?.shown.pending?.joinable();
          const shown = actions.current?.stopShowing();
          if (joins && waiting)
            actions.current?.enter(waiting.returnTo, SHOW_FRAMES, shown);
          // A fresh press starts from here and checks the sidebar and card
          // again: since the stale press, the sidebar may have been hidden or
          // another community's card shown. While the sidebar it showed is
          // still open, Escape hides it.
          else
            actions.current?.enter(
              document.activeElement,
              SHOW_FRAMES,
              shown && {
                revealed: false,
                expanded: false,
                restore: shown.restore,
              },
            );
        },
      },
      // ⌘D (Ctrl+D off macOS) is new in this version: a shortcut someone
      // already saved on it keeps it, and Go to Plugins is unbound until given
      // a key.
      { yields: true },
    );
  }, [shortcuts, desktop, platform]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.code !== held.current) return;
      // A fresh press means the release went elsewhere.
      if (!event.repeat) {
        held.current = undefined;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    const keyup = (event: KeyboardEvent) => {
      if (event.code !== held.current) return;
      held.current = undefined;
      event.preventDefault();
      event.stopPropagation();
    };
    const blur = () => {
      held.current = undefined;
    };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("blur", blur);
    };
  }, []);

  return useMemo(() => ({ active }), [active]);
}
