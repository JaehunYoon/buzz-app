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
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import { useScrollEdges } from "../../shared/design-system/ui/useScrollEdges";
import { CaretLeftIcon } from "../../shared/design-system/icons";
import { SidebarListPage } from "../../features/channel-navigation/SidebarListPage";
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
  }, [card]);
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
 * Every conversation of one card, as a second page of the sidebar's list: the
 * card itself, filling the page, under its name with a back chevron and its
 * own heading buttons. The shared list page lays it out and slides it. Back
 * takes focus. Back, the name or Escape returns to the list and sends focus to
 * "See all". Opening a conversation keeps the page, so you can open another.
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
  /** The card's own icon and name, so the page reads as the same card. */
  heading: ReactNode;
  /** The card's own heading buttons, given this page's menu. */
  buttons: HeadingButtons;
  children: ReactNode;
}) {
  const sheet = useSidebarSheet();
  if (!sheet?.host) return null;
  const open = sheet.card === card;
  return createPortal(
    <SidebarListPage
      id={open ? card : undefined}
      list={sheet.list}
      onBack={() => sheet.close()}
    >
      <CardPage
        title={title}
        heading={heading}
        buttons={buttons}
        close={sheet.close}
      >
        {children}
      </CardPage>
    </SidebarListPage>,
    sheet.host,
  );
}

function CardPage({
  title,
  heading,
  buttons,
  close,
  children,
}: {
  title: string;
  heading: ReactNode;
  buttons: HeadingButtons;
  close(focus?: boolean): void;
  children: ReactNode;
}) {
  const back = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const edges = useScrollEdges("block");
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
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
          {heading}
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
