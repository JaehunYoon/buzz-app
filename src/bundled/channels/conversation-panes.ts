import type { Navigation } from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import {
  createNavigationHost,
  type NavigationHost,
} from "../../features/navigation/service";
import {
  parseOpenTarget,
  type NavigationScope,
  type OpenTarget,
} from "../../features/navigation/targets";

/**
 * Conversations shown side by side on the Messages page.
 *
 * The main pane is the routed conversation: the app's navigator owns its
 * address and history. Up to three extra panes sit beside it, each a whole
 * conversation with its own navigation history, so its header, panels, links
 * and Back/Forward stay its own. The active pane is the one the person last
 * clicked or focused: sidebar choices fill it, Back and Forward act on it,
 * and only it marks messages read. A conversation is open in one pane only.
 *
 * A pane can also pop out into its own window (`windows`): the same whole
 * conversation, drawn by this page into a window it opened. A popped-out
 * pane leaves the grid and is never the active pane; the sidebar and Back
 * and Forward stay with the main window. It can pop back in while the grid
 * has room.
 */
export const MAIN_PANE = "main";
export const MAX_CONVERSATION_PANES = 4;
/** The empty place a fourth conversation can be dropped into. */
export const NEW_PANE = "new";

export type ExtraPane = Readonly<{
  id: string;
  /** The conversation its navigation shows now. */
  channelId: string;
  host: NavigationHost;
}>;

/** A pane popped out into its own window, which this page draws into. */
export type WindowPane = ExtraPane & Readonly<{ window: Window }>;

export type ConversationPanesState = Readonly<{
  /** The community and viewer the panes belong to. */
  scope: string | undefined;
  /** The routed conversation the main pane shows. */
  main: string | undefined;
  extras: readonly ExtraPane[];
  /** Panes popped out into their own windows. */
  windows: readonly WindowPane[];
  /** `MAIN_PANE` or an extra pane's id. */
  active: string;
  /** The pane a sidebar drag is over. */
  dropTarget: string | undefined;
}>;

export type ConversationPanes = ReturnType<typeof createConversationPanes>;

export function createConversationPanes() {
  let state: ConversationPanesState = {
    scope: undefined,
    main: undefined,
    extras: [],
    windows: [],
    active: MAIN_PANE,
    dropTarget: undefined,
  };
  let destination: NavigationScope | undefined;
  let next = 0;
  const listeners = new Set<() => void>();
  const stops = new Map<string, () => void>();
  const navigators = new Map<string, { main: Navigation; view: Navigation }>();
  const reveals = new Set<(window: Window) => void>();
  const commit = (change: Partial<ConversationPanesState>) => {
    state = { ...state, ...change };
    for (const listener of [...listeners]) listener();
  };
  const target = (channelId: string): OpenTarget | undefined =>
    destination && {
      version: 1,
      kind: "conversation",
      scope: destination,
      channelId,
    };
  // Origins compare as the navigator normalizes them.
  const scopeKey = (target: OpenTarget | undefined) => {
    try {
      const parsed = target && parseOpenTarget(target);
      return parsed?.kind === "conversation"
        ? JSON.stringify(parsed.scope)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const ours = (opened: OpenTarget) =>
    opened.kind === "conversation" &&
    scopeKey(opened) !== undefined &&
    scopeKey(opened) === scopeKey(target(opened.channelId));
  const docked = (id: string) => state.extras.find((pane) => pane.id === id);
  const windowed = (id: string) => state.windows.find((pane) => pane.id === id);
  const extra = (id: string) => docked(id) ?? windowed(id);
  const activeExtra = () => docked(state.active);
  const dispose = (pane: ExtraPane | WindowPane) => {
    stops.get(pane.id)?.();
    stops.delete(pane.id);
    navigators.delete(pane.id);
    pane.host.dispose();
    if ("window" in pane && !pane.window.closed) pane.window.close();
  };
  /** The pane already showing a conversation: one conversation, one pane. */
  const showing = (channelId: string) =>
    state.main === channelId
      ? MAIN_PANE
      : [...state.extras, ...state.windows].find(
          (pane) => pane.channelId === channelId,
        )?.id;
  /** Focus a pane, raising the window of one popped out. */
  const reveal = (id: string) => {
    const pane = windowed(id);
    if (!pane) return panes.focus(id);
    for (const listener of [...reveals]) listener(pane.window);
    pane.window.focus();
  };
  /** A new pane with its own navigation, following its own Back and Forward. */
  const create = (channelId: string) => {
    const start = target(channelId);
    if (!start) return;
    const id = `pane-${++next}`;
    const host = createNavigationHost(createMemoryHistory(start));
    stops.set(
      id,
      host.navigation.subscribe(() => {
        const shown = host.navigation.snapshot().entry.target;
        const pane = extra(id);
        if (shown.kind !== "conversation" || !pane) return;
        if (pane.channelId === shown.channelId) return;
        const moved = { ...pane, channelId: shown.channelId };
        commit({
          extras: state.extras.map((item) => (item === pane ? moved : item)),
          windows: state.windows.map((item) =>
            item === pane ? (moved as WindowPane) : item,
          ),
        });
      }),
    );
    return { id, channelId, host };
  };
  const panes = {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    showing,
    /** Panes belong to one community and viewer; another one starts empty. */
    reset(scope: string, viewer: string | undefined) {
      destination = viewer
        ? {
            viewer,
            communityOrigin: scope.slice(0, -(viewer.length + 1)),
          }
        : undefined;
      if (state.scope === scope) return;
      for (const pane of [...state.extras, ...state.windows]) dispose(pane);
      commit({
        scope,
        main: undefined,
        extras: [],
        windows: [],
        active: MAIN_PANE,
        dropTarget: undefined,
      });
    },
    /** The main pane now shows this routed conversation. An extra pane that
     * showed it too closes, and the main pane takes its focus. */
    setMain(channelId: string | undefined) {
      if (state.main === channelId) return;
      const twin = [...state.extras, ...state.windows].find(
        (pane) => pane.channelId === channelId,
      );
      if (twin) dispose(twin);
      commit({
        main: channelId,
        ...(twin && {
          extras: state.extras.filter((pane) => pane !== twin),
          windows: state.windows.filter((pane) => pane !== twin),
          active: state.active === twin.id ? MAIN_PANE : state.active,
        }),
      });
    },
    /** Open a conversation in a new pane beside the others, and focus it;
     * one already open is focused where it is. */
    open(channelId: string) {
      const open = showing(channelId);
      if (open) {
        reveal(open);
        return true;
      }
      if (state.extras.length + 1 >= MAX_CONVERSATION_PANES) return false;
      const pane = create(channelId);
      if (!pane) return false;
      commit({ extras: [...state.extras, pane], active: pane.id });
      return true;
    },
    /**
     * Open a conversation in a window of its own, which the caller opened in
     * the person's gesture. One already open in a window is raised there; one
     * in an extra pane moves out with its history. The main pane's stays.
     */
    openWindow(channelId: string, window: Window) {
      const open = showing(channelId);
      if (open === MAIN_PANE || windowed(open ?? "")) {
        window.close();
        if (open) reveal(open);
        return false;
      }
      if (open) return panes.popOut(open, window);
      const pane = create(channelId);
      if (!pane) {
        window.close();
        return false;
      }
      commit({ windows: [...state.windows, { ...pane, window }] });
      return true;
    },
    /** An extra pane moves into a window of its own, keeping its history. */
    popOut(id: string, window: Window) {
      const pane = docked(id);
      if (!pane) {
        window.close();
        return false;
      }
      commit({
        extras: state.extras.filter((item) => item !== pane),
        windows: [...state.windows, { ...pane, window }],
        active: state.active === id ? MAIN_PANE : state.active,
        dropTarget: state.dropTarget === id ? undefined : state.dropTarget,
      });
      return true;
    },
    /** A popped-out pane comes back beside the others, while there's room,
     * and its window closes. */
    popIn(id: string) {
      const pane = windowed(id);
      if (!pane || state.extras.length + 1 >= MAX_CONVERSATION_PANES)
        return false;
      const { window, ...back } = pane;
      commit({
        extras: [...state.extras, back],
        windows: state.windows.filter((item) => item !== pane),
        active: id,
      });
      if (!window.closed) window.close();
      return true;
    },
    /** Called when a pane's window raises, for the page to bring it forward. */
    onReveal(listener: (window: Window) => void) {
      reveals.add(listener);
      return () => {
        reveals.delete(listener);
      };
    },
    close(id: string) {
      const pane = extra(id);
      if (!pane) return;
      dispose(pane);
      commit({
        extras: state.extras.filter((item) => item !== pane),
        windows: state.windows.filter((item) => item !== pane),
        active: state.active === id ? MAIN_PANE : state.active,
        dropTarget: state.dropTarget === id ? undefined : state.dropTarget,
      });
    },
    focus(id: string) {
      if (state.active !== id && (id === MAIN_PANE || docked(id)))
        commit({ active: id });
    },
    /** Show a conversation in an extra pane, as a step in its own history;
     * one already open elsewhere is focused there instead. */
    show(id: string, channelId: string) {
      const pane = extra(id);
      const open = showing(channelId);
      if (open) return reveal(open);
      const shown = target(channelId);
      if (pane && shown) void pane.host.navigation.open(shown);
    },
    /** A sidebar choice while conversations sit side by side focuses the
     * pane already showing it, else fills the active extra pane. False
     * leaves it to the main pane's navigation. */
    route(scope: string, channelId: string) {
      if (state.scope !== scope) return false;
      const open = showing(channelId);
      if (open && open !== MAIN_PANE) {
        reveal(open);
        return true;
      }
      if (!state.extras.length) return false;
      if (open) {
        panes.focus(open);
        return true;
      }
      const pane = activeExtra();
      if (!pane) return false;
      panes.show(pane.id, channelId);
      return true;
    },
    /**
     * An extra pane's navigator, for the conversation it presents. Its own
     * conversation's visits (a thread, a link, Members) stay in the pane; a
     * conversation open in another pane opens there, and anything else, such
     * as Settings or another page, goes to the app's navigator.
     */
    navigator(id: string, main: Navigation): Navigation | undefined {
      const pane = extra(id);
      if (!pane) return;
      const known = navigators.get(id);
      if (known?.main === main) return known.view;
      const own = pane.host.navigation;
      let source: ReturnType<Navigation["snapshot"]> | undefined;
      let shown: ReturnType<Navigation["snapshot"]> | undefined;
      const view: Navigation = {
        // Retained visits name the app's history; this one's are its own.
        snapshot() {
          const current = own.snapshot();
          if (current !== source) {
            source = current;
            shown = { ...current, retainedVisits: undefined };
          }
          return shown as ReturnType<Navigation["snapshot"]>;
        },
        subscribe: own.subscribe,
        open(target, options) {
          if (!ours(target) || target.kind !== "conversation")
            return main.open(target, options);
          const owner = showing(target.channelId) ?? id;
          reveal(owner);
          return owner === MAIN_PANE
            ? main.open(target, options)
            : (extra(owner)?.host.navigation ?? own).open(target, options);
        },
        back: own.back,
        forward: own.forward,
        delegateHistory: own.delegateHistory,
        dismiss: own.dismiss,
        retry: own.retry,
      };
      navigators.set(id, { main, view });
      return view;
    },
    /** The active extra pane's Back/Forward, for history delegation. */
    history() {
      const shown = activeExtra()?.host.navigation.snapshot();
      return {
        canGoBack: !!shown?.canGoBack,
        canGoForward: !!shown?.canGoForward,
      };
    },
    back() {
      activeExtra()?.host.navigation.back();
    },
    forward() {
      activeExtra()?.host.navigation.forward();
    },
    setDropTarget(id: string | undefined) {
      if (state.dropTarget !== id) commit({ dropTarget: id });
    },
  };
  return panes;
}

/** The Messages sidebar and page share one set of panes. */
export const conversationPanes = createConversationPanes();
