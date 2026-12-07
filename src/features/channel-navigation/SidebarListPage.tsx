import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import styles from "./SidebarFrame.module.css";
import "./sidebar-page-transition.css";

/** A second page in the same viewport and navigation landmark as the list. */
export function SidebarListPage({
  onBack,
  children,
}: {
  onBack(): void;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape lets child controls navigate back.
    <div
      className={`${styles.channelList} ${styles.channelListPage}`}
      data-sidebar-page=""
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}
    >
      <div
        className={`${styles.channelListContent} ${styles.channelListPageContent}`}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * The browser captures the visible list before the change. The next page is
 * fully laid out before it slides into view, so moving rows between pages
 * never exposes an empty card or requires two live copies of the rows.
 */
export function useSidebarPageTransition(
  viewport: RefObject<HTMLElement | null>,
) {
  const running = useRef<ViewTransition | undefined>(undefined);
  const revision = useRef(0);

  useLayoutEffect(
    () => () => {
      revision.current++;
      running.current?.skipTransition();
      running.current = undefined;
    },
    [],
  );

  return (direction: "forward" | "back", update: () => void) => {
    const current = ++revision.current;
    running.current?.skipTransition();
    const node = viewport.current;
    if (
      !node?.getClientRects().length ||
      !document.startViewTransition ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
      document.documentElement.hasAttribute("data-keyboard-navigation")
    ) {
      update();
      return;
    }
    const root = document.documentElement;
    node.dataset.sidebarPageSnapshot = "";
    root.dataset.sidebarPageDirection = direction;
    const transition = document.startViewTransition(() => {
      if (current === revision.current) flushSync(update);
    });
    running.current = transition;
    void transition.ready.catch(() => {});
    const finish = () => {
      if (running.current && running.current !== transition) return;
      running.current = undefined;
      delete node.dataset.sidebarPageSnapshot;
      delete root.dataset.sidebarPageDirection;
    };
    void transition.finished.then(finish, finish);
  };
}
