// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { sidebarScrollAnchor } from "./sidebar-scroll-anchor";

function rect(top: number, height: number, left = 0, width = 240): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("keeps scroll position across row insertions above the viewport without elementsFromPoint", () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  let scrollTop = 200;
  Object.defineProperties(viewport, {
    scrollTop: {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
    },
    clientHeight: { get: () => 400 },
    getBoundingClientRect: { value: () => rect(0, 400) },
  });

  // 20 rows, each 40px tall. At scrollTop=200, row 5 sits at top=0.
  let shift = 0;
  const rows: HTMLElement[] = [];
  for (let i = 0; i < 20; i++) {
    const row = document.createElement("button");
    row.dataset.variant = "row";
    if (i === 5) row.setAttribute("inert", "");
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => rect(i * 40 - scrollTop + shift, 40),
    });
    viewport.append(row);
    rows.push(row);
  }

  const elementsFromPoint = vi.fn(() => []);
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: elementsFromPoint,
  });

  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    scrollTop = next;
  });

  anchor.capture();
  // Binary search path skips document.elementsFromPoint when no row is moving.
  expect(elementsFromPoint).not.toHaveBeenCalled();

  // Inserting 2 rows (80px) above the viewport pushes visible rows down by 80px.
  shift = 80;
  anchor.refresh();
  expect(adjustments).toEqual([280]);

  // Animated slide ([data-moving]) falls back to hit-testing.
  rows[6]?.setAttribute("data-moving", "");
  anchor.capture();
  expect(elementsFromPoint).toHaveBeenCalled();
  anchor.dispose();
});

it("holds the row under a resting pointer when a row is added above it at the top of the list", () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  let scrollTop = 0;
  Object.defineProperties(viewport, {
    scrollTop: {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
    },
    clientHeight: { get: () => 400 },
    getBoundingClientRect: { value: () => rect(0, 400) },
  });
  // Rows 0 and 1 stay; a row added between rows 1 and 2 pushes the rest down.
  let added = 0;
  const rows: HTMLElement[] = [];
  for (let i = 0; i < 20; i++) {
    const row = document.createElement("button");
    row.dataset.variant = "row";
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => rect(i * 40 - scrollTop + (i >= 2 ? added : 0), 40),
    });
    viewport.append(row);
    rows.push(row);
  }
  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    scrollTop = next;
  });

  // The pointer rests on row 5, below the rows the top samples would cover.
  viewport.dispatchEvent(
    Object.assign(
      new MouseEvent("pointermove", { clientX: 120, clientY: 220 }),
      {
        pointerType: "mouse",
      },
    ),
  );
  anchor.capture();
  added = 40;
  anchor.refresh();
  expect(adjustments).toEqual([40]);

  // Without a pointer over the list, the top of the list stays in view.
  scrollTop = 0;
  viewport.dispatchEvent(new MouseEvent("pointerleave"));
  anchor.capture();
  added = 80;
  anchor.refresh();
  expect(adjustments).toEqual([40]);
  anchor.dispose();
});

/** A 400 px list of 40 px rows. `added` is the height inserted before row `at`. */
function pointerList(options: { at: number; controls?: boolean }) {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  const state = { scrollTop: 0, added: 0 };
  Object.defineProperties(viewport, {
    scrollTop: {
      get: () => state.scrollTop,
      set: (v: number) => {
        state.scrollTop = v;
      },
    },
    clientHeight: { get: () => 400 },
    getBoundingClientRect: { value: () => rect(0, 400) },
  });
  const rows: HTMLElement[] = [];
  for (let i = 0; i < 20; i++) {
    const top = () =>
      i * 40 - state.scrollTop + (i >= options.at ? state.added : 0);
    const row = document.createElement("button");
    row.dataset.variant = "row";
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => rect(top(), 40),
    });
    viewport.append(row);
    rows.push(row);
    if (!options.controls) continue;
    // A control laid over the row that ends 2 px above the row's bottom edge.
    const control = document.createElement("button");
    control.dataset.soloDisclosure = "";
    Object.defineProperty(control, "getBoundingClientRect", {
      value: () => rect(top() + 2, 36, 8, 20),
    });
    viewport.append(control);
  }
  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    state.scrollTop = next;
  });
  const point = (clientX: number, clientY: number) => {
    viewport.dispatchEvent(
      Object.assign(new MouseEvent("pointermove", { clientX, clientY }), {
        pointerType: "mouse",
      }),
    );
    anchor.capture();
  };
  return { viewport, state, rows, adjustments, anchor, point };
}

it("holds the hovered row when a row added above it pushes its lower neighbor out of view", () => {
  const { state, adjustments, anchor, point } = pointerList({ at: 8 });
  // Row 8 is under the pointer. Row 9 is the last row in view.
  point(120, 340);
  state.added = 40;
  anchor.refresh();
  expect(adjustments).toEqual([40]);
  anchor.dispose();
});

it("finds the hovered row below a control that ends above the row's bottom edge", () => {
  for (let hovered = 2; hovered < 10; hovered++) {
    const { state, adjustments, anchor, point } = pointerList({
      at: hovered,
      controls: true,
    });
    point(120, hovered * 40 + 39);
    state.added = 40;
    anchor.refresh();
    expect(adjustments, `row ${hovered}`).toEqual([40]);
    anchor.dispose();
    document.body.innerHTML = "";
  }
});

it("lets the top of the list stay in view once the pointer is beside the rows or pressed", () => {
  const beside = pointerList({ at: 2 });
  beside.point(120, 220);
  beside.point(300, 220);
  beside.state.added = 40;
  beside.anchor.refresh();
  expect(beside.adjustments).toEqual([]);
  beside.anchor.dispose();

  const pressed = pointerList({ at: 2 });
  pressed.point(120, 220);
  pressed.viewport.dispatchEvent(new MouseEvent("pointerdown"));
  pressed.state.added = 40;
  pressed.anchor.refresh();
  expect(pressed.adjustments).toEqual([]);
  pressed.anchor.dispose();
});

it("keeps a keyboard-focused row in view while the pointer is parked below it", () => {
  const { state, rows, adjustments, anchor, point } = pointerList({ at: 2 });
  point(120, 220);
  rows[1]?.focus();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
  anchor.capture();
  state.added = 40;
  anchor.refresh();
  expect(adjustments).toEqual([]);

  // The mouse moves again, so its row holds.
  point(121, 260);
  state.added = 80;
  anchor.refresh();
  expect(adjustments).toEqual([40]);
  anchor.dispose();
});
