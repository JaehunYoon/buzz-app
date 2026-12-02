// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveMediaSource } from "./browser-exceptions";
import { VirtualListLayout } from "./geometry";
import { ThreadHeightCache } from "./height-cache";
import { ThreadScrollController } from "./scroll-controller";
import { solveScrollTransition } from "./solve-scroll-transition";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function createControllerFixture(
  options: {
    positioningTargets?: string[];
    deferScrollCorrection?: boolean;
    overscanPx?: number;
    layout?: VirtualListLayout;
    activeMedia?: ActiveMediaSource;
    activeMediaMessageId?: string;
    autoMountOnPublish?: boolean;
    count?: number;
    headerHeight?: number;
  } = {},
) {
  let viewport = 500;
  let width = 500;
  const headerHeight = options.headerHeight ?? 100;
  let tailHeight = 0;
  let top = 0;
  let reduced = false;
  let activeMediaMessageId = options.activeMediaMessageId;

  const pane = document.createElement("section");
  const list = document.createElement("ol");
  const header = document.createElement("header");
  const tail = document.createElement("footer");
  document.body.append(pane);
  pane.append(header, list, tail);

  const totalPaneHeight = () =>
    headerHeight + (Number.parseFloat(list.style.height) || 0) + tailHeight;

  let scrollTopWrites = 0;
  Object.defineProperties(pane, {
    clientHeight: { get: () => viewport },
    clientWidth: { get: () => width },
    scrollHeight: { get: () => Math.round(totalPaneHeight()) },
    scrollTop: {
      get: () => {
        top = Math.max(0, Math.min(top, totalPaneHeight() - viewport));
        return top;
      },
      set: (value: number) => {
        scrollTopWrites++;
        top = Math.max(0, Math.min(value, totalPaneHeight() - viewport));
      },
    },
  });

  list.getBoundingClientRect = () =>
    new DOMRect(
      0,
      headerHeight - pane.scrollTop,
      width,
      Number.parseFloat(list.style.height) || 0,
    );
  pane.getBoundingClientRect = () => new DOMRect(0, 0, width, viewport);
  tail.getBoundingClientRect = () => new DOMRect(0, 0, width, tailHeight);

  let deliver: (entries: Partial<ResizeObserverEntry>[]) => void = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: typeof deliver) {
        deliver = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));

  const controller = new ThreadScrollController(
    options.layout ?? new VirtualListLayout(),
    {
      overscanPx: options.overscanPx,
      activeMedia: options.activeMedia,
    },
  );
  const detach = controller.attach(pane, list, header, tail);

  const sizes = new Map<string, number>();
  const nodeById = new Map<string, HTMLLIElement>();
  const addNode = (id: string, before: Element | null = null) => {
    const li = document.createElement("li");
    const message = document.createElement("article");
    li.dataset.owner = id;
    message.dataset.messageId = id;
    message.textContent = `Message ${id}`;
    li.append(message);
    list.insertBefore(li, before);
    sizes.set(id, 40);
    nodeById.set(id, li);
    li.getBoundingClientRect = () =>
      new DOMRect(
        0,
        headerHeight + (Number.parseFloat(li.style.top) || 0) - pane.scrollTop,
        width,
        sizes.get(id) ?? 40,
      );
    message.getBoundingClientRect = li.getBoundingClientRect;
    return li;
  };

  const nodes = Array.from({ length: options.count ?? 180 }, (_, i) =>
    addNode(String(i)),
  );
  const node = (i: number) => {
    const el = nodes[i];
    if (!el) throw new Error(`Missing fixture row ${i}`);
    return el;
  };

  const ids = nodes.map((_, i) => String(i));
  const ownerOf = new Map(ids.map((id) => [id, id]));
  const makeModel = () => ({
    atWidth: () =>
      ids.map((id) => ({ id, estimate: 40, volatile: false, sig: 0 })),
    ownerOf,
    deferScrollCorrection: options.deferScrollCorrection ?? true,
  });
  let model = makeModel();

  const commit = (active = true) =>
    controller.commit(model, {
      active,
      positioningTargets: options.positioningTargets,
      activeMediaMessageId,
    });

  if (options.autoMountOnPublish) {
    controller.subscribe(() => {
      const mounted = controller
        .getSnapshot()
        .mountedItems.map((item) => nodeById.get(item.id))
        .filter((el): el is HTMLLIElement => !!el);
      list.replaceChildren(...mounted);
      commit();
    });
  }

  const resize = (i: number, value: number) => {
    sizes.set(String(i), value);
    deliver([
      {
        target: node(i),
        borderBoxSize: [{ blockSize: value, inlineSize: width }],
      },
    ]);
  };

  const scroll = (to: number) => {
    top = Math.max(0, Math.min(to, totalPaneHeight() - viewport));
    pane.dispatchEvent(new Event("scroll"));
  };

  const scrolls: {
    top: number;
    behavior: ScrollBehavior | undefined;
    mounted: string[];
  }[] = [];
  pane.scrollTo = vi.fn((arg?: ScrollToOptions | number) => {
    if (!arg || typeof arg === "number" || arg.top === undefined) return;
    scrolls.push({
      top: arg.top,
      behavior: arg.behavior,
      mounted: controller.getSnapshot().mountedItems.map((r) => r.id),
    });
    if (arg.behavior !== "smooth") pane.scrollTop = arg.top;
  });

  if (options.positioningTargets) pane.setAttribute("data-positioning", "");
  commit();
  if (!options.positioningTargets) controller.followLatest();
  scrolls.length = 0;
  scrollTopWrites = 0;

  return {
    pane,
    list,
    header,
    tail,
    node,
    ownerOf,
    controller,
    resize,
    scroll,
    scrolls,
    commit,
    detach,
    getScrollTopWrites: () => scrollTopWrites,
    resetScrollTopWrites: () => {
      scrollTopWrites = 0;
    },
    setActiveMediaMessageId: (id: string | undefined) => {
      activeMediaMessageId = id;
      commit();
    },
    mountOnly: (...indices: number[]) => {
      list.replaceChildren(...indices.map(node));
      commit();
    },
    prepend: (size = 40, id = `older-${ids.length}`) => {
      ids.unshift(id);
      ownerOf.set(id, id);
      addNode(id, list.firstElementChild);
      sizes.set(id, size);
      model = makeModel();
      commit();
    },
    prependMany: (count: number, size = 40) => {
      const base = ids.length;
      for (let i = count - 1; i >= 0; i--) {
        const id = `older-${base + i}`;
        ids.unshift(id);
        ownerOf.set(id, id);
        addNode(id, list.firstElementChild);
        sizes.set(id, size);
      }
      model = makeModel();
      commit();
    },
    remove: (id: string) => {
      const index = ids.indexOf(id);
      if (index === -1) return;
      ids.splice(index, 1);
      ownerOf.delete(id);
      nodeById.get(id)?.remove();
      nodeById.delete(id);
      model = makeModel();
      commit();
    },
    setTail: (height: number) => {
      tailHeight = height;
      deliver([{ target: tail }]);
    },
    setViewport: (w: number, h: number) => {
      width = w;
      viewport = h;
      deliver([{ target: pane }]);
    },
    setReducedMotion: () => {
      reduced = true;
    },
    max: () => totalPaneHeight() - viewport,
  };
}

describe("Layer 2 — 4 Modes, Echo-Free Follow & User Intent Precedence", () => {
  it("tracks all 4 modes, ignores programmatic echoes, cancels following on upward movement, and re-enters on bottom arrival", () => {
    const h = createControllerFixture({ positioningTargets: ["179"] });
    expect(h.controller.mode).toBe("positioning");
    expect(h.controller.getSnapshot().isPositioning).toBe(true);

    h.pane.removeAttribute("data-positioning");
    h.controller.followLatest();
    expect(h.controller.mode).toBe("following");
    expect(h.controller.getSnapshot().isAtBottom).toBe(true);

    // Programmatic scroll echo must not disturb following.
    h.pane.dispatchEvent(new Event("scroll"));
    expect(h.controller.mode).toBe("following");

    // Small 1–2px subpixel nudges stay following; >2px upward movement drops to reading.
    h.scroll(h.max() - 1);
    h.scroll(h.max() - 2);
    h.setTail(60);
    expect(h.controller.mode).toBe("following");
    vi.advanceTimersByTime(220);
    expect(h.max() - h.pane.scrollTop).toBe(0);

    h.scroll(h.max() - 2);
    h.scroll(h.max() - 3);
    expect(h.controller.mode).toBe("reading");
    expect(h.controller.getSnapshot().isFollowing).toBe(false);

    // Scrolling back down to bottom re-enters following.
    h.scroll(h.max() - 2);
    expect(h.controller.mode).toBe("following");

    // Jumping mode transitions back to following after settling.
    h.scroll(300);
    expect(h.controller.mode).toBe("reading");
    h.controller.jumpToLatest();
    expect(h.controller.mode).toBe("jumping");

    h.detach();
  });

  it("never lets tail or row-height shrinks near the bottom hijack reading into following", () => {
    const h = createControllerFixture();
    h.setTail(100);
    h.scroll(h.max() - 98);
    expect(h.controller.mode).toBe("reading");

    // Tail shrinks and clamps scrollTop to the new maxScroll.
    h.setTail(0);
    expect(h.pane.scrollTop).toBe(h.max());
    const clamped = h.pane.scrollTop;

    // Even if tail regrows before the browser delivers the scroll event, mode stays reading.
    h.setTail(1000);
    h.pane.dispatchEvent(new Event("scroll"));
    expect(h.controller.mode).toBe("reading");
    expect(h.pane.scrollTop).toBe(clamped);
    h.detach();
  });

  it("holds an opening unread divider until rows to the end are measured, and protects it on late tail growth", () => {
    const h = createControllerFixture();
    const line = h.node(175).firstElementChild as HTMLElement;
    line.setAttribute("data-new-messages-boundary", "");

    // While trailing rows 176..179 are unmounted, stay reading.
    h.mountOnly(175);
    h.controller.placeUnread(line);
    vi.advanceTimersToNextFrame();
    expect(h.controller.mode).toBe("reading");

    // Once all rows to the end are mounted and fit, enter following.
    h.mountOnly(175, 176, 177, 178, 179);
    vi.advanceTimersToNextFrame();
    expect(h.controller.mode).toBe("following");

    // Late fixed-tail growth that would push the visible unread divider above cover flips back to reading.
    const beforeTop = line.getBoundingClientRect().top;
    h.setTail(360);
    expect(h.controller.mode).toBe("reading");
    expect(line.getBoundingClientRect().top).toBe(beforeTop);
    h.detach();
  });
});

describe("Layer 2 — macOS WebKit scrollShift Deferral & Flush", () => {
  it("absorbs upstream prepends and row-height deltas into scrollShift mid-fling without writing scrollTop, then flushes when quiet", () => {
    const h = createControllerFixture();
    h.scroll(2100);
    h.resetScrollTopWrites();

    const targetRow = h.node(50).firstElementChild as HTMLElement;
    const visualTopBefore = targetRow.getBoundingClientRect().top;

    h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    h.prepend(120);
    h.resize(5, 90); // +50px upstream height growth

    // ZERO programmatic scrollTop writes during active user input!
    expect(h.getScrollTopWrites()).toBe(0);
    expect(h.controller.scrollShift).toBe(170);
    expect(h.pane.scrollTop).toBe(2100);
    expect(targetRow.getBoundingClientRect().top).toBe(visualTopBefore);

    // Still held before quiet window finishes.
    h.pane.dispatchEvent(new Event("scrollend"));
    vi.advanceTimersByTime(100);
    expect(h.controller.scrollShift).toBe(170);

    // Flushes cleanly back to real scrollTop once scrolling goes quiet.
    vi.advanceTimersByTime(120);
    expect(h.controller.scrollShift).toBe(0);
    expect(h.pane.scrollTop).toBe(2270);
    expect(targetRow.getBoundingClientRect().top).toBe(visualTopBefore);
    h.detach();
  });

  it("flushes active scrollShift cleanly when scrolling reaches the bottom edge", () => {
    const h = createControllerFixture();
    h.scroll(2100);
    h.prepend(160);
    expect(h.controller.scrollShift).toBe(160);
    expect(h.controller.mode).toBe("reading");

    // Scrolling downward to the bottom enters following and flushes shift cleanly.
    h.scroll(h.max());
    expect(h.controller.mode).toBe("following");
    expect(h.controller.scrollShift).toBe(0);
    expect(h.pane.scrollTop).toBe(h.max());
    h.detach();
  });

  it.each([35, -25])(
    "flushes signed scrollShift %i before reaching the top/header edge",
    (delta) => {
      const h = createControllerFixture();
      h.scroll(2000);
      h.resize(0, 40 + delta);
      expect(h.controller.scrollShift).toBe(delta);

      h.scroll(100 + Math.max(0, -delta) + 95);
      expect(h.controller.scrollShift).toBe(0);
      expect(h.pane.scrollTop).toBe(100 + Math.max(0, -delta) + 95 + delta);
      h.detach();
    },
  );

  it("holds scrollShift while a pointer is pressed and waits for consecutive stationary frames", () => {
    const h = createControllerFixture();
    h.scroll(1000);
    h.pane.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 4 }));
    h.prepend(40);
    vi.advanceTimersByTime(800);
    expect(h.controller.scrollShift).toBe(40);

    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 4 }));
    vi.advanceTimersToNextFrame();
    // Scroll position still moving by 1px resets quiet check.
    h.pane.scrollTop -= 1;
    vi.advanceTimersToNextFrame();
    expect(h.controller.scrollShift).toBe(40);

    vi.advanceTimersByTime(220);
    expect(h.controller.scrollShift).toBe(0);
    h.detach();
  });

  it("solves negative measurement deltas in natural coordinates under a positive deferred shift", () => {
    const base = {
      mode: "reading" as const,
      physicalReadback: 400,
      legalMax: 6500,
      extentChange: -600,
      scrollShift: 2500,
      origin: 200,
      total: 10000,
      activeInput: true,
      deferCorrection: true,
      upward: 10,
      desiredLandmark: -200,
    };
    expect(solveScrollTransition(base)).toEqual({
      mode: "reading",
      shift: 1900,
      target: 400,
    });
    expect(
      solveScrollTransition({
        ...base,
        scrollShift: 100,
        desiredLandmark: -150,
      }),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: -50,
    });
  });

  it("settles sustained wheel noise at a stationary edge after the watchdog", () => {
    const h = createControllerFixture();
    const wheel = () =>
      h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
    wheel();
    for (let t = 0; t < 480; t += 80) {
      vi.advanceTimersByTime(80);
      wheel();
    }
    expect(h.controller.activeInput).toBe(true);
    vi.advanceTimersByTime(80);
    expect(h.controller.activeInput).toBe(false);
    h.detach();
  });
});

describe("Layer 2 — Staging Rules (Hidden Positioning & Distant Jump Runway)", () => {
  it("suppresses the throwaway scrollTop=0 window during hidden data-positioning and mounts only landing targets", () => {
    const h = createControllerFixture({ positioningTargets: ["155"] });
    expect(h.controller.getSnapshot().mountedItems.map((r) => r.id)).toEqual([
      "155",
    ]);

    // Once landed at latest, mounts only the real bottom destination window.
    h.pane.removeAttribute("data-positioning");
    h.controller.followLatest();
    const mountedIds = h.controller
      .getSnapshot()
      .mountedItems.map((r) => Number(r.id));
    expect(mountedIds).toContain(179);
    expect(mountedIds).not.toContain(0);
    h.detach();
  });

  it("pre-mounts and measures the bottom ~1.5-viewport runway on distant Jump to latest, teleports, smooth-scrolls, and cancels on input", () => {
    const h = createControllerFixture();
    h.scroll(250);

    // Destination measures taller once runway mounts.
    const stop = h.controller.subscribe(() => {
      if (h.controller.mode === "jumping") {
        stop();
        h.resize(174, 200);
      }
    });

    h.controller.jumpToLatest();
    expect(h.scrolls).toHaveLength(0);
    expect(h.controller.getSnapshot().mountedItems.map((r) => r.id)).toEqual(
      expect.arrayContaining(["179", "155"]),
    );

    vi.advanceTimersToNextFrame();
    expect(h.scrolls.map((s) => [s.behavior, s.top])).toEqual([
      ["instant", h.max() - 750],
      ["smooth", h.max()],
    ]);

    // During smooth stretch, skipped upstream rows stay unmounted.
    h.pane.dispatchEvent(new Event("scroll"));
    const duringSmooth = h.controller
      .getSnapshot()
      .mountedItems.map((r) => r.index);
    expect(Math.min(...duringSmooth)).toBeGreaterThanOrEqual(140);

    // Upward user input cancels the smooth jump immediately.
    h.scroll(h.max() - 340);
    h.pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
    vi.advanceTimersByTime(500);
    expect(h.pane.scrollTop).toBe(h.max() - 340);
    expect(h.controller.mode).toBe("reading");

    // Reduced motion jumps instantly and enters following.
    h.setReducedMotion();
    h.controller.jumpToLatest();
    expect(h.scrolls.at(-1)?.behavior).toBe("instant");
    expect(h.pane.scrollTop).toBe(h.max());
    expect(h.controller.mode).toBe("following");
    h.detach();
  });
});

describe("Layer 2 — 3 Narrow Browser-Held DOM Exceptions (Zero Generic keepMounted)", () => {
  it("keeps at most 1 natively focused row mounted across wheel scrolls", () => {
    const h = createControllerFixture();
    h.scroll(5700);

    const btnA = document.createElement("button");
    const btnB = document.createElement("button");
    h.node(5).append(btnA);
    h.node(12).append(btnB);

    const offscreenMounted = () =>
      h.controller
        .getSnapshot()
        .mountedItems.map((r) => Number(r.id))
        .filter((i) => i < 100);

    // Zero offscreen pins by default.
    expect(offscreenMounted()).toEqual([]);

    // Focus row 5 -> only row 5 retained offscreen.
    btnA.focus();
    expect(offscreenMounted()).toEqual([5]);

    // Move focus to row 12 -> row 5 immediately released, only row 12 retained.
    btnB.focus();
    expect(offscreenMounted()).toEqual([12]);

    // Blur -> zero offscreen rows retained.
    btnB.blur();
    h.pane.dispatchEvent(new FocusEvent("focusout"));
    vi.runAllTimers();
    return Promise.resolve().then(() => {
      expect(offscreenMounted()).toEqual([]);
      h.detach();
    });
  });

  it("enforces strictly 1 active inline media playback slot via injected source and releases immediately on stop", () => {
    let activeId: string | undefined;
    const listeners = new Set<() => void>();
    const mediaSource: ActiveMediaSource = {
      getActiveMessageId: () => activeId,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const setActive = (id: string | undefined) => {
      activeId = id;
      for (const listener of listeners) listener();
    };

    const h = createControllerFixture({ activeMedia: mediaSource });
    h.ownerOf.set("nested-audio", "14");
    h.scroll(5700);

    const offscreenMounted = () =>
      h.controller
        .getSnapshot()
        .mountedItems.map((r) => Number(r.id))
        .filter((i) => i < 100);

    expect(offscreenMounted()).toEqual([]);

    // Playing media inside nested reply retains its owning top-level row 14.
    setActive("nested-audio");
    expect(offscreenMounted()).toEqual([14]);

    // Switching to another active media message replaces the single slot.
    setActive("22");
    expect(offscreenMounted()).toEqual([22]);

    // Pausing/stopping clears immediately.
    setActive(undefined);
    expect(offscreenMounted()).toEqual([]);
    h.detach();
  });

  it("enforces strictly 1 active DOM media playback slot and releases on pause, ended, error, or emptied", () => {
    const h = createControllerFixture();
    h.scroll(5700);

    const offscreenMounted = () =>
      h.controller
        .getSnapshot()
        .mountedItems.map((r) => Number(r.id))
        .filter((i) => i < 100);

    const audio = document.createElement("audio");
    const video = document.createElement("video");
    Object.defineProperty(audio, "paused", {
      value: false,
      configurable: true,
    });
    Object.defineProperty(video, "paused", {
      value: false,
      configurable: true,
    });
    h.node(11).append(audio);
    h.node(24).append(video);

    audio.dispatchEvent(new Event("play"));
    expect(offscreenMounted()).toEqual([11]);

    // A second DOM player replaces the single slot (never pins two media rows).
    video.dispatchEvent(new Event("play"));
    expect(offscreenMounted()).toEqual([24]);

    // Error releases immediately.
    video.dispatchEvent(new Event("error"));
    expect(offscreenMounted()).toEqual([]);

    // Play again then pause releases immediately.
    audio.dispatchEvent(new Event("play"));
    expect(offscreenMounted()).toEqual([11]);
    audio.dispatchEvent(new Event("pause"));
    expect(offscreenMounted()).toEqual([]);

    // Play again then ended releases immediately.
    video.dispatchEvent(new Event("play"));
    expect(offscreenMounted()).toEqual([24]);
    video.dispatchEvent(new Event("ended"));
    expect(offscreenMounted()).toEqual([]);
    h.detach();
  });

  it("keeps the full contiguous live text selection interval mounted until collapsed and ignores header/tail boundary touches", () => {
    const h = createControllerFixture();
    h.scroll(5700);

    const offscreenMounted = () =>
      h.controller
        .getSnapshot()
        .mountedItems.map((r) => Number(r.id))
        .filter((i) => i < 100);

    const range = document.createRange();
    range.setStartBefore(h.node(50));
    range.setEndAfter(h.node(58).firstChild ?? h.node(58));
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));

    // Contiguous interval [50..58] — no silent truncation of middle rows.
    expect(offscreenMounted()).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58]);

    // Collapsing releases the entire interval immediately.
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    expect(offscreenMounted()).toEqual([]);

    // Header selection ending at (list, 0) must not pin the list.
    h.header.textContent = "Header";
    const headerRange = document.createRange();
    headerRange.setStart(h.header, 0);
    headerRange.setEnd(h.list, 0);
    document.getSelection()?.addRange(headerRange);
    document.dispatchEvent(new Event("selectionchange"));
    expect(offscreenMounted()).toEqual([]);
    h.detach();
  });
});

describe("Layer 2 — Imperative Operations & Single-Item Cache Invalidation", () => {
  it("supports ensureMounted, mountAndScrollTo, and per-item disclosure invalidation", async () => {
    const cache = new ThreadHeightCache().forThread({}, "thread-imp");
    const layout = new VirtualListLayout(() => cache);
    const h = createControllerFixture({
      layout,
      autoMountOnPublish: true,
    });
    h.scroll(200);

    // Resize two items and save to cache.
    h.resize(5, 110);
    h.resize(6, 130);
    layout.saveSettledWidth();

    // Invalidating mounted item 5 clears its cache without clobbering its DOM height,
    // while keeping item 6 cached.
    h.controller.notifyUserDisclosureOrBranchResize("5");
    expect(cache.read(500)?.has("5")).toBe(false);
    expect(cache.read(500)?.get("6")?.height).toBe(130);
    expect(layout.heightOf("5")).toBe(110);
    expect(layout.isMeasured("5")).toBe(false);
    // Subsequent ResizeObserver updates the mounted item cleanly.
    h.resize(5, 190);
    expect(layout.heightOf("5")).toBe(190);
    expect(layout.isMeasured("5")).toBe(true);

    // Invalidating an unmounted item resets it to its estimate immediately.
    layout.measure("150", 210);
    expect(layout.heightOf("150")).toBe(210);
    h.controller.notifyUserDisclosureOrBranchResize("150");
    expect(layout.heightOf("150")).toBe(40);

    // Offscreen row 150 can be mounted via ensureMounted & aligned via mountAndScrollTo.
    const mountedEl = await h.controller.ensureMounted("150");
    expect(mountedEl?.dataset.messageId).toBe("150");

    const aligned = h.controller.mountAndScrollTo("150", "center");
    expect(aligned?.dataset.messageId).toBe("150");
    expect(h.controller.mode).toBe("reading");
    const rect = aligned?.getBoundingClientRect();
    if (!rect) throw new Error("Expected mounted target rect");
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.bottom).toBeLessThanOrEqual(500);

    h.detach();
  });

  it("freezes last mounted window and cached heights while viewport width or height is zero", () => {
    const cache = new ThreadHeightCache().forThread({}, "thread-zero");
    const h = createControllerFixture({
      layout: new VirtualListLayout(() => cache),
    });
    h.scroll(1200);
    const before = h.controller.getSnapshot();

    for (const [w, vh] of [
      [0, 500],
      [500, 0],
    ] as const) {
      h.setViewport(w, vh);
      h.resize(5, 0);
      expect(h.controller.getSnapshot()).toBe(before);
    }
    expect(cache.read(500)?.get("5")?.height).toBe(40);

    h.resize(5, 145);
    h.setViewport(500, 500);
    vi.advanceTimersByTime(240);
    expect(h.controller.getSnapshot().totalHeight).toBe(
      before.totalHeight + 105,
    );
    h.detach();
  });

  it("applies ResizeObserver geometry synchronously before paint while deferring store notifications to the next animation frame", () => {
    const h = createControllerFixture();
    h.scroll(2000);
    vi.advanceTimersByTime(250);
    const listener = vi.fn();
    const unsubscribe = h.controller.subscribe(listener);

    try {
      const beforeTotal = h.controller.getSnapshot().totalHeight;
      h.resize(5, 140);

      // DOM extent, scroll anchor, and snapshot geometry update immediately for
      // same-frame paint, while React subscriber notifications wait until after
      // the ResizeObserver turn.
      expect(h.controller.getSnapshot().totalHeight).toBe(beforeTotal + 100);
      expect(h.pane.scrollTop).toBe(2100);
      expect(listener).not.toHaveBeenCalled();

      vi.advanceTimersToNextFrame();
      expect(listener).toHaveBeenCalledTimes(1);

      // A synchronous non-RO publish (e.g. scroll) flushes any pending RO notification immediately.
      listener.mockClear();
      h.resize(6, 120);
      expect(listener).not.toHaveBeenCalled();
      h.scroll(1800);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      h.detach();
    }
  });

  it("keeps reply anchoring when an anchored reply is deleted at scrollTop 0 before older replies prepend, while preserving explicit root anchors", () => {
    const h = createControllerFixture({
      count: 10,
      autoMountOnPublish: true,
    });
    const root = document.createElement("article");
    root.dataset.messageId = "root";
    root.getBoundingClientRect = () =>
      new DOMRect(0, -h.pane.scrollTop, 500, 100);
    h.header.append(root);

    // 10 replies (400px) + 100px root fit in the 500px viewport at scrollTop 0.
    const target = h.node(9).querySelector<HTMLElement>("[data-message-id]");
    if (!target) throw new Error("Missing target reply");
    h.controller.reveal(target);
    expect(h.pane.scrollTop).toBe(0);
    expect(h.controller.mode).toBe("reading");

    // Delete the revealed reply while scrollTop is still 0 (before older fill lands).
    h.remove("9");
    expect(h.pane.scrollTop).toBe(0);

    // Prepending 50 older replies (2000px) must shift scrollTop down to keep
    // surviving replies 0..8 in view rather than staying pinned to root at 0.
    h.prependMany(50, 40);
    expect(h.pane.scrollTop).toBe(1960);
    expect(h.controller.getSnapshot().showJumpToLatest).toBe(false);
    expect(
      h.controller.getSnapshot().mountedItems.some((item) => item.id === "8"),
    ).toBe(true);

    // Explicitly revealing the root keeps root pinned at scrollTop 0 across prepends.
    h.controller.reveal(root);
    expect(h.pane.scrollTop).toBe(0);
    h.prependMany(10, 40);
    expect(h.pane.scrollTop).toBe(0);

    h.detach();
  });

  it("holdFirstReply anchors the first reply below pane top even when a tall root fills the viewport", () => {
    const h = createControllerFixture({
      count: 20,
      headerHeight: 700,
      autoMountOnPublish: true,
    });
    const root = document.createElement("article");
    root.dataset.messageId = "root";
    root.getBoundingClientRect = () =>
      new DOMRect(0, -h.pane.scrollTop, 500, 700);
    h.header.append(root);

    // Scroll into the tall root so it fills the entire 500px viewport and the
    // first reply starts right at the bottom edge (500px, outside viewport).
    h.scroll(200);
    expect(h.controller.mode).toBe("reading");

    h.controller.holdFirstReply();
    h.prependMany(50, 40);

    expect(h.pane.scrollTop).toBe(2200);
    h.detach();
  });
});
