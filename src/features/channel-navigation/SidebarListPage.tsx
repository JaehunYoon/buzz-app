import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { AnimatePresence, usePresence } from "motion/react";
import styles from "./SidebarFrame.module.css";

type Props = {
  /** The open page, if any. A new id slides the old page out first. */
  id: string | undefined;
  /** The sidebar's main list, which slides aside while a page shows. */
  list: RefObject<HTMLElement | null>;
  /** Escape on the page asks to go back. */
  onBack(): void;
  children: ReactNode;
};

/**
 * A second page of the sidebar's list, one level deep. It lays out in the
 * list's own frame with the list's own scrollport geometry, so spacing, edge
 * fades and row sizing match the main list by construction. It slides in from
 * the right as the main list slides aside, and back on close. The main list
 * stays mounted, keeps its scroll position and goes inert while covered.
 * Callers own what the page shows and where focus goes.
 */
export function SidebarListPage({ id, list, onBack, children }: Props) {
  return (
    <AnimatePresence>
      {id !== undefined && (
        <Page key={id} list={list} onBack={onBack}>
          {children}
        </Page>
      )}
    </AnimatePresence>
  );
}

function Page({ list, onBack, children }: Omit<Props, "id">) {
  const page = useRef<HTMLDivElement>(null);
  const [present, remove] = usePresence();
  useLayoutEffect(() => {
    const main = list.current;
    if (!main) return;
    main.inert = present;
    return () => {
      main.inert = false;
    };
  }, [list, present]);
  useSlide(page, list, present, remove);
  // Escape anywhere on the page asks to go back.
  const back = useRef(onBack);
  back.current = onBack;
  useLayoutEffect(() => {
    const node = page.current;
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      back.current();
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <div
      ref={page}
      className={`${styles.channelList} ${styles.channelListPage}`}
      data-sidebar-page=""
      inert={!present}
    >
      <div
        className={`${styles.channelListContent} ${styles.channelListPageContent}`}
      >
        {children}
      </div>
    </div>
  );
}

/** Motion tokens, read where the page paints so scaled themes agree. */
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

/** How far the main list slides aside, as a share of its width, while covered. */
const ASIDE = "-30%";

/**
 * Slides the page in from the right as the main list slides aside and fades,
 * and reverses both before presence removes the page. Each move starts from
 * what is painted, so going back mid-slide turns around in place. Scripted,
 * so it plays whatever the style timing. The main list holds its covered pose
 * until the page is gone.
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
    const page = panel.current;
    const base = list.current;
    const entering = !mounted.current;
    mounted.current = true;
    if (!page || !base) {
      if (!present) remove?.();
      return;
    }
    // What is painted now, before the previous move is cancelled.
    const from = entering
      ? { page: "translateX(100%)", base: "none", opacity: "1" }
      : {
          page: getComputedStyle(page).transform,
          base: getComputedStyle(base).transform,
          opacity: getComputedStyle(base).opacity,
        };
    for (const animation of running.current) animation.cancel();
    running.current = [];
    const to = present
      ? { page: "none", base: `translateX(${ASIDE})`, opacity: "0" }
      : { page: "translateX(100%)", base: "none", opacity: "1" };
    if (immediate() || typeof page.animate !== "function") {
      if (!present) remove?.();
      else
        running.current = [
          base.animate([{ opacity: 0 }, { opacity: 0 }], { fill: "forwards" }),
        ];
      return;
    }
    const options: KeyframeAnimationOptions = present
      ? {
          duration: milliseconds(token(page, "--duration-glide", "400ms")),
          easing: token(
            page,
            "--easing-enter",
            "cubic-bezier(0.23, 1, 0.32, 1)",
          ),
          fill: "forwards",
        }
      : {
          duration: milliseconds(token(page, "--duration-settle", "220ms")),
          easing: token(
            page,
            "--easing-settle",
            "cubic-bezier(0.645, 0.045, 0.355, 1)",
          ),
          fill: "forwards",
        };
    running.current = [
      page.animate([{ transform: from.page }, { transform: to.page }], options),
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
        // The main list is back at rest; drop its held pose with the page.
        for (const animation of finishing) animation.cancel();
        remove?.();
      },
      // Reopening cancelled the slide out; the page stays.
      () => {},
    );
  }, [panel, list, present, remove]);
  // Gone mid-slide (the sidebar unmounted), the main list keeps no held pose.
  useLayoutEffect(
    () => () => {
      for (const animation of running.current) animation.cancel();
    },
    [],
  );
}
