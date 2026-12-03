import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, useIsPresent, usePresence } from "motion/react";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { useScrollEdges } from "../../shared/design-system/ui/useScrollEdges";
import { CaretLeftIcon, FoldIcon } from "../../shared/design-system/icons";
import { SidebarListPage } from "../../features/channel-navigation/SidebarListPage";
import { useSeeAllStyle } from "../../shared/see-all-style";
import { steppingConversation } from "./conversation-rows";
import styles from "./Channels.module.css";

type HeadingButtons = (menu: {
  open: boolean;
  setOpen(open: boolean): void;
  trigger: RefObject<HTMLButtonElement | null>;
  toggle?: ReactNode;
}) => ReactNode;

type Opened = { card: string; opener: HTMLElement | null };

/** Where focus goes once the card closes: "See more", a conversation's row
 * in the list, or nowhere. */
type Return = boolean | { conversation: string };

type SidebarSheet = {
  /** The card whose conversations the sheet shows, if one is open. */
  card: string | undefined;
  /** The card that opened the sheet, which it grows from and shrinks onto. */
  origin: HTMLElement | null;
  /** The list's rows, which the subnav slides aside while it shows. */
  rows: RefObject<HTMLElement | null>;
  show(card: string, opener: HTMLElement | null): void;
  /** Focus goes back to "See more" unless told where else. */
  close(focus?: Return): void;
  /** The card is gone: close its sheet, if it's the one open. */
  forget(card: string): void;
  host: HTMLElement | null;
  setHost(host: HTMLElement | null): void;
};

const SidebarSheetContext = createContext<SidebarSheet | undefined>(undefined);

/** The sheet over the sidebar's list, when this sidebar has one. */
export function useSidebarSheet() {
  return useContext(SidebarSheetContext);
}

const ROW = (id: string) =>
  `button[data-channel-id="${CSS.escape(id)}"], button[data-solo-channel-id="${CSS.escape(id)}"]`;

/**
 * One card's conversations at a time, in a sheet over the sidebar's list. The
 * list's rows behind keep their place and go inert until the sheet closes;
 * the sheet lies inside the list's navigation, so every scan of its rows finds
 * the open card's. Wraps every card, including those a plugin renders outside
 * the list, so each can open the sheet; SidebarSheetHost marks where it shows.
 */
export function SidebarSheetScope({
  list,
  children,
}: {
  list: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState<Opened>();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const card = opened?.card;
  // Where focus goes once the rows behind are no longer inert.
  const restore = useRef<{ to: Return; opener: HTMLElement | null }>(undefined);
  useLayoutEffect(() => {
    const rows = list.current?.querySelector<HTMLElement>(
      ":scope > [data-sidebar-list-content]",
    );
    if (!rows) return;
    rows.inert = !!card;
    const back = restore.current;
    restore.current = undefined;
    // The leaving sheet still holds focus while it shrinks away.
    const active = document.activeElement;
    if (
      !card &&
      back?.to &&
      (!active ||
        active === document.body ||
        active.closest("[data-sidebar-sheet]"))
    ) {
      const row =
        typeof back.to === "object"
          ? rows.querySelector<HTMLElement>(ROW(back.to.conversation))
          : null;
      row?.focus({ preventScroll: true });
      // A row past the card's edge can't take focus; "See more" can.
      if (!row || document.activeElement !== row)
        if (back.opener?.isConnected)
          back.opener.focus({ preventScroll: true });
    }
    return () => {
      rows.inert = false;
    };
  }, [card, list]);
  const opener = opened?.opener ?? null;
  const rows = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        return (
          list.current?.querySelector<HTMLElement>(
            ":scope > [data-sidebar-list-content]",
          ) ?? null
        );
      },
    }),
    [list],
  );
  const forget = useCallback(
    (gone: string) =>
      setOpened((current) => (current?.card === gone ? undefined : current)),
    [],
  );
  const value = useMemo<SidebarSheet>(
    () => ({
      card,
      origin: opener?.closest<HTMLElement>("[data-sidebar-card]") ?? null,
      rows,
      host,
      setHost,
      show: (card, opener) => setOpened({ card, opener }),
      close: (focus = true) => {
        restore.current = { to: focus, opener };
        setOpened(undefined);
      },
      forget,
    }),
    [card, opener, rows, host, forget],
  );
  return <SidebarSheetContext value={value}>{children}</SidebarSheetContext>;
}

/** Where the open sheet shows: over the sidebar's list, beside it. */
export function SidebarSheetHost() {
  const sheet = useSidebarSheet();
  return sheet ? (
    <div ref={sheet.setHost} className={styles.sheetHost} />
  ) : null;
}

/** Opening a conversation from the sheet closes it. */
const conversation =
  "button[data-channel-id], button[data-solo-channel-id], a[href]";
const conversationId = (target: Element) =>
  target.getAttribute("data-channel-id") ??
  target.getAttribute("data-solo-channel-id");

/**
 * Every conversation of one card, in the card's own rows, over the sidebar:
 * the card itself, grown up and down from where it sits until it shows them
 * all or nearly fills the list, leaving a sliver of the cards around it. It
 * shrinks back onto the card on close. "See more" opens it; its heading's
 * collapse button takes focus. Escape, the collapse button or the heading
 * closes it and sends focus back to "See more"; opening a conversation closes
 * it too.
 */
export function SidebarSectionSheet({
  card,
  title,
  heading,
  name,
  buttons,
  children,
}: {
  card: string;
  title: string;
  /** The card's own heading label, so the sheet reads as the same card. */
  heading: ReactNode;
  /** The card's icon and name alone, which lead the subnav's back button. */
  name: ReactNode;
  /** The card's own heading buttons, given this sheet's menu. */
  buttons: HeadingButtons;
  children: ReactNode;
}) {
  const sheet = useSidebarSheet();
  // A card removed while open (Remove workspace from its own menu, a filter
  // that empties it) closes its sheet, so the list never stays inert.
  const forget = sheet?.forget;
  useLayoutEffect(() => () => forget?.(card), [forget, card]);
  const style = useSeeAllStyle();
  if (!sheet?.host) return null;
  if (style === "subnav")
    return createPortal(
      <SidebarListPage
        id={sheet.card === card ? card : undefined}
        list={sheet.rows}
        onBack={() => sheet.close()}
      >
        <CardPage
          title={title}
          name={name}
          buttons={buttons}
          close={sheet.close}
        >
          {children}
        </CardPage>
      </SidebarListPage>,
      sheet.host,
    );
  return createPortal(
    <AnimatePresence>
      {sheet.card === card && (
        <OpenSheet
          key={card}
          title={title}
          heading={heading}
          buttons={buttons}
          close={sheet.close}
          origin={sheet.origin}
        >
          {children}
        </OpenSheet>
      )}
    </AnimatePresence>,
    sheet.host,
  );
}

function OpenSheet({
  title,
  heading,
  buttons,
  close,
  origin,
  children,
}: {
  title: string;
  heading: ReactNode;
  buttons: HeadingButtons;
  close(focus?: Return): void;
  origin: HTMLElement | null;
  children: ReactNode;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The card it grew from, kept for the shrink after the sheet closes.
  const [card] = useState(origin);
  const dismiss = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const rows = useId();
  const content = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges("block");
  const rowsRef = useCallback(
    (node: HTMLDivElement | null) => {
      content.current = node;
      edges(node);
    },
    [edges],
  );
  const [present, remove] = usePresence();
  // Each time it opens, reopened mid-shrink too, Collapse takes focus.
  useLayoutEffect(() => {
    if (present) dismiss.current?.focus({ preventScroll: true });
  }, [present]);
  useSheetMotion(layer, panel, content, card, present, remove);
  return (
    <div ref={layer} className={styles.sheetLayer} inert={!present}>
      {/* The slivers of the list around the card close it, as clicking
          outside a popover does; Escape does from the keyboard. */}
      <div
        className={styles.sheetDismiss}
        aria-hidden="true"
        onClick={() => close()}
      />
      <div
        ref={panel}
        className={styles.sectionSheet}
        role="dialog"
        aria-label={title}
        data-sidebar-sheet=""
        data-sidebar-card=""
        // Menus and dialogs opened from the card portal out of it, and their
        // keys and clicks are theirs, not the card's.
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          if (!event.currentTarget.contains(event.target as Node)) return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
        onClick={(event) => {
          if (!event.currentTarget.contains(event.target as Node)) return;
          // A conversation shortcut's step keeps the card open to step on.
          if (steppingConversation()) return;
          const row = (event.target as Element).closest(conversation);
          if (!row) return;
          const id = conversationId(row);
          close(id ? { conversation: id } : false);
        }}
      >
        <NavigationSectionHeading
          disclosure
          actions={buttons({
            open: menuOpen,
            setOpen: setMenuOpen,
            trigger,
            toggle: (
              <IconButton
                ref={dismiss}
                size="compact"
                aria-label={`Collapse ${title}`}
                title="Collapse"
                onClick={() => close()}
                icon={<FoldIcon strokeWidth={2.5} size={15} />}
              />
            ),
          })}
        >
          <button
            type="button"
            aria-label={title}
            aria-expanded="true"
            aria-controls={rows}
            onClick={() => close()}
          >
            {heading}
          </button>
        </NavigationSectionHeading>
        <div
          ref={rowsRef}
          id={rows}
          className={styles.sectionSheetRows}
          data-scroll-fade="scrolled"
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * The subnav: every conversation of one card, as a second page of the
 * sidebar's list, under the card's name with a back chevron and its own
 * heading buttons. SidebarListPage lays it out and slides it. Back takes
 * focus. Back, the name or Escape returns to the list and sends focus to
 * "See all". Opening a conversation keeps the page, to open another.
 */
function CardPage({
  title,
  name,
  buttons,
  close,
  children,
}: {
  title: string;
  name: ReactNode;
  buttons: HeadingButtons;
  close(focus?: Return): void;
  children: ReactNode;
}) {
  const back = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const edges = useScrollEdges("block");
  // Reads presence only; the page, not this, holds it until it slides out.
  const present = useIsPresent();
  useLayoutEffect(() => {
    if (present) back.current?.focus({ preventScroll: true });
  }, [present]);
  return (
    <section
      className={`${styles.channelSection} ${styles.cardPage}`}
      aria-label={title}
      data-sidebar-sheet=""
      data-sidebar-card=""
    >
      <NavigationSectionHeading
        disclosure
        actions={buttons({ open: menuOpen, setOpen: setMenuOpen, trigger })}
      >
        <button
          ref={back}
          type="button"
          className={styles.subnavBack}
          aria-label={`Back from ${title}`}
          onClick={() => close()}
        >
          <CaretLeftIcon strokeWidth={2.5} size={15} aria-hidden="true" />
          {name}
        </button>
      </NavigationSectionHeading>
      <div
        ref={edges}
        className={styles.cardPageRows}
        data-scroll-fade="scrolled"
      >
        {children}
      </div>
    </section>
  );
}

/** Motion tokens, read where the sheet paints so scaled themes agree. */
function token(element: Element, name: string, fallback: string) {
  return getComputedStyle(element).getPropertyValue(name).trim() || fallback;
}
const milliseconds = (value: string) =>
  value.endsWith("ms")
    ? Number.parseFloat(value)
    : Number.parseFloat(value) * 1000;
/** Reduced motion and keyboard navigation skip the motion, as the composer's
 * sheet does. */
const immediate = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
  document.documentElement.hasAttribute("data-keyboard-navigation");

type Box = { top: number; height: number };
const px = (box: Box) => ({
  top: `${box.top}px`,
  height: `${box.height}px`,
});

/**
 * Where the open card sits in the layer: grown from the card's own place
 * until it shows every row, or reaches the layer's padding, which keeps a
 * sliver of the list visible past each end. It grows down first and up once
 * it meets the bottom. A card already near the top keeps its own gap there.
 */
function openBox(layer: HTMLElement, sheet: HTMLElement, card: Box): Box {
  const style = getComputedStyle(layer);
  const height = layer.clientHeight;
  const peek = Number.parseFloat(style.paddingBlockStart) || 0;
  // It always covers the card it grew from, so none of its rows show twice.
  const start = Math.min(peek, Math.max(0, card.top));
  const end = Math.max(
    card.top + card.height,
    height - (Number.parseFloat(style.paddingBlockEnd) || 0),
  );
  // Its full height, measured unconstrained.
  sheet.style.height = "auto";
  const natural = sheet.scrollHeight;
  sheet.style.height = "";
  const tall = Math.max(card.height, Math.min(natural, end - start));
  const top = Math.max(start, Math.min(card.top, end - tall));
  return { top, height: tall };
}

/** The card's place in the layer, clamped to what of it shows. */
function cardBox(layer: HTMLElement, card: HTMLElement | null): Box {
  const frame = layer.getBoundingClientRect();
  if (!card?.isConnected) return { top: frame.height, height: 0 };
  const rect = card.getBoundingClientRect();
  const top = Math.max(0, rect.top - frame.top);
  const bottom = Math.min(frame.height, rect.bottom - frame.top);
  return { top, height: Math.max(0, bottom - top) };
}

/**
 * Grows from the card's place to its open size, and shrinks back onto the
 * card before presence removes the sheet. Each move starts from what is
 * painted, so a close during the growth, or a reopen during the shrink,
 * turns around in place. Scripted rather than CSS transitions, so the shrink
 * plays whatever the style timing. A resize while open re-places it at once.
 */
function useSheetMotion(
  layer: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  rows: RefObject<HTMLElement | null>,
  card: HTMLElement | null,
  present: boolean,
  remove: (() => void) | null | undefined,
) {
  const running = useRef<Animation[]>([]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    const frame = layer.current;
    const sheet = panel.current;
    const entering = !mounted.current;
    mounted.current = true;
    if (!frame || !sheet) {
      if (!present) remove?.();
      return;
    }
    const origin = cardBox(frame, card);
    // Where the sheet is painted now, before the previous move is cancelled.
    const from: Box = entering
      ? origin
      : {
          top: sheet.offsetTop,
          height: sheet.getBoundingClientRect().height,
        };
    for (const animation of running.current) animation.cancel();
    running.current = [];
    const to = present ? openBox(frame, sheet, origin) : origin;
    Object.assign(sheet.style, px(to));
    if (immediate() || typeof sheet.animate !== "function") {
      if (!present) remove?.();
      return;
    }
    const options: KeyframeAnimationOptions = present
      ? {
          duration: milliseconds(token(sheet, "--duration-glide", "400ms")),
          easing: token(
            sheet,
            "--easing-enter",
            "cubic-bezier(0.23, 1, 0.32, 1)",
          ),
        }
      : {
          duration: milliseconds(token(sheet, "--duration-settle", "220ms")),
          easing: token(
            sheet,
            "--easing-settle",
            "cubic-bezier(0.645, 0.045, 0.355, 1)",
          ),
          fill: "forwards",
        };
    running.current = [sheet.animate([px(from), px(to)], options)];
    if (present) {
      // What changed while it grew (the sidebar resized, rows came or went)
      // re-places it once it settles.
      const growing = running.current;
      void Promise.all(growing.map((animation) => animation.finished)).then(
        () => {
          if (frame.isConnected)
            Object.assign(
              sheet.style,
              px(openBox(frame, sheet, cardBox(frame, card))),
            );
        },
        () => {},
      );
      return;
    }
    const finishing = running.current;
    void Promise.all(finishing.map((animation) => animation.finished)).then(
      () => remove?.(),
      // A reopen cancelled the shrink; the sheet stays.
      () => {},
    );
  }, [layer, panel, card, present, remove]);
  // A resized sidebar, or rows coming, going or changing size, re-places the
  // open card without motion, at most once a frame.
  useLayoutEffect(() => {
    const frame = layer.current;
    const sheet = panel.current;
    const list = rows.current;
    if (!frame || !sheet || !present || typeof ResizeObserver === "undefined")
      return;
    let pending: number | undefined;
    const place = () => {
      if (pending !== undefined) return;
      pending = requestAnimationFrame(() => {
        pending = undefined;
        if (
          running.current.some((animation) => animation.playState === "running")
        )
          return;
        Object.assign(
          sheet.style,
          px(openBox(frame, sheet, cardBox(frame, card))),
        );
      });
    };
    let first = true;
    const sized = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      place();
    });
    sized.observe(frame);
    const changed = new MutationObserver(place);
    if (list) changed.observe(list, { childList: true, subtree: true });
    return () => {
      if (pending !== undefined) cancelAnimationFrame(pending);
      sized.disconnect();
      changed.disconnect();
    };
  }, [layer, panel, rows, card, present]);
  // Gone mid-motion, it leaves nothing running.
  useLayoutEffect(
    () => () => {
      for (const animation of running.current) animation.cancel();
    },
    [],
  );
}
