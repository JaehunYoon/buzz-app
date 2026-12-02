// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplyBranch } from "../ReplyBranch";
import { useMessageReveal } from "../use-message-reveal";
import {
  ThreadVirtualList,
  useThreadVirtualShellState,
  useThreadVirtualizer,
  type ThreadVirtualizerHandle,
} from "./use-thread-virtualizer";

type SimpleRow = Readonly<{
  id: string;
  text: string;
}>;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function installPaneGeometry(
  pane: HTMLElement,
  list: HTMLElement,
  viewportHeight = 500,
  width = 500,
) {
  let top = 0;
  const totalHeight = () => 100 + (Number.parseFloat(list.style.height) || 0);

  Object.defineProperties(pane, {
    clientHeight: { configurable: true, get: () => viewportHeight },
    clientWidth: { configurable: true, get: () => width },
    scrollHeight: { configurable: true, get: () => Math.round(totalHeight()) },
    scrollTop: {
      configurable: true,
      get: () => {
        top = Math.max(
          0,
          Math.min(top, Math.max(0, totalHeight() - viewportHeight)),
        );
        return top;
      },
      set: (value: number) => {
        top = Math.max(
          0,
          Math.min(value, Math.max(0, totalHeight() - viewportHeight)),
        );
      },
    },
  });

  pane.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
    if (!options || typeof options === "number" || options.top === undefined) {
      return;
    }
    pane.scrollTop = options.top;
  });

  pane.getBoundingClientRect = () => new DOMRect(0, 0, width, viewportHeight);
  list.getBoundingClientRect = () =>
    new DOMRect(
      0,
      100 - pane.scrollTop,
      width,
      Number.parseFloat(list.style.height) || 0,
    );

  // Give virtualized row elements realistic 40px border boxes in jsdom.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this === pane) return new DOMRect(0, 0, width, viewportHeight);
      if (this === list) {
        return new DOMRect(
          0,
          100 - pane.scrollTop,
          width,
          Number.parseFloat(list.style.height) || 0,
        );
      }
      const owner = this.closest<HTMLElement>("li[data-owner]");
      if (owner && list.contains(owner)) {
        const rowTop =
          100 + (Number.parseFloat(owner.style.top) || 0) - pane.scrollTop;
        return new DOMRect(0, rowTop, width, 40);
      }
      return new DOMRect(0, 0, width, 0);
    },
  );
}

describe("Layer 3 — useThreadVirtualizer & ThreadVirtualList", () => {
  it("keeps DOM mount count bounded on a 460-item thread, isolates outer shell renders, emits truthful ARIA, and supports ensureMounted", async () => {
    const items: SimpleRow[] = Array.from({ length: 460 }, (_, i) => ({
      id: `reply-${i}`,
      text: `Reply ${i}`,
    }));

    let shellRenders = 0;
    let handleRef: ThreadVirtualizerHandle<SimpleRow> | undefined;
    let paneEl: HTMLElement | null = null;
    let listEl: HTMLOListElement | null = null;

    function ThreadShell() {
      shellRenders++;
      const scroller = useRef<HTMLElement>(null);
      const virtualizer = useThreadVirtualizer({
        scroller,
        items,
        toLayoutItem: (item) => ({
          id: item.id,
          sig: 1,
          volatile: false,
          estimate: 40,
        }),
        overscanPx: 800,
      });
      handleRef = virtualizer;
      const shellState = useThreadVirtualShellState(virtualizer.controller);

      return (
        <section
          ref={(el) => {
            scroller.current = el;
            paneEl = el;
            if (el && listEl) installPaneGeometry(el, listEl);
          }}
          data-mode={shellState.mode}
        >
          <div ref={virtualizer.headerRef}>Thread Root</div>
          <ThreadVirtualList
            virtualizer={virtualizer}
            active={true}
            renderItem={(item, _pos, domProps) => (
              <li key={item.id} {...domProps}>
                <article data-message-id={item.id}>{item.text}</article>
              </li>
            )}
          />
          <div ref={virtualizer.tailRef} />
        </section>
      );
    }

    const { container } = render(<ThreadShell />);
    listEl = container.querySelector("ol");
    if (!paneEl || !listEl || !handleRef) {
      throw new Error("Expected virtualizer harness elements to mount");
    }
    const pane = paneEl as HTMLElement;
    const list = listEl as HTMLOListElement;
    const handle = handleRef as ThreadVirtualizerHandle<SimpleRow>;
    installPaneGeometry(pane, list);

    act(() => {
      handle.controller.followLatest();
    });

    const mountedRows = list.querySelectorAll<HTMLLIElement>("li[data-owner]");
    // Bounded O(viewport + overscan): ~500px viewport + 800px overscan above -> ~34 rows, far below 460.
    expect(mountedRows.length).toBeGreaterThan(10);
    expect(mountedRows.length).toBeLessThan(80);

    // Truthful ARIA: every mounted item has aria-setsize="-1" and NO aria-posinset.
    for (const row of mountedRows) {
      expect(row.getAttribute("aria-setsize")).toBe("-1");
      expect(row.hasAttribute("aria-posinset")).toBe(false);
    }

    // Move into reading mode and settle shell renders, then scroll through middle of thread.
    act(() => {
      pane.scrollTop = 9000;
      pane.dispatchEvent(new Event("scroll"));
    });
    const rendersBeforeScrolling = shellRenders;

    // Scrolling through different windows in reading mode must NOT re-render the outer shell!
    for (const offset of [8000, 6500, 5000, 3500]) {
      act(() => {
        pane.scrollTop = offset;
        pane.dispatchEvent(new Event("scroll"));
      });
    }
    expect(shellRenders).toBe(rendersBeforeScrolling);
    expect(list.querySelectorAll("li[data-owner]").length).toBeLessThan(80);

    // Offscreen item `reply-450` is not currently mounted; ensureMounted mounts it for logical stepping.
    expect(list.querySelector('[data-message-id="reply-450"]')).toBeNull();

    let mountedTarget: HTMLElement | null = null;
    await act(async () => {
      mountedTarget = await handle.ensureMounted("reply-450");
    });
    if (!mountedTarget) {
      throw new Error("Expected ensureMounted to return a connected element");
    }
    const targetEl = mountedTarget as HTMLElement;
    expect(targetEl.dataset.messageId).toBe("reply-450");
    expect(list.querySelector('[data-message-id="reply-450"]')).toBe(targetEl);
  });
});

describe("Helper Prep — ReplyBranch scrollNearest & useMessageReveal place", () => {
  it("delegates ReplyBranch expand and collapse scrolling to scrollNearest when provided", () => {
    const scrollNearest = vi.fn();
    const nativeScrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: nativeScrollIntoView,
    });

    function BranchHarness() {
      const [open, setOpen] = useState(false);
      return (
        <ReplyBranch
          scrollNearest={scrollNearest}
          message={<div data-message-id="parent">Parent</div>}
          layout="thread"
          summary="1 reply"
          label="View 1 reply"
          collapseLabel="Collapse 1 reply"
          hasReplies={true}
          open={open}
          depth={0}
          onExpand={() => setOpen(true)}
          onCollapse={() => setOpen(false)}
        >
          <div data-message-id="child">Nested reply</div>
        </ReplyBranch>
      );
    }

    render(<BranchHarness />);
    act(() => {
      screen.getByRole("button", { name: "View 1 reply" }).click();
    });
    expect(scrollNearest).toHaveBeenCalledTimes(1);
    expect(scrollNearest.mock.calls[0]?.[0]?.dataset.messageId).toBe("child");
    expect(nativeScrollIntoView).not.toHaveBeenCalled();

    act(() => {
      screen.getByRole("button", { name: "Collapse 1 reply" }).click();
    });
    expect(scrollNearest).toHaveBeenCalledTimes(2);
    expect(nativeScrollIntoView).not.toHaveBeenCalled();

    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it("delegates useMessageReveal scroll placement to place(row) instead of native scrollIntoView", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++nextFrame, cb);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));

    const nativeScrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: nativeScrollIntoView,
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );

    const place = vi.fn();
    const complete = vi.fn();
    const abortController = new AbortController();

    function RevealHarness() {
      const scroller = useRef<HTMLDivElement>(null);
      const settled = useRef(false);
      useMessageReveal({
        scroller,
        settled,
        messageId: "target-msg",
        signal: abortController.signal,
        ready: true,
        complete,
        place,
      });
      return (
        <div ref={scroller}>
          <div data-message-id="target-msg">
            Target
            <div data-highlight-surface="" />
          </div>
        </div>
      );
    }

    render(<RevealHarness />);

    const runFrame = async () => {
      await act(async () => {
        for (const [id, cb] of [...frames]) {
          if (!frames.delete(id)) continue;
          cb(performance.now());
        }
      });
    };

    await runFrame(); // attach observers & schedule
    await runFrame(); // reveal & call place(row)
    await runFrame(); // verify & complete

    expect(place).toHaveBeenCalledTimes(1);
    expect(place.mock.calls[0]?.[0]?.dataset.messageId).toBe("target-msg");
    expect(nativeScrollIntoView).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();

    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });
});
