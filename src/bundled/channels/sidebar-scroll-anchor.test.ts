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
  const move = (clientX: number, clientY: number) =>
    viewport.dispatchEvent(
      Object.assign(new MouseEvent("pointermove", { clientX, clientY }), {
        pointerType: "mouse",
      }),
    );
  const press = (clientX: number, clientY: number) =>
    viewport.dispatchEvent(
      Object.assign(new MouseEvent("pointerdown", { clientX, clientY }), {
        pointerType: "mouse",
      }),
    );
  return { viewport, state, rows, adjustments, anchor, point, move, press };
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

it("lets the top of the list stay in view once the pointer is beside the rows or drags", () => {
  const beside = pointerList({ at: 2 });
  beside.point(120, 220);
  // No frame runs between this move and the change.
  beside.move(300, 220);
  beside.state.added = 40;
  beside.anchor.refresh();
  expect(beside.adjustments).toEqual([]);
  beside.anchor.dispose();

  const dragged = pointerList({ at: 2 });
  dragged.point(120, 220);
  dragged.press(120, 220);
  dragged.move(120, 227);
  dragged.state.added = 40;
  dragged.anchor.refresh();
  expect(dragged.adjustments).toEqual([]);
  dragged.anchor.dispose();
});

it("holds the hovered row through a click that moves less than a drag", () => {
  const { state, adjustments, anchor, point, press, move } = pointerList({
    at: 2,
  });
  point(120, 220);
  press(120, 220);
  // Team still treats a move of this length as a click.
  move(120, 226);
  state.added = 40;
  anchor.refresh();
  expect(adjustments).toEqual([40]);
  window.dispatchEvent(new MouseEvent("pointerup"));
  state.added = 80;
  anchor.refresh();
  expect(adjustments).toEqual([40, 80]);
  anchor.dispose();
});

it("keeps a keyboard-focused row in view while the pointer is parked below it", () => {
  const { state, rows, adjustments, anchor, point } = pointerList({ at: 2 });
  point(120, 220);
  rows[1]?.focus();
  // No frame runs between the key and the change.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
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

it("gives the list back to the mouse after a click at the same place", () => {
  const { viewport, state, rows, adjustments, anchor, point } = pointerList({
    at: 2,
  });
  point(120, 220);
  rows[1]?.focus();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  viewport.dispatchEvent(new MouseEvent("pointerdown"));
  window.dispatchEvent(new MouseEvent("pointerup"));
  anchor.capture();
  state.added = 40;
  anchor.refresh();
  expect(adjustments).toEqual([40]);
  anchor.dispose();
});

it("does not follow a hovered last row that is promoted above its neighbor", () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  let scrollTop = 400;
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
  // 20 rows. A promotion moves the last row to the front of the list.
  let promoted = false;
  const rows: HTMLElement[] = [];
  for (let i = 0; i < 20; i++) {
    const row = document.createElement("button");
    row.dataset.variant = "row";
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => {
        const slot = !promoted ? i : i === 19 ? 0 : i + 1;
        return rect(slot * 40 - scrollTop, 40);
      },
    });
    viewport.append(row);
    rows.push(row);
  }
  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    scrollTop = next;
  });
  viewport.dispatchEvent(
    Object.assign(
      new MouseEvent("pointermove", { clientX: 120, clientY: 380 }),
      { pointerType: "mouse" },
    ),
  );
  anchor.capture();
  promoted = true;
  viewport.prepend(rows[19] as HTMLElement);
  anchor.refresh();
  expect(adjustments.every((top) => top >= 400)).toBe(true);
  anchor.dispose();
});

it("finds a heading title that shares its line with a control", () => {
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
  // Each line holds a 24 px control and then a title. Height is added before line 2.
  let added = 0;
  for (let i = 0; i < 20; i++) {
    const top = () => i * 40 - scrollTop + (i >= 2 ? added : 0);
    const control = document.createElement("button");
    control.dataset.soloDisclosure = "";
    Object.defineProperty(control, "getBoundingClientRect", {
      value: () => rect(top(), 40, 0, 24),
    });
    const title = document.createElement("button");
    title.dataset.variant = "row";
    Object.defineProperty(title, "getBoundingClientRect", {
      value: () => rect(top(), 40, 24, 216),
    });
    viewport.append(control, title);
  }
  for (const y of [100, 140, 180, 220, 260]) {
    scrollTop = 0;
    added = 0;
    const adjustments: number[] = [];
    const anchor = sidebarScrollAnchor(viewport, (next) => {
      adjustments.push(next);
      scrollTop = next;
    });
    viewport.dispatchEvent(
      Object.assign(
        new MouseEvent("pointermove", { clientX: 120, clientY: y }),
        { pointerType: "mouse" },
      ),
    );
    anchor.capture();
    added = 40;
    anchor.refresh();
    expect(adjustments, `y ${y}`).toEqual([40]);
    anchor.dispose();
  }
});

it("follows a hovered last row that changes places with the row above it", () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  // Team rows: a 28 px button with a 2 px margin below it.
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
  let swapped = false;
  const rows: HTMLElement[] = [];
  for (let i = 0; i < 20; i++) {
    const row = document.createElement("button");
    row.dataset.variant = "row";
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => {
        const slot = !swapped || i < 18 ? i : i === 18 ? 19 : 18;
        return rect(slot * 30 - scrollTop, 28);
      },
    });
    viewport.append(row);
    rows.push(row);
  }
  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    scrollTop = next;
  });
  viewport.dispatchEvent(
    Object.assign(
      new MouseEvent("pointermove", { clientX: 120, clientY: 380 }),
      { pointerType: "mouse" },
    ),
  );
  anchor.capture();
  swapped = true;
  viewport.insertBefore(rows[19] as HTMLElement, rows[18] as HTMLElement);
  anchor.refresh();
  expect(adjustments).toEqual([170]);
  anchor.dispose();
});

it("keeps the painted hovered row under the pointer while it slides to its new slot", () => {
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
  // Team rows: 28 px at a 30 px pitch. After the swap, each of the two rows
  // is painted `slide` px from its new slot, back at its old place.
  let swapped = false;
  let slide = 0;
  const rows: HTMLElement[] = [];
  for (let i = 0; i < 20; i++) {
    const row = document.createElement("button");
    row.dataset.variant = "row";
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => {
        const slot = !swapped || i < 18 ? i : i === 18 ? 19 : 18;
        const painted = i === 19 ? slide : i === 18 ? -slide : 0;
        return rect(slot * 30 - scrollTop + painted, 28);
      },
    });
    viewport.append(row);
    rows.push(row);
  }
  const hovered = rows[19] as HTMLElement;
  const other = rows[18] as HTMLElement;
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      m42: number;
      constructor(transform: string) {
        this.m42 = Number(
          /translateY\((-?[\d.]+)px\)/.exec(transform)?.[1] ?? 0,
        );
      }
    },
  );
  const computed = vi.spyOn(window, "getComputedStyle").mockImplementation(
    (el) =>
      ({
        transform: (el as HTMLElement).style.transform,
      }) as CSSStyleDeclaration,
  );
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) =>
    frames.push(frame),
  );
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const frame = () => {
    for (const run of frames.splice(0)) run(0);
  };
  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    scrollTop = next;
  });
  viewport.dispatchEvent(
    Object.assign(
      new MouseEvent("pointermove", { clientX: 120, clientY: 380 }),
      { pointerType: "mouse" },
    ),
  );
  anchor.capture();
  frame();
  const paint = (px: number) => {
    slide = px;
    for (const [row, by] of [
      [hovered, px],
      [other, -px],
    ] as const) {
      if (px) row.dataset.moving = "";
      else delete row.dataset.moving;
      row.style.transform = px ? `translateY(${by}px)` : "";
    }
  };
  swapped = true;
  viewport.insertBefore(hovered, other);
  paint(30);
  anchor.refresh();
  expect(hovered.getBoundingClientRect().top).toBe(370);
  paint(15);
  frame();
  expect(hovered.getBoundingClientRect().top).toBe(370);
  paint(0);
  frame();
  expect(hovered.getBoundingClientRect().top).toBe(370);
  anchor.refresh(true);
  expect(adjustments).toEqual([185, 170]);
  anchor.dispose();
  computed.mockRestore();
  vi.unstubAllGlobals();
});

it("holds a subtask inside an expanded task, not the task around it", () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  let scrollTop = 100;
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
  // Ten tasks. Task 3 is expanded and holds four subtasks inside its own box.
  const tasks: HTMLElement[] = [];
  const subtasks: HTMLElement[] = [];
  const lines = () =>
    tasks.flatMap((task, i) =>
      i === 3 ? [task, ...subtasks.filter((sub) => sub.isConnected)] : [task],
    );
  const top = (el: HTMLElement) => lines().indexOf(el) * 40 - scrollTop;
  const root = (
    list: HTMLElement[],
    parent: HTMLElement,
    height: () => number,
  ) => {
    const el = document.createElement("div");
    el.dataset.soloDestinationRoot = "";
    Object.defineProperty(el, "getBoundingClientRect", {
      value: () => rect(top(el), height()),
    });
    parent.append(el);
    list.push(el);
    return el;
  };
  for (let i = 0; i < 10; i++)
    root(tasks, viewport, () =>
      i === 3 ? 40 + 40 * subtasks.filter((sub) => sub.isConnected).length : 40,
    );
  for (let i = 0; i < 4; i++) root(subtasks, tasks[3] as HTMLElement, () => 40);
  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    scrollTop = next;
  });
  const move = (clientX: number, clientY: number) =>
    viewport.dispatchEvent(
      Object.assign(new MouseEvent("pointermove", { clientX, clientY }), {
        pointerType: "mouse",
      }),
    );
  // Task 3 is at 20 px. Rest on its own line, then move to its third subtask.
  move(120, 30);
  anchor.capture();
  move(120, 150);
  subtasks[1]?.remove();
  anchor.refresh();
  expect(adjustments).toEqual([60]);
  anchor.dispose();
});
