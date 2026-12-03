import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, usePresence } from "motion/react";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { useScrollEdges } from "../../shared/design-system/ui/useScrollEdges";
import { CaretLeftIcon } from "../../shared/design-system/icons";
import styles from "./Channels.module.css";

type HeadingButtons = (menu: {
  open: boolean;
  setOpen(open: boolean): void;
  trigger: RefObject<HTMLButtonElement | null>;
}) => ReactNode;

type Opened = { card: string; opener: HTMLElement | null };

type SidebarSheet = {
  /** The card whose conversations the sheet shows, if one is open. */
  card: string | undefined;
  /** The sidebar's list, which slides aside while the subnav shows. */
  list: RefObject<HTMLElement | null>;
  show(card: string, opener: HTMLElement | null): void;
  /** `focus`: send focus back to "See more"; opening a conversation doesn't. */
  close(focus?: boolean): void;
  host: HTMLElement | null;
  setHost(host: HTMLElement | null): void;
};

const SidebarSheetContext = createContext<SidebarSheet | undefined>(undefined);

/** The sheet over the sidebar's list, when this sidebar has one. */
export function useSidebarSheet() {
  return useContext(SidebarSheetContext);
}

/**
 * One card's conversations at a time, in a sheet over the sidebar's list. The
 * list behind keeps its place and goes inert until the sheet closes. Wraps
 * every card, including those a plugin renders outside the list, so each can
 * open the sheet; SidebarSheetHost marks where it shows.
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
  // Where focus goes back to once the list behind is no longer inert.
  const restore = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const nav = list.current;
    if (!nav) return;
    nav.inert = !!card;
    const opener = restore.current;
    restore.current = null;
    // The leaving sheet still holds focus while it sinks away.
    const active = document.activeElement;
    if (
      !card &&
      opener?.isConnected &&
      (!active ||
        active === document.body ||
        active.closest("[data-sidebar-sheet]"))
    )
      opener.focus({ preventScroll: true });
    return () => {
      nav.inert = false;
    };
  }, [card, list]);
  const value = useMemo<SidebarSheet>(
    () => ({
      card,
      list,
      host,
      setHost,
      show: (card, opener) => setOpened({ card, opener }),
      close: (focus = true) => {
        restore.current = focus ? (opened?.opener ?? null) : null;
        setOpened(undefined);
      },
    }),
    [card, opened?.opener, host, list],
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

/**
 * Every conversation of one card, in a subnav that slides in over the
 * sidebar's list from the right as the list slides aside to the left, and
 * slides back out on Back. It is one card filling the list, under the card's
 * name with a back chevron and the card's own heading buttons. Back takes
 * focus. Back, the name or Escape returns to the list and sends focus to
 * "See all". Opening a conversation keeps the subnav, so you can open another.
 */
export function SidebarSectionSheet({
  card,
  title,
  heading,
  buttons,
  children,
}: {
  card: string;
  title: string;
  /** The card's own icon and name, so the subnav reads as the same card. */
  heading: ReactNode;
  /** The card's own heading buttons, given this subnav's menu. */
  buttons: HeadingButtons;
  children: ReactNode;
}) {
  const sheet = useSidebarSheet();
  if (!sheet?.host) return null;
  return createPortal(
    <AnimatePresence>
      {sheet.card === card && (
        <OpenSheet
          key={card}
          title={title}
          heading={heading}
          buttons={buttons}
          close={sheet.close}
          list={sheet.list}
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
  list,
  children,
}: {
  title: string;
  heading: ReactNode;
  buttons: HeadingButtons;
  close(focus?: boolean): void;
  list: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const edges = useScrollEdges("block");
  const [present, remove] = usePresence();
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  useSlide(panel, list, present, remove);
  return (
    <section
      ref={panel}
      className={styles.sectionSheet}
      aria-label={title}
      data-sidebar-sheet=""
      data-sidebar-card=""
      inert={!present}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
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
          {heading}
        </button>
      </NavigationSectionHeading>
      <div
        ref={edges}
        className={styles.sectionSheetRows}
        data-scroll-fade="scrolled"
      >
        {children}
      </div>
    </section>
  );
}

/** Motion tokens, read where the subnav paints so scaled themes agree. */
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

/** How far the list slides aside, as a share of its width, while covered. */
const ASIDE = "-30%";

/**
 * Slides the subnav in from the right as the list slides aside and fades, and
 * reverses both on Back before presence removes the subnav. Each move starts
 * from what is painted, so Back during the slide in, or reopening during the
 * slide out, turns around in place. Scripted, so it plays whatever the style
 * timing. The list holds its covered pose until the subnav is gone.
 */
function useSlide(
  panel: RefObject<HTMLElement | null>,
  list: RefObject<HTMLElement | null>,
  present: boolean,
  remove: (() => void) | null | undefined,
) {
  const running = useRef<Animation[]>([]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    const sheet = panel.current;
    const base = list.current;
    const entering = !mounted.current;
    mounted.current = true;
    if (!sheet || !base) {
      if (!present) remove?.();
      return;
    }
    // What is painted now, before the previous move is cancelled.
    const from = entering
      ? { sheet: "translateX(100%)", base: "none", opacity: "1" }
      : {
          sheet: getComputedStyle(sheet).transform,
          base: getComputedStyle(base).transform,
          opacity: getComputedStyle(base).opacity,
        };
    for (const animation of running.current) animation.cancel();
    running.current = [];
    const to = present
      ? { sheet: "none", base: `translateX(${ASIDE})`, opacity: "0" }
      : { sheet: "translateX(100%)", base: "none", opacity: "1" };
    if (immediate() || typeof sheet.animate !== "function") {
      if (!present) remove?.();
      else
        running.current = [
          base.animate([{ opacity: 0 }, { opacity: 0 }], { fill: "forwards" }),
        ];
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
          fill: "forwards",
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
    running.current = [
      sheet.animate(
        [{ transform: from.sheet }, { transform: to.sheet }],
        options,
      ),
      base.animate(
        [
          { transform: from.base, opacity: from.opacity },
          { transform: to.base, opacity: to.opacity },
        ],
        options,
      ),
    ];
    if (present) return;
    const finishing = running.current;
    void Promise.all(finishing.map((animation) => animation.finished)).then(
      () => {
        // The list is back at rest; drop its held pose with the subnav.
        for (const animation of finishing) animation.cancel();
        remove?.();
      },
      // Reopening cancelled the slide out; the subnav stays.
      () => {},
    );
  }, [panel, list, present, remove]);
  // Gone mid-slide (the sidebar unmounted), the list keeps no held pose.
  useLayoutEffect(
    () => () => {
      for (const animation of running.current) animation.cancel();
    },
    [],
  );
}
