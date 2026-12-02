import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import type { DetailsState } from "./DetailsMessage";

export type RowDisclosureKind = "agents" | "relayed" | "details";

export type RowDisclosureStore = Readonly<{
  isAgentsExpanded(messageId: string): boolean;
  setAgentsExpanded(messageId: string, open: boolean): void;
  isRelayedExpanded(messageId: string): boolean;
  setRelayedExpanded(messageId: string, open: boolean): void;
  getDetails(messageId: string): DetailsState | undefined;
  setDetails(messageId: string, state: DetailsState): void;
  subscribe(messageId: string, listener: () => void): () => void;
}>;

const RowDisclosureContext = createContext<RowDisclosureStore | undefined>(
  undefined,
);

const noSubscribe = () => () => {};

function sameDetails(
  a: DetailsState | undefined,
  b: DetailsState | undefined,
): boolean {
  return a?.toggled === b?.toggled && a?.wasLatest === b?.wasLatest;
}

/** Per-list store for the three height-changing row disclosures so expanded
 * state survives offscreen unmounting without re-rendering sibling rows. */
export function createRowDisclosureStore(
  options?: Readonly<{
    onToggle?: (messageId: string, kind: RowDisclosureKind) => void;
  }>,
): RowDisclosureStore {
  const agents = new Set<string>();
  const relayed = new Set<string>();
  const details = new Map<string, DetailsState>();
  const listeners = new Map<string, Set<() => void>>();

  const emit = (messageId: string) => {
    const subs = listeners.get(messageId);
    if (!subs) return;
    for (const listener of [...subs]) listener();
  };

  return {
    isAgentsExpanded(messageId) {
      return agents.has(messageId);
    },
    setAgentsExpanded(messageId, open) {
      if (agents.has(messageId) === open) return;
      if (open) agents.add(messageId);
      else agents.delete(messageId);
      emit(messageId);
      options?.onToggle?.(messageId, "agents");
    },
    isRelayedExpanded(messageId) {
      return relayed.has(messageId);
    },
    setRelayedExpanded(messageId, open) {
      if (relayed.has(messageId) === open) return;
      if (open) relayed.add(messageId);
      else relayed.delete(messageId);
      emit(messageId);
      options?.onToggle?.(messageId, "relayed");
    },
    getDetails(messageId) {
      return details.get(messageId);
    },
    setDetails(messageId, state) {
      const prev = details.get(messageId);
      if (prev && sameDetails(prev, state)) return;
      details.set(
        messageId,
        Object.freeze({
          ...(state.toggled !== undefined ? { toggled: state.toggled } : {}),
          wasLatest: state.wasLatest,
        }),
      );
      emit(messageId);
      options?.onToggle?.(messageId, "details");
    },
    subscribe(messageId, listener) {
      let subs = listeners.get(messageId);
      if (!subs) {
        subs = new Set();
        listeners.set(messageId, subs);
      }
      subs.add(listener);
      return () => {
        subs.delete(listener);
        if (subs.size === 0) listeners.delete(messageId);
      };
    },
  };
}

export function MessageRowDisclosureProvider({
  store,
  children,
}: Readonly<{
  store: RowDisclosureStore;
  children: ReactNode;
}>): ReactElement {
  return createElement(
    RowDisclosureContext.Provider,
    { value: store },
    children,
  );
}

export function useAgentsRowDisclosure(
  messageId: string,
): readonly [boolean, (open: boolean) => void] {
  const store = useContext(RowDisclosureContext);
  const [local, setLocal] = useState(() => ({ messageId, open: false }));
  if (!store && local.messageId !== messageId) {
    setLocal({ messageId, open: false });
  }
  const subscribe = useCallback(
    (listener: () => void) =>
      store ? store.subscribe(messageId, listener) : noSubscribe(),
    [store, messageId],
  );
  const getSnapshot = useCallback(
    () => (store ? store.isAgentsExpanded(messageId) : false),
    [store, messageId],
  );
  const stored = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setOpen = useCallback(
    (open: boolean) => {
      if (store) store.setAgentsExpanded(messageId, open);
      else
        setLocal((current) =>
          current.messageId === messageId && current.open === open
            ? current
            : { messageId, open },
        );
    },
    [store, messageId],
  );
  const open = store
    ? stored
    : local.messageId === messageId
      ? local.open
      : false;
  return [open, setOpen] as const;
}

export function useRelayedRowDisclosure(
  messageId: string,
): readonly [boolean, (open: boolean) => void] {
  const store = useContext(RowDisclosureContext);
  const [local, setLocal] = useState(() => ({ messageId, open: false }));
  if (!store && local.messageId !== messageId) {
    setLocal({ messageId, open: false });
  }
  const subscribe = useCallback(
    (listener: () => void) =>
      store ? store.subscribe(messageId, listener) : noSubscribe(),
    [store, messageId],
  );
  const getSnapshot = useCallback(
    () => (store ? store.isRelayedExpanded(messageId) : false),
    [store, messageId],
  );
  const stored = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setOpen = useCallback(
    (open: boolean) => {
      if (store) store.setRelayedExpanded(messageId, open);
      else
        setLocal((current) =>
          current.messageId === messageId && current.open === open
            ? current
            : { messageId, open },
        );
    },
    [store, messageId],
  );
  const open = store
    ? stored
    : local.messageId === messageId
      ? local.open
      : false;
  return [open, setOpen] as const;
}

export function useDetailsRowDisclosure(
  messageId: string,
  kept?: Map<string, DetailsState>,
): readonly [DetailsState | undefined, (state: DetailsState) => void] {
  const store = useContext(RowDisclosureContext);
  const [local, setLocal] = useState<{
    messageId: string;
    kept: Map<string, DetailsState> | undefined;
    state: DetailsState | undefined;
  }>(() => ({ messageId, kept, state: kept?.get(messageId) }));
  if (!store && (local.messageId !== messageId || local.kept !== kept)) {
    setLocal({ messageId, kept, state: kept?.get(messageId) });
  }
  const subscribe = useCallback(
    (listener: () => void) =>
      store ? store.subscribe(messageId, listener) : noSubscribe(),
    [store, messageId],
  );
  const getSnapshot = useCallback(
    () => (store ? store.getDetails(messageId) : undefined),
    [store, messageId],
  );
  const stored = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setState = useCallback(
    (state: DetailsState) => {
      kept?.set(messageId, state);
      if (store) {
        store.setDetails(messageId, state);
      } else {
        setLocal((current) =>
          current.messageId === messageId &&
          current.kept === kept &&
          current.state &&
          sameDetails(current.state, state)
            ? current
            : { messageId, kept, state },
        );
      }
    },
    [store, messageId, kept],
  );
  const state = store
    ? stored
    : local.messageId === messageId && local.kept === kept
      ? local.state
      : kept?.get(messageId);
  return [state, setState] as const;
}
