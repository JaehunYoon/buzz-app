const rowSelector = '[data-variant="row"], summary, [data-solo-disclosure]';
const candidateSelector = `[data-solo-destination-root], ${rowSelector}`;

function layoutTop(row: Element, rect: DOMRect) {
  const slide = row.closest("[data-moving]");
  if (!slide) return rect.top;
  // Team rows animate a vertical translation over their new layout slots.
  return (
    rect.top - new DOMMatrixReadOnly(getComputedStyle(slide).transform).m42
  );
}

/** Rows in document order. A Solo destination root stands for the rows inside it. */
function rowCandidates(viewport: HTMLElement) {
  const candidates: Element[] = [];
  for (const el of viewport.querySelectorAll(candidateSelector)) {
    if (
      !el.hasAttribute("data-solo-destination-root") &&
      el.closest("[data-solo-destination-root]")
    )
      continue;
    candidates.push(el);
  }
  return candidates;
}

/**
 * Find the first laid-out candidate from `startLo` to `end` whose bottom exceeds
 * `threshold`. Hidden/collapsed rows (height 0) or `[inert]` rows are skipped.
 */
function findFirstVisible(
  candidates: readonly Element[],
  startLo: number,
  threshold: number,
  rectOf: (el: Element | undefined) => DOMRect | undefined,
  end = candidates.length - 1,
): number {
  let lo = startLo;
  let hi = end;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    let probe = mid;
    let rect = rectOf(candidates[probe]);
    while (!rect && probe < hi) {
      probe++;
      rect = rectOf(candidates[probe]);
    }
    if (!rect) {
      hi = mid - 1;
      continue;
    }
    if (rect.bottom <= threshold) {
      lo = probe + 1;
    } else {
      found = probe;
      hi = mid - 1;
    }
  }
  return found;
}

/** The index of the last candidate inside candidate `at`, or `at` if none is. */
function insideEnd(candidates: readonly Element[], at: number) {
  const outer = candidates[at];
  let lo = at + 1;
  let hi = candidates.length - 1;
  let end = at;
  // Candidates are in document order, so the ones inside follow as one run.
  while (outer && lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (outer.contains(candidates[mid] ?? null)) {
      end = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return end;
}

/**
 * Sample the row under a resting mouse pointer and the row on each side of it.
 * The user is about to click there, so that row must hold its place when rows
 * change anywhere above it, including at the top of the list.
 */
function capturePointerRows(
  viewport: HTMLElement,
  pointer: { x: number; y: number },
  top: number,
) {
  const candidates = rowCandidates(viewport);
  let hit: Element | null | undefined;
  if (viewport.querySelector("[data-moving]")) {
    // Painted rows can overlap during a slide, so ask which one is on top.
    hit = document
      .elementsFromPoint(pointer.x, pointer.y)
      .map(
        (el) =>
          el.closest("[data-solo-destination-root]") ?? el.closest(rowSelector),
      )
      .find((row) => row && viewport.contains(row) && !row.closest("[inert]"));
  } else {
    // Search by height alone, so a pointer beside the rows costs no more
    // than one over them.
    const rectOf = (el: Element | undefined) => {
      if (!el || el.closest("[inert]")) return undefined;
      const rect = el.getBoundingClientRect();
      return rect.height > 0 ? rect : undefined;
    };
    // A control can sit beside a row or over it, and one laid over a row can
    // end above the row's bottom edge. So the search can land next to the
    // pointer's row. Take the first of the few candidates around the result
    // that contains the pointer.
    const locate = (lo: number, hi: number) => {
      const found = findFirstVisible(candidates, lo, pointer.y, rectOf, hi);
      const start = found < 0 ? hi + 1 : found;
      let match: number | undefined;
      const around = (step: -1 | 1) => {
        let seen = 0;
        for (
          let i = step < 0 ? start - 1 : start;
          i >= lo && i <= hi && seen < 3;
          i += step
        ) {
          const rect = rectOf(candidates[i]);
          if (!rect) continue;
          seen++;
          if (
            rect.top <= pointer.y &&
            rect.bottom > pointer.y &&
            rect.left <= pointer.x &&
            rect.right > pointer.x &&
            (match === undefined || step < 0)
          )
            match = i;
        }
      };
      around(1);
      around(-1);
      return match;
    };
    // A task can hold its subtasks inside its own box. Go down to the
    // innermost row under the pointer.
    let at = locate(0, candidates.length - 1);
    while (at !== undefined) {
      hit = candidates[at];
      const inside = insideEnd(candidates, at);
      at = inside > at ? locate(at + 1, inside) : undefined;
    }
  }
  if (!hit) return undefined;
  const rect = hit.getBoundingClientRect();
  const from = candidates.indexOf(hit);
  // The hovered row's own part ends where the first row inside it starts.
  let bottom = rect.bottom;
  for (let i = from + 1, end = insideEnd(candidates, from); i <= end; i++) {
    const row = candidates[i];
    if (!row || row.closest("[inert]")) continue;
    const inner = row.getBoundingClientRect();
    if (!inner.height) continue;
    if (inner.top > rect.top) bottom = Math.min(bottom, inner.top);
    break;
  }
  const neighbor = (step: -1 | 1) => {
    for (let i = from + step; i >= 0 && i < candidates.length; i += step) {
      const row = candidates[i];
      if (!row || row.closest("[inert]")) continue;
      const next = row.getBoundingClientRect();
      // A control laid over the hovered row is part of that row.
      if (next.height && (next.top < rect.top || next.bottom > rect.bottom))
        return row;
    }
    return undefined;
  };
  return {
    // Until the pointer leaves this box, the same row is under it.
    band: { top: rect.top, bottom, left: rect.left, right: rect.right },
    anchors: [neighbor(-1), hit, neighbor(1)].flatMap((row) =>
      row
        ? [
            {
              row,
              offset: layoutTop(row, row.getBoundingClientRect()) - top,
              fallback: false,
              hovered: row === hit,
              ...(row === hit && !row.closest("[data-moving]")
                ? { painted: rect.top - top }
                : {}),
            },
          ]
        : [],
    ),
  };
}

/**
 * Sample visible rows in `viewport` without full-document `elementsFromPoint`
 * hit-testing when no animated slide overlaps rows. Uses binary search over
 * candidate elements to find the top strip (up to 3 rows) and one fallback
 * row near the bottom edge.
 */
function captureWithoutHitTest(
  viewport: HTMLElement,
  x: number,
  top: number,
  bottom: number,
  primaryBottom: number,
): { row: Element; offset: number; fallback: boolean }[] | undefined {
  const candidates = rowCandidates(viewport);
  if (!candidates.length) return [];
  const rectOf = (el: Element | undefined) => {
    if (!el || el.closest("[inert]")) return undefined;
    const rect = el.getBoundingClientRect();
    return rect.height > 0 && rect.left <= x && rect.right > x
      ? rect
      : undefined;
  };
  const anchors: { row: Element; offset: number; fallback: boolean }[] = [];
  const firstIdx = findFirstVisible(candidates, 0, top + 1, rectOf);
  let primaryEnd = primaryBottom;
  if (firstIdx >= 0) {
    for (let i = firstIdx; i < candidates.length && anchors.length < 3; i++) {
      const row = candidates[i];
      const rect = rectOf(row);
      if (!row || !rect) continue;
      if (rect.top >= primaryBottom) break;
      const offset = rect.top - top;
      if (offset >= 0 && offset + rect.height <= primaryBottom - top) {
        anchors.push({ row, offset, fallback: false });
        primaryEnd = rect.bottom + 1;
      }
    }
  }
  const fallbackTop = Math.max(
    anchors.length === 3 ? primaryEnd : primaryBottom,
    bottom - 80,
  );
  const fbIdx = findFirstVisible(
    candidates,
    firstIdx >= 0 ? firstIdx : 0,
    fallbackTop,
    rectOf,
  );
  if (fbIdx >= 0) {
    for (let i = fbIdx; i < candidates.length; i++) {
      const row = candidates[i];
      const rect = rectOf(row);
      if (!row || !rect) continue;
      if (rect.top >= bottom) break;
      const offset = rect.top - top;
      if (offset >= 0 && offset + rect.height <= bottom - top) {
        anchors.push({ row, offset, fallback: true });
        break;
      }
    }
  }
  return anchors.length ? anchors : undefined;
}

/**
 * Native anchoring can lose its anchor during a keyed reorder or follow the
 * focused row as it moves. Keep a small sample of the rows the user is reading:
 * the rows around a resting mouse pointer, else the rows at the top.
 */
export function sidebarScrollAnchor(
  viewport: HTMLElement,
  adjust: (top: number) => void,
) {
  let scrollTop = 0;
  let anchors: {
    row: Element;
    offset: number;
    fallback: boolean;
    hovered?: boolean;
    /**
     * Where the hovered row was painted when it was sampled at rest. A row
     * first sampled in the middle of a slide has none, and holds its slot.
     */
    painted?: number;
  }[] = [];
  let slideFrame = 0;
  // The sliding row that Team keeps above the rows that cross it.
  let raised: Element | undefined;
  let inputFrame = 0;
  // A drag or a scroll with the button down owns the pointer.
  let pointerDown = false;
  // Where a mouse press began. A click that stays there keeps its row's hold.
  let press: { x: number; y: number } | undefined;
  let pointer: { x: number; y: number } | undefined;
  let pointerBand:
    | { top: number; bottom: number; left: number; right: number }
    | undefined;
  let pointerFrame = 0;
  // Keyboard focus in the list outranks a parked pointer until the mouse moves.
  let keyboard = false;
  const events = new AbortController();
  const inputOptions = { passive: true, signal: events.signal };

  function onInput() {
    cancelAnimationFrame(inputFrame);
    inputFrame = requestAnimationFrame(() => {
      inputFrame = requestAnimationFrame(() => {
        inputFrame = 0;
      });
    });
  }
  for (const event of ["wheel", "touchmove"])
    viewport.addEventListener(event, onInput, inputOptions);
  // The browser can scroll a newly focused row before dispatching scroll.
  // Explicit sidebar reveals already capture their new position directly.
  viewport.addEventListener("focusin", onInput, inputOptions);
  for (const event of ["focusin", "focusout"])
    viewport.addEventListener(
      event,
      () => {
        // A change can arrive before the next frame, so sample now.
        if (keyboard && pointer) capture();
      },
      inputOptions,
    );
  // The conversation stepping shortcut can start outside the sidebar.
  window.addEventListener(
    "keydown",
    () => {
      onInput();
      if (keyboard) return;
      keyboard = true;
      // The key can change the list before the next frame, so sample now.
      if (pointerBand) capture();
    },
    { ...inputOptions, capture: true },
  );
  viewport.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "mouse") {
        // The row can still slide before the button comes up. The click
        // must land on the row that the press began on.
        press = { x: event.clientX, y: event.clientY };
        // The press moves focus to its row. The mouse has the list again,
        // so that focus must not end the hold.
        keyboard = false;
        return;
      }
      dragged();
    },
    inputOptions,
  );
  for (const event of ["pointerup", "pointercancel"])
    window.addEventListener(
      event,
      () => {
        if (!pointerDown && !press) return;
        pointerDown = false;
        press = undefined;
        keyboard = false;
        // A drag sampled without the pointer; it rests on a row again.
        if (pointer) samplePointer();
        else release();
      },
      inputOptions,
    );
  function dragged() {
    pointerDown = true;
    // A drag must not keep the samples of the row it started on.
    release();
    if (pointerBand) capture();
  }
  function inBand(at: typeof pointer) {
    return (
      at &&
      pointerBand &&
      at.y >= pointerBand.top &&
      at.y < pointerBand.bottom &&
      at.x >= pointerBand.left &&
      at.x < pointerBand.right
    );
  }
  // Sample again when the pointer moves to another row or leaves the list.
  function pointerMoved(next: typeof pointer) {
    pointer = next;
    if (
      press &&
      !pointerDown &&
      next &&
      // Team starts a drag past 6 px. A shorter move is still a click.
      Math.hypot(next.x - press.x, next.y - press.y) > 6
    ) {
      dragged();
      return;
    }
    const sameRow = next && pointerBand ? inBand(next) : !next && !pointerBand;
    const wasKeyboard = keyboard;
    keyboard = false;
    // The samples of a row the pointer left must not outlive this event.
    if (!sameRow && pointerBand) capture();
    else if (!sameRow || wasKeyboard) samplePointer();
  }
  function samplePointer() {
    if (pointerDown || pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      capture();
    });
  }
  viewport.addEventListener(
    "pointermove",
    (event) =>
      pointerMoved(
        event.pointerType === "mouse"
          ? { x: event.clientX, y: event.clientY }
          : undefined,
      ),
    inputOptions,
  );
  viewport.addEventListener(
    "pointerleave",
    () => pointerMoved(undefined),
    inputOptions,
  );
  function scrolled() {
    // A scroll with the button down is the user's, as a drag is.
    if (press && !pointerDown && viewport.scrollTop !== scrollTop) dragged();
    if (inputFrame || pointerDown) onInput();
    // The correction that follows a slide scrolls too. A hit test now could
    // find the row that crosses the held one, so keep the samples.
    if (slideFrame && viewport.scrollTop === scrollTop) return;
    capture();
  }

  function capture() {
    const withPointer =
      pointer &&
      !pointerDown &&
      !(keyboard && viewport.contains(document.activeElement));
    // A key or a focus change outside the list is no reason to sample again.
    // While its row slides, the same hold goes on, with its row on top.
    if (
      raised?.hasAttribute("data-moving") &&
      withPointer &&
      inBand(pointer) &&
      viewport.scrollTop === scrollTop
    )
      return;
    const tracked =
      viewport.scrollTop === scrollTop
        ? anchors.find(({ painted }) => painted !== undefined)
        : undefined;
    scrollTop = viewport.scrollTop;
    anchors = [];
    pointerBand = undefined;
    release();
    const { left, top, width } = viewport.getBoundingClientRect();
    // A drag owns the pointer, and its rows move on purpose. A row that holds
    // keyboard focus must not scroll away to keep the pointer's row in place.
    const hovered =
      pointer && withPointer
        ? capturePointerRows(viewport, pointer, top)
        : undefined;
    if (hovered) {
      anchors = hovered.anchors;
      const held = anchors.find((anchor) => anchor.hovered);
      if (
        held &&
        held.painted === undefined &&
        tracked?.painted !== undefined &&
        held.row === tracked.row
      )
        held.painted = tracked.painted;
      pointerBand = hovered.band;
      return;
    }
    if (scrollTop <= 0) return;

    const bottom = top + viewport.clientHeight;
    const primaryBottom = Math.min(top + 160, bottom);
    const x = left + width / 2;
    if (!viewport.querySelector("[data-moving]")) {
      const sampled = captureWithoutHitTest(
        viewport,
        x,
        top,
        bottom,
        primaryBottom,
      );
      if (sampled) {
        anchors = sampled;
        return;
      }
    }
    // Sample two bounded strips. The lower row can survive a batch promotion
    // that moves all three top samples.
    let fallback = false;
    for (let y = Math.max(0, top + 1); y < bottom; ) {
      if (!fallback && (anchors.length === 3 || y >= primaryBottom)) {
        fallback = true;
        y = Math.max(y, bottom - 80);
      }
      const row = document
        .elementsFromPoint(x, y)
        // A Solo link can cover just one part of its rendered row.
        .map(
          (hit) =>
            hit.closest("[data-solo-destination-root]") ??
            hit.closest(rowSelector),
        )
        .find(
          (hit) => hit && viewport.contains(hit) && !hit.closest("[inert]"),
        );
      if (!row) {
        y += 8;
        continue;
      }
      const rect = row.getBoundingClientRect();
      const offset = layoutTop(row, rect) - top;
      if (
        offset >= 0 &&
        offset + rect.height <= (fallback ? bottom : primaryBottom) - top
      ) {
        anchors.push({ row, offset, fallback });
        if (fallback) break;
      }
      y = Math.max(y + 1, rect.bottom + 1);
    }
  }

  function followSlide() {
    // The row that changes places with the held row can pass over it and
    // take the click. Team keeps a marked row on top for the slide.
    const moving =
      anchors.find(({ hovered }) => hovered)?.row.closest("[data-moving]") ??
      undefined;
    if (moving !== raised) {
      release();
      raised = moving;
      raised?.setAttribute("data-pointer-held", "");
    }
    slideFrame ||= requestAnimationFrame(() => {
      slideFrame = 0;
      refresh();
    });
  }

  function release() {
    raised?.removeAttribute("data-pointer-held");
    raised = undefined;
  }

  function refresh(slideSettled = false) {
    const current = viewport.scrollTop;
    // A browser can move the scrollport during the DOM commit. Treat that
    // move as drift only when layout changed and no input is in flight.
    const userInput = inputFrame || pointerDown;
    if (anchors.length && (current === scrollTop || !userInput)) {
      const top = viewport.getBoundingClientRect().top;
      const bottom = top + viewport.clientHeight;
      const positions = anchors.flatMap(
        ({ row, offset, fallback, hovered, painted }) => {
          // Motion can retain a removed row as an inert element during its exit.
          if (!viewport.contains(row) || row.closest("[inert]")) return [];
          const rect = row.getBoundingClientRect();
          const rowTop = layoutTop(row, rect);
          return rect.height
            ? [
                {
                  shift: rowTop - top - offset,
                  // A sliding row is painted away from its slot.
                  paintedShift:
                    painted === undefined
                      ? rowTop - top - offset
                      : rect.top - top - painted,
                  sliding: painted !== undefined && rect.top !== rowTop,
                  offset,
                  rowTop,
                  height: rect.height,
                  outside: rowTop + rect.height <= top || rowTop >= bottom,
                  fallback,
                  hovered,
                },
              ]
            : [];
        },
      );
      const primary = positions.filter(({ fallback }) => !fallback);
      // A single surviving sample far from view may have been promoted. Keep
      // the current scroll offset and sample the rows that remain nearby.
      if (primary.length === 1 && primary[0]?.outside) {
        release();
        capture();
        return;
      }
      if (
        current === scrollTop &&
        positions.length === anchors.length &&
        positions.every(
          ({ shift, paintedShift }) =>
            Math.abs(shift) < 0.5 && Math.abs(paintedShift) < 0.5,
        )
      ) {
        // Painted rows can overlap during a slide and hide other candidates.
        if (positions.some(({ hovered, sliding }) => hovered && sliding))
          followSlide();
        else {
          release();
          if (slideSettled) capture();
        }
        return;
      }
      // A change above the pointer can push its lower neighbor out of view.
      // That neighbor still shows which way the hovered row moved.
      const nearby = pointerBand
        ? primary
        : primary.filter(({ outside }) => !outside);
      const farther = positions.find(
        ({ fallback, outside }) => fallback && !outside,
      );
      const shifts = (
        nearby.length ? nearby : farther ? [farther] : primary
      ).map(({ shift }) => shift);
      // A single task can move past otherwise stationary neighbors. Use the
      // middle shift when three candidates remain so it cannot pull the viewport.
      // With two, prefer the row that moved less in the content.
      const browserShift = current - scrollTop;
      const held = positions.find(({ hovered }) => hovered);
      // The hovered row holds its place, also when it changes places with the
      // row next to it. A row that moved farther past a neighbor was promoted,
      // and following it would pull the whole list. A swap moves the hovered
      // row by the other row's height plus the space between the two rows.
      const follow =
        held &&
        positions.every((other) => {
          if (
            other === held ||
            other.offset < held.offset === other.rowTop < held.rowTop
          )
            return true;
          const upper = other.offset < held.offset ? other : held;
          const gap = Math.abs(other.offset - held.offset) - upper.height;
          return Math.abs(held.shift) <= other.height + gap + 0.5;
        });
      // Team paints a moved row at its old place and slides it to its new
      // slot. Follow the painted row, so the pointer stays on it all the way.
      const shift =
        held && follow
          ? held.paintedShift
          : shifts.length === 3
            ? shifts.sort((a, b) => a - b)[1]
            : shifts.sort(
                (a, b) =>
                  Math.abs(a + browserShift) - Math.abs(b + browserShift),
              )[0];
      if (shift && Math.abs(shift + browserShift) >= 0.5)
        adjust(current + shift);
      if (held && follow && held.sliding) {
        // Rows cross each other in a slide, so a new hit test could find the
        // other row. Keep the samples and follow the slide frame by frame.
        scrollTop = viewport.scrollTop;
        for (const anchor of anchors)
          anchor.offset =
            layoutTop(anchor.row, anchor.row.getBoundingClientRect()) - top;
        followSlide();
        return;
      }
    }
    release();
    capture();
  }

  function dispose() {
    cancelAnimationFrame(inputFrame);
    cancelAnimationFrame(pointerFrame);
    cancelAnimationFrame(slideFrame);
    release();
    events.abort();
  }

  return { capture, scrolled, refresh, dispose };
}
