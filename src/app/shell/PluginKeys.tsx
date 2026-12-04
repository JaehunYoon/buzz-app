import { isTauri } from "@tauri-apps/api/core";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { inTerminal } from "../../bundled/channels/conversation-rows";
import type { Communities } from "../../features/communities/service";
import type {
  Navigation,
  NavigationOpenOptions,
  OpenAttempt,
  OpenResult,
} from "../../features/navigation/controller";
import { sameOpen } from "../../features/navigation/controller";
import type { RegisteredPage } from "../../features/pages/service";
import { isApplePlatform } from "../../features/shortcuts/format";
import { focusWithKeyboard } from "../../shared/design-system/useKeyboardFocusVisibility";
import { HOST_SHORTCUT_ORDER } from "../shortcuts";
import {
  BESTIE_PAGE,
  BestieConversationContext,
  bestieFocusRequests,
} from "./bestie-context";
import { GO_TO_PLUGINS, GO_TO_PLUGINS_BINDING } from "./plugins-shortcut";
import type { SearchServices } from "./PageSearch";

/** The visually hidden instructions every numbered row names while the
 * Plugins keys are on. */
export const PLUGIN_KEYS_HINT_ID = "shell-plugin-keys-hint";
export const PLUGIN_KEYS_HINT =
  "Press 1 to 9 to open a plugin, Up and Down to move, Return to open, Escape to go back.";
/** How long a press may wait for its open before focus is left alone. */
const PRESS_LIFETIME_MS = 1000;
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
  const cancel = () => {
    moved = true;
  };
  const key = (event: KeyboardEvent) => {
    if (event.repeat || MODIFIER_KEYS.includes(event.key)) return;
    if (
      event.key === "Escape" &&
      !moved &&
      inScope() &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      onEscape(event);
    }
    cancel();
  };
  window.addEventListener("pointerdown", cancel, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", cancel);
  document.addEventListener("focusin", cancel, true);
  return {
    stale: () => moved || !inScope(),
    dispose() {
      window.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("focusin", cancel, true);
    },
  };
}

type SelectPage = (
  key: string,
  options?: Pick<NavigationOpenOptions, "focus" | "onAttempt">,
  // biome-ignore lint/suspicious/noConfusingVoidType: Selectors that ignore the open result stay valid.
) => Promise<OpenResult> | void;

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

/**
 * Armed at the press: a click, another key, or focus moving anywhere but the
 * opened page means the person has moved on, so the open leaves focus alone.
 * After its lifetime it reads as cancelled too, so a late Bestie skips the
 * composer, but a fallback that only puts back focus nothing took still runs.
 */
function armCancellation(
  expected: (target: Element) => boolean,
  /** Runs once it lets go, at its lifetime's end or on `dispose`. */
  released: () => void,
) {
  let cancelled = false;
  let moved = false;
  const cancel = () => {
    cancelled = true;
    moved = true;
  };
  const key = (event: KeyboardEvent) => {
    if (event.repeat || MODIFIER_KEYS.includes(event.key)) return;
    cancel();
  };
  const focus = (event: FocusEvent) => {
    if (!(event.target instanceof Element) || !expected(event.target)) cancel();
  };
  window.addEventListener("pointerdown", cancel, true);
  window.addEventListener("keydown", key, true);
  document.addEventListener("focusin", focus, true);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    released();
    window.removeEventListener("pointerdown", cancel, true);
    window.removeEventListener("keydown", key, true);
    document.removeEventListener("focusin", focus, true);
  };
  const timer = setTimeout(() => {
    cancelled = true;
    dispose();
  }, PRESS_LIFETIME_MS);
  return {
    cancelled: () => cancelled,
    /** The person acted after the press; running out of time is not acting. */
    moved: () => moved,
    dispose,
    /** The view that made the press is gone: it never takes focus. */
    retire() {
      cancel();
      dispose();
    },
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

/**
 * ⌘D ("Go to Plugins") moves keyboard focus to the sidebar's Plugins list,
 * on Bestie when it is listed, and numbers the first nine rows. Then ⌘D again
 * or Return opens the focused row, 1–9 opens the nth, Up and Down move, and
 * Escape goes back to where focus was. Opening moves focus into the page;
 * Bestie puts the cursor in its composer when it has a DM.
 *
 * Only the main view hears the chord: a page open inside Buzz that has the
 * keyboard keeps ⌘D for itself.
 */
export function usePluginKeys({
  shortcuts,
  communities,
  navigation,
  pages,
  onSelect,
  reveal,
  desktop = isTauri(),
  platform = navigator.platform,
}: {
  shortcuts: SearchServices["shortcuts"] | undefined;
  communities: Communities;
  navigation: Pick<Navigation, "snapshot"> | undefined;
  /** The Plugins list's live order; digits read it at the press. */
  pages: readonly RegisteredPage[];
  onSelect: SelectPage;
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
  }>(undefined);
  const latest = useRef({ pages, onSelect, navigation, reveal });
  latest.current = { pages, onSelect, navigation, reveal };

  // Presses still waiting on a frame, an open or Bestie. When the shell goes,
  // each lets go of its listeners and timer and never takes focus.
  const mounted = useRef(true);
  const live = useRef(new Set<() => void>());
  const track = (retire: () => void) => {
    live.current.add(retire);
    return () => live.current.delete(retire);
  };
  const arm = (expected: (target: Element) => boolean) => {
    let untrack = () => {};
    const press = armCancellation(expected, () => untrack());
    untrack = track(press.retire);
    return press;
  };
  useEffect(() => {
    mounted.current = true;
    const presses = live.current;
    return () => {
      mounted.current = false;
      for (const retire of [...presses]) retire();
      presses.clear();
    };
  }, []);

  // The shell's Bestie DM, read at the press for the composer handoff.
  const conversation = useContext(BestieConversationContext);
  const bestieConversation = useRef(conversation);
  bestieConversation.current = conversation;

  const actions = useRef<{
    enter(returnTo: Element | null, frames?: number, shown?: Shown): void;
    open(key: string): void;
    leave(): void;
    end(): void;
  }>(undefined);
  actions.current = {
    end() {
      if (!mode.current) return;
      mode.current = undefined;
      setActive(false);
    },
    enter(
      returnTo,
      frames = SHOW_FRAMES,
      shown: Shown = { revealed: false, expanded: false },
    ) {
      // The shell is gone: retiring the press already let go of it.
      if (!mounted.current) return;
      const pending = shown.pending;
      const list = pluginList();
      if (pending?.stale() || (!list && frames <= 0)) {
        pending?.dispose();
        return;
      }
      if (!list) {
        // A hidden sidebar is shown first, then a collapsed Plugins card is
        // expanded; the rows arrive a frame or two after each.
        if (!shown.pending) {
          const armed = armPending(communities, (event) => {
            // The drawer this press opened goes, and the field keeps the
            // release.
            held.current = event.code;
            shown.restore?.();
            shown.restore = undefined;
          });
          const retire = () => {
            if (shown.frame !== undefined) cancelAnimationFrame(shown.frame);
            armed.dispose();
          };
          const untrack = track(retire);
          shown.pending = {
            ...armed,
            dispose() {
              untrack();
              armed.dispose();
            },
          };
        }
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
            shown.pending.dispose();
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
      pending?.dispose();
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
      mode.current = { returnTo, inScope, restore: shown.restore };
      setActive(true);
    },
    open(key) {
      if (!mode.current) return;
      actions.current?.end();
      const { onSelect, navigation } = latest.current;
      const inScope = pressScope(communities);
      const current = (settled: OpenResult, attempt: OpenAttempt) =>
        settled.status === "opened" &&
        sameOpen(navigation?.snapshot().attempt, attempt) &&
        !attempt.signal.aborted;
      const conversation = bestieConversation.current;
      // Bestie hands focus to its composer only with a DM to put it in.
      // Without one, or when the handoff doesn't focus the composer, the main
      // content takes focus as for any other page.
      if (key === BESTIE_PAGE && conversation) {
        // The shell moves focus from a closing drawer to the main content
        // first; that is the open, not the person moving on.
        const composer = (target: Element) =>
          target === mainContent() ||
          (target.matches("textarea") && !!mainContent()?.contains(target));
        const press = arm(composer);
        const expires = performance.now() + PRESS_LIFETIME_MS;
        const result = onSelect(BESTIE_PAGE, {
          focus: "preserve",
          onAttempt: ({ attempt, result }) => {
            void result.then((settled) => {
              // The shell is gone: its press already let go.
              if (!mounted.current) return;
              const proceed = () =>
                mounted.current &&
                !press.cancelled() &&
                current(settled, attempt) &&
                inScope();
              const fallback = () => {
                if (
                  mounted.current &&
                  current(settled, attempt) &&
                  inScope() &&
                  !press.moved() &&
                  focusLeftBehind()
                ) {
                  const main = mainContent();
                  if (main) focusWithKeyboard(main);
                }
                press.dispose();
              };
              if (!proceed()) {
                fallback();
                return;
              }
              // Cancellation stays armed until Bestie consumes or drops it.
              const request = {
                attempt,
                session: conversation.session,
                channelId: conversation.channelId,
                inScope,
                cancelled: press.cancelled,
                expires,
              };
              const unsubscribe = bestieFocusRequests.subscribe(() => {
                if (bestieFocusRequests.snapshot() === request) return;
                stop();
                fallback();
              });
              const untrack = track(() => {
                unsubscribe();
                bestieFocusRequests.clear(request);
                press.retire();
              });
              const stop = () => {
                untrack();
                unsubscribe();
              };
              bestieFocusRequests.post(request);
            });
          },
        });
        if (!result) press.dispose();
        return;
      }
      const press = arm((target) => !!mainContent()?.contains(target));
      const result = onSelect(key, {
        focus: "content",
        onAttempt: ({ attempt, result }) => {
          void result.then((settled) => {
            // The shell is gone: its press already let go.
            if (!mounted.current) return;
            const proceed =
              !press.moved() && current(settled, attempt) && inScope();
            press.dispose();
            if (!proceed) return;
            // A page that took focus keeps it; otherwise the main content does.
            const main = mainContent();
            if (!main || unavailable(main) || !focusLeftBehind()) return;
            focusWithKeyboard(main);
          });
        },
      });
      if (!result) press.dispose();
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
        // the chord is left alone.
        when: () =>
          !(!isApplePlatform(platform) && inTerminal()) &&
          (!!pluginList() || !!collapsedControl() || !!latest.current.reveal),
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
          actions.current?.enter(document.activeElement);
        },
      },
      // ⌘D (Ctrl+D off macOS) is new in this version: a shortcut someone
      // already saved on it keeps it, and Go to Plugins is unbound until given
      // a key.
      { yields: true },
    );
  }, [shortcuts, desktop, platform]);

  // A key the list used stays its own until it is released: its repeats, and
  // the release Space activates on, must not reach the row, what opened, or
  // the field Escape went back to.
  const held = useRef<string>(undefined);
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

  // While on: the list takes digits, arrows, Return, Space and Escape before
  // its rows do; anything modified goes on to the window dispatcher.
  useEffect(() => {
    if (!active) return;
    const list = pluginList();
    if (!list) {
      actions.current?.end();
      return;
    }
    const keydown = (event: KeyboardEvent) => {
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
        ? latest.current.pages[Number(digit) - 1]?.key
        : event.key === "Enter" || event.key === " "
          ? focused
          : undefined;
      if (!digit && !key && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      held.current = event.code;
      if (event.key === "Escape") actions.current?.leave();
      else if (key) actions.current?.open(key);
    };
    const focusout = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (!(next instanceof Node) || !list.contains(next))
        actions.current?.end();
    };
    const pointer = () => actions.current?.end();
    // A click into a guest page or another app takes the keyboard without a
    // focusout or a pointerdown here.
    const blurred = () => actions.current?.end();
    // WebKit sends no focusout when the focused row itself is removed, such
    // as by unpinning its plugin, so a removal that takes focus ends it too.
    const removed = new MutationObserver(() => {
      if (!list.isConnected || !list.contains(document.activeElement))
        actions.current?.end();
    });
    removed.observe(list, { childList: true, subtree: true });
    list.addEventListener("keydown", keydown, true);
    list.addEventListener("focusout", focusout);
    window.addEventListener("pointerdown", pointer, true);
    window.addEventListener("blur", blurred);
    return () => {
      window.removeEventListener("blur", blurred);
      removed.disconnect();
      list.removeEventListener("keydown", keydown, true);
      list.removeEventListener("focusout", focusout);
      window.removeEventListener("pointerdown", pointer, true);
    };
  }, [active]);

  return useMemo(() => ({ active }), [active]);
}
