import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { DialogFinalFocusContext } from "../../shared/design-system/ui/Dialog";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import {
  ContributionBoundary,
  contributionKey,
} from "../conversation/ContributionBoundary";
import { useConversationPresentation } from "../conversation/ConversationPresentation";
import type { ConversationExtensions } from "../conversation/contracts";
import { TargetOpenerProvider, WithTargetOpener } from "../conversation/opener";
import type { Attachment, ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { useComposerScope } from "./composer-overlay";
import { MediaViewer } from "./MediaAttachment";
import { MediaContextMenu } from "./MediaContextMenu";
import type { MessageLinkOrigin } from "./MessageRow";
import styles from "./Messages.module.css";
import { ReportMessageDialog } from "./ReportMessageDialog";
import { VideoPlayer } from "./VideoPlayer";

export type MessageListOverlayProviderProps = Readonly<{
  scroller: RefObject<HTMLElement | null>;
  rows: readonly ChannelMessage[];
  session?: RelaySession | undefined;
  extensions?: ConversationExtensions | undefined;
  onOpenLink(url: string, origin?: MessageLinkOrigin): boolean;
  canOpenLink?: ((target: string) => boolean) | undefined;
  children: ReactNode;
}>;

type RowAction = ReturnType<
  NonNullable<ConversationExtensions["actions"]>["snapshot"]
>[number];

export type MediaViewerOverlayRequest =
  | Readonly<{
      kind: "image";
      attachment: Attachment;
      source: string;
      alt?: string | undefined;
      trigger?: HTMLElement | null | undefined;
    }>
  | Readonly<{
      kind: "video";
      attachment: Attachment;
      source: string;
      poster?: string | undefined;
      initialTime: number;
      onError?: (() => void) | undefined;
      onTime?: ((seconds: number) => void) | undefined;
      trigger?: HTMLElement | null | undefined;
    }>;

type ReportOverlay = Readonly<{
  messageId: string;
  session: RelaySession;
  trigger: HTMLElement | null;
  nonce: number;
}>;

type PluginActionOverlay = Readonly<{
  action: RowAction;
  session: RelaySession;
  messageId: string;
  trigger: HTMLElement | null;
  nonce: number;
}>;

type MediaViewerOverlay = Readonly<
  (
    | {
        kind: "image";
        attachment: Attachment;
        source: string;
        alt: string;
      }
    | {
        kind: "video";
        attachment: Attachment;
        source: string;
        poster?: string | undefined;
        initialTime: number;
        onError?: (() => void) | undefined;
        onTime?: ((seconds: number) => void) | undefined;
      }
  ) & {
    trigger: HTMLElement | null;
    nonce: number;
  }
>;

type OverlayState = Readonly<{
  report?: ReportOverlay | undefined;
  pendingReportToast?: object | undefined;
  pluginAction?: PluginActionOverlay | undefined;
  mediaViewer?: MediaViewerOverlay | undefined;
}>;

type OverlayStore = Readonly<{
  getSnapshot(): OverlayState;
  subscribe(listener: () => void): () => void;
  isReporting(messageId: string): boolean;
  subscribeReporting(messageId: string, listener: () => void): () => void;
  openReport(
    request: Readonly<{
      messageId: string;
      session: RelaySession;
      trigger?: HTMLElement | null | undefined;
    }>,
  ): void;
  closeReport(nonce: number, submitted: boolean, active: boolean): void;
  retireReport(nonce: number): void;
  clearPendingReportToast(token: object): void;
  openPluginAction(
    request: Readonly<{
      action: RowAction;
      session: RelaySession;
      messageId: string;
      trigger?: HTMLElement | null | undefined;
    }>,
  ): void;
  closePluginAction(nonce: number): void;
  openMediaViewer(request: MediaViewerOverlayRequest): void;
  closeMediaViewer(nonce: number): void;
}>;

export type MessageListOverlayController = Readonly<{
  scroller: RefObject<HTMLElement | null>;
  openReport(
    request: Readonly<{
      messageId: string;
      session: RelaySession;
      trigger?: HTMLElement | null | undefined;
    }>,
  ): void;
  openPluginAction(
    request: Readonly<{
      action: RowAction;
      session: RelaySession;
      messageId: string;
      trigger?: HTMLElement | null | undefined;
    }>,
  ): void;
  openMediaViewer(request: MediaViewerOverlayRequest): void;
  isReporting(messageId: string): boolean;
  subscribeReporting(messageId: string, listener: () => void): () => void;
}>;

type OverlayHostProps = Omit<MessageListOverlayProviderProps, "children">;

const OverlayControllerContext = createContext<
  MessageListOverlayController | undefined
>(undefined);
const OverlaySlotContext = createContext<
  Readonly<{ store: OverlayStore; host: OverlayHostProps }> | undefined
>(undefined);

const noSubscribe = () => () => {};
const noActions: readonly RowAction[] = [];

function createOverlayStore(): OverlayStore {
  let state: OverlayState = Object.freeze({});
  let nonce = 0;
  const listeners = new Set<() => void>();
  const reportListeners = new Map<string, Set<() => void>>();

  const emitAll = () => {
    for (const listener of [...listeners]) listener();
  };

  const emitReportId = (messageId: string | undefined) => {
    if (!messageId) return;
    const subs = reportListeners.get(messageId);
    if (!subs) return;
    for (const listener of [...subs]) listener();
  };

  const update = (next: OverlayState) => {
    const prevReportId = state.report?.messageId;
    const nextReportId = next.report?.messageId;
    state = Object.freeze(next);
    emitAll();
    if (prevReportId !== nextReportId) {
      emitReportId(prevReportId);
      emitReportId(nextReportId);
    }
  };

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isReporting: (messageId) => state.report?.messageId === messageId,
    subscribeReporting(messageId, listener) {
      let subs = reportListeners.get(messageId);
      if (!subs) {
        subs = new Set();
        reportListeners.set(messageId, subs);
      }
      subs.add(listener);
      return () => {
        subs.delete(listener);
        if (subs.size === 0) reportListeners.delete(messageId);
      };
    },
    openReport({ messageId, session, trigger }) {
      if (state.report?.messageId === messageId) return;
      update({
        ...state,
        report: {
          messageId,
          session,
          trigger: trigger ?? null,
          nonce: ++nonce,
        },
        pluginAction: undefined,
        mediaViewer: undefined,
      });
    },
    closeReport(targetNonce, submitted, active) {
      if (state.report?.nonce !== targetNonce) return;
      update({
        ...state,
        report: undefined,
        ...(submitted && !active ? { pendingReportToast: {} } : {}),
      });
    },
    retireReport(targetNonce) {
      if (state.report?.nonce !== targetNonce) return;
      update({
        ...state,
        report: undefined,
      });
    },
    clearPendingReportToast(token) {
      if (state.pendingReportToast !== token) return;
      update({
        ...state,
        pendingReportToast: undefined,
      });
    },
    openPluginAction({ action, session, messageId, trigger }) {
      update({
        ...state,
        pluginAction: {
          action,
          session,
          messageId,
          trigger: trigger ?? null,
          nonce: ++nonce,
        },
        mediaViewer: undefined,
      });
    },
    closePluginAction(targetNonce) {
      if (state.pluginAction?.nonce !== targetNonce) return;
      update({
        ...state,
        pluginAction: undefined,
      });
    },
    openMediaViewer(request) {
      update({
        ...state,
        pluginAction: undefined,
        mediaViewer:
          request.kind === "image"
            ? {
                kind: "image",
                attachment: request.attachment,
                source: request.source,
                alt: request.alt ?? "Attachment preview",
                trigger: request.trigger ?? null,
                nonce: ++nonce,
              }
            : {
                kind: "video",
                attachment: request.attachment,
                source: request.source,
                poster: request.poster,
                initialTime: request.initialTime,
                onError: request.onError,
                onTime: request.onTime,
                trigger: request.trigger ?? null,
                nonce: ++nonce,
              },
      });
    },
    closeMediaViewer(targetNonce) {
      if (state.mediaViewer?.nonce !== targetNonce) return;
      update({
        ...state,
        mediaViewer: undefined,
      });
    },
  };
}

function isElementAvailable(
  element: HTMLElement | null | undefined,
): element is HTMLElement {
  if (!element?.isConnected) return false;
  // Base UI modal dialogs mark background subtrees aria-hidden="true" in a
  // passive effect and clean it up after finalFocus runs in layout cleanup,
  // so check real DOM availability ([hidden], [inert], disabled) instead.
  if (element.closest("[hidden], [inert]")) return false;
  if (
    (element instanceof HTMLButtonElement ||
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement) &&
    element.disabled
  )
    return false;
  return true;
}

function isElementVisible(element: HTMLElement): boolean {
  const view = element.ownerDocument.defaultView;
  if (!view) return true;
  const style = view.getComputedStyle(element);
  if (style.visibility === "hidden" || style.visibility === "collapse")
    return false;
  for (
    let node: HTMLElement | null = element;
    node;
    node = node.parentElement
  ) {
    if (view.getComputedStyle(node).display === "none") return false;
  }
  return true;
}

function isInsideScrollerViewport(
  trigger: HTMLElement,
  scroller: HTMLElement | null | undefined,
): boolean {
  if (!scroller?.isConnected) return true;
  const scrollerRect = scroller.getBoundingClientRect();
  const hasScrollerBox = scrollerRect.width > 0 || scrollerRect.height > 0;
  if (!hasScrollerBox) return true;
  const triggerRect = trigger.getBoundingClientRect();
  const hasTriggerBox = triggerRect.width > 0 || triggerRect.height > 0;
  if (!hasTriggerBox) return false;
  return (
    triggerRect.bottom > scrollerRect.top &&
    triggerRect.top < scrollerRect.bottom &&
    triggerRect.right > scrollerRect.left &&
    triggerRect.left < scrollerRect.right
  );
}

/** Returns `trigger` if connected, visible, and inside scroller viewport (no jolt-scroll); else `scroller` if available; else `false`. */
export function resolveOverlayFinalFocus(
  trigger: HTMLElement | null | undefined,
  scroller?: HTMLElement | null | undefined,
): HTMLElement | false {
  if (
    isElementAvailable(trigger) &&
    isElementVisible(trigger) &&
    isInsideScrollerViewport(trigger, scroller)
  ) {
    return trigger;
  }
  if (isElementAvailable(scroller) && isElementVisible(scroller)) {
    return scroller;
  }
  return false;
}

export function useMessageListOverlay():
  | MessageListOverlayController
  | undefined {
  return useContext(OverlayControllerContext);
}

export function useIsMessageReporting(messageId: string): boolean {
  const overlay = useContext(OverlayControllerContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      overlay ? overlay.subscribeReporting(messageId, listener) : noSubscribe(),
    [overlay, messageId],
  );
  const getSnapshot = useCallback(
    () => (overlay ? overlay.isReporting(messageId) : false),
    [overlay, messageId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function MessageListOverlayProvider({
  scroller,
  rows,
  session,
  extensions,
  onOpenLink,
  canOpenLink,
  children,
}: MessageListOverlayProviderProps): ReactElement {
  const [store] = useState(createOverlayStore);
  // Keep controller identity stable across row updates so memoized rows never
  // re-render when the list changes or another row opens an overlay.
  const controller = useMemo<MessageListOverlayController>(
    () => ({
      scroller,
      openReport: store.openReport,
      openPluginAction: store.openPluginAction,
      openMediaViewer: store.openMediaViewer,
      isReporting: store.isReporting,
      subscribeReporting: store.subscribeReporting,
    }),
    [scroller, store],
  );
  const slotValue = useMemo(
    () => ({
      store,
      host: {
        scroller,
        rows,
        session,
        extensions,
        onOpenLink,
        canOpenLink,
      },
    }),
    [store, scroller, rows, session, extensions, onOpenLink, canOpenLink],
  );
  return (
    <OverlayControllerContext.Provider value={controller}>
      <OverlaySlotContext.Provider value={slotValue}>
        {children}
      </OverlaySlotContext.Provider>
    </OverlayControllerContext.Provider>
  );
}

export function MessageListOverlaySlot(): ReactElement | null {
  const slot = useContext(OverlaySlotContext);
  const active = useConversationPresentation();
  const notify = useToastNotification();
  const activeRef = useRef(active);
  activeRef.current = active;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const state = useSyncExternalStore(
    slot?.store.subscribe ?? noSubscribe,
    slot?.store.getSnapshot ?? (() => emptyOverlayState),
    slot?.store.getSnapshot ?? (() => emptyOverlayState),
  );

  const announcedToast = useRef<object | undefined>(undefined);
  useEffect(() => {
    const token = state.pendingReportToast;
    if (!slot || !active || !token) return;
    if (announcedToast.current === token) return;
    announcedToast.current = token;
    slot.store.clearPendingReportToast(token);
    notify("Report submitted to community moderators", "success", {
      timeout: 5000,
    });
  }, [slot, active, state.pendingReportToast, notify]);

  const report = state.report;
  const reportFn = slot?.host.session?.messages.report;
  const validReport =
    report && report.session === slot?.host.session && reportFn
      ? report
      : undefined;
  useEffect(() => {
    if (slot && report && !validReport) {
      slot.store.retireReport(report.nonce);
    }
  }, [slot, report, validReport]);

  const mediaViewer = state.mediaViewer;
  useEffect(() => {
    if (slot && mediaViewer && !active) {
      slot.store.closeMediaViewer(mediaViewer.nonce);
    }
  }, [slot, mediaViewer, active]);

  if (!slot) return null;
  const { store, host } = slot;
  const { scroller } = host;

  const shownMediaViewer = active ? mediaViewer : undefined;

  return (
    <>
      {validReport && reportFn && (
        <ReportMessageDialog
          key={`${validReport.messageId}:${validReport.nonce}`}
          report={(type, note) => reportFn(validReport.messageId, type, note)}
          close={(submitted) => {
            if (!mounted.current) return;
            store.closeReport(validReport.nonce, submitted, activeRef.current);
            if (submitted && activeRef.current) {
              notify("Report submitted to community moderators", "success", {
                timeout: 5000,
              });
            }
          }}
          finalFocus={() =>
            resolveOverlayFinalFocus(validReport.trigger, scroller.current)
          }
        />
      )}
      {state.pluginAction && (
        <PluginActionOverlayHost
          key={`${contributionKey(state.pluginAction.action)}:${state.pluginAction.nonce}`}
          overlay={state.pluginAction}
          host={host}
          active={active}
          onClose={() =>
            store.closePluginAction(state.pluginAction?.nonce ?? -1)
          }
        />
      )}
      {shownMediaViewer &&
        (shownMediaViewer.kind === "image"
          ? createPortal(
              <MediaViewer
                key={shownMediaViewer.nonce}
                title="Image attachment"
                close={() => store.closeMediaViewer(shownMediaViewer.nonce)}
                restoreFocus={() =>
                  resolveOverlayFinalFocus(
                    shownMediaViewer.trigger,
                    scroller.current,
                  )
                }
              >
                <MediaContextMenu
                  kind="image"
                  url={shownMediaViewer.attachment.url}
                  source={shownMediaViewer.source}
                  name={shownMediaViewer.attachment.name}
                >
                  <img
                    className={styles.mediaViewerImage}
                    src={shownMediaViewer.source}
                    alt={shownMediaViewer.alt}
                  />
                </MediaContextMenu>
              </MediaViewer>,
              document.body,
            )
          : createPortal(
              <VideoViewerOverlay
                key={shownMediaViewer.nonce}
                mediaViewer={shownMediaViewer}
                scroller={scroller}
                close={() => store.closeMediaViewer(shownMediaViewer.nonce)}
              />,
              document.body,
            ))}
    </>
  );
}

const emptyOverlayState: OverlayState = Object.freeze({});

function PluginActionOverlayHost({
  overlay,
  host,
  active,
  onClose,
}: {
  overlay: PluginActionOverlay;
  host: OverlayHostProps;
  active: boolean;
  onClose(): void;
}) {
  const { scroller, rows, session, extensions, onOpenLink, canOpenLink } = host;
  const actionsRegistry = extensions?.actions;
  const actions = useSyncExternalStore(
    actionsRegistry?.subscribe ?? noSubscribe,
    actionsRegistry?.snapshot ?? (() => noActions),
    actionsRegistry?.snapshot ?? (() => noActions),
  );
  const liveRow = rows.find((item) => item.id === overlay.messageId);
  const valid = (() => {
    if (
      !active ||
      !session ||
      overlay.session !== session ||
      !actionsRegistry ||
      !liveRow ||
      !actions.includes(overlay.action)
    )
      return false;
    try {
      return overlay.action.matches(liveRow, session);
    } catch {
      return false;
    }
  })();

  const focusRestored = useRef(false);
  const scheduleFocusReturn = useCallback(() => {
    if (focusRestored.current) return;
    focusRestored.current = true;
    const trigger = overlay.trigger;
    const scrollerEl = scroller.current;
    // Wait past Base UI's single-microtask returnFocus so we only step in when
    // focus dropped to body (unmounted trigger) or landed on an offscreen trigger,
    // without overriding deliberate focus moves elsewhere.
    queueMicrotask(() => {
      queueMicrotask(() => {
        const doc = scrollerEl?.ownerDocument ?? document;
        const currentFocus = doc.activeElement;
        const target = resolveOverlayFinalFocus(trigger, scrollerEl);
        if (!target) return;
        const droppedToBody =
          currentFocus === null || currentFocus === doc.body;
        const landedOnOffscreenTrigger =
          currentFocus === trigger && target !== trigger;
        if (droppedToBody || landedOnOffscreenTrigger) {
          target.focus({ preventScroll: true });
        }
      });
    });
  }, [overlay.trigger, scroller]);

  useEffect(() => {
    if (!valid) {
      if (active) scheduleFocusReturn();
      onClose();
    }
  }, [valid, active, onClose, scheduleFocusReturn]);

  const closeAction = useCallback(() => {
    scheduleFocusReturn();
    onClose();
  }, [onClose, scheduleFocusReturn]);

  const view = useComposerScope();
  const inView = !!view;
  const viewRoot = view?.rootId;
  const rootId = liveRow ? (liveRow.threadRootId ?? liveRow.id) : "";
  const openLink = useCallback(
    (url: string) =>
      onOpenLink(url, {
        rootId,
        ...(inView && { view: { rootId: viewRoot } }),
      }),
    [onOpenLink, rootId, inView, viewRoot],
  );

  const defaultDialogFinalFocus = useCallback(
    () => resolveOverlayFinalFocus(overlay.trigger, scroller.current),
    [overlay.trigger, scroller],
  );

  if (!valid || !liveRow || !session || !actionsRegistry) return null;

  return (
    <ContributionBoundary
      key={`${contributionKey(overlay.action)}:${overlay.nonce}`}
      fallback={null}
    >
      <DialogFinalFocusContext value={defaultDialogFinalFocus}>
        <TargetOpenerProvider canOpen={canOpenLink} open={openLink}>
          <WithTargetOpener
            component={overlay.action.component}
            props={{
              message: liveRow,
              session,
              close: closeAction,
            }}
            registry={actionsRegistry}
            entry={overlay.action}
          />
        </TargetOpenerProvider>
      </DialogFinalFocusContext>
    </ContributionBoundary>
  );
}

function VideoViewerOverlay({
  mediaViewer,
  scroller,
  close,
}: {
  mediaViewer: Extract<MediaViewerOverlay, { kind: "video" }>;
  scroller: RefObject<HTMLElement | null>;
  close(): void;
}) {
  const expandedVideo = useRef<HTMLVideoElement>(null);
  return (
    <MediaViewer
      title="Video attachment"
      close={close}
      restoreFocus={() =>
        resolveOverlayFinalFocus(mediaViewer.trigger, scroller.current)
      }
    >
      <VideoPlayer
        attachmentUrl={mediaViewer.attachment.url}
        downloadName={mediaViewer.attachment.name ?? ""}
        source={mediaViewer.source}
        poster={mediaViewer.poster}
        videoRef={expandedVideo}
        initialTime={mediaViewer.initialTime}
        onError={() => {
          mediaViewer.onError?.();
        }}
        onTime={(seconds) => {
          mediaViewer.onTime?.(seconds);
        }}
      />
    </MediaViewer>
  );
}
