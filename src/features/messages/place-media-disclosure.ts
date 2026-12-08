type Position = { start: number; top: number; width: number; height: number };

function overlaps(a: Position, b: Position) {
  return (
    a.start < b.start + b.width &&
    a.start + a.width > b.start &&
    a.top < b.top + b.height &&
    a.top + a.height > b.top
  );
}

function coversCenter(button: Position, media: Position) {
  const x = media.start + media.width / 2;
  const y = media.top + media.height / 2;
  return (
    button.start <= x &&
    button.start + button.width >= x &&
    button.top <= y &&
    button.top + button.height >= y
  );
}

function actionBarBounds(toolbar: HTMLElement | null) {
  if (!toolbar) return;
  if (!toolbar.hasAttribute("popover")) return toolbar.getBoundingClientRect();
  if (!toolbar.matches(":popover-open")) return;

  // The floating bar is positioned by its bottom edge and translated up by
  // its height. Its entrance transform must not move a disclosure during a
  // pointer press.
  const left = Number.parseFloat(toolbar.style.left);
  const bottom = Number.parseFloat(toolbar.style.top);
  if (!Number.isFinite(left) || !Number.isFinite(bottom)) return;
  return new DOMRect(
    left,
    bottom - toolbar.offsetHeight,
    toolbar.offsetWidth,
    toolbar.offsetHeight,
  );
}

function surroundingTargets(
  surface: HTMLElement,
  overlay: HTMLElement,
  toolbar: HTMLElement | null,
  position: (rect: DOMRect) => Position,
  bounds: Position,
) {
  const clips = new Map<Element, Position>();
  const clipFor = (element: Element): Position => {
    if (element === surface || !element.parentElement) return bounds;
    const cached = clips.get(element);
    if (cached) return cached;
    const outer = clipFor(element.parentElement);
    const { overflowX, overflowY } = getComputedStyle(element);
    if (overflowX === "visible" && overflowY === "visible") {
      clips.set(element, outer);
      return outer;
    }
    const rect = position(element.getBoundingClientRect());
    const start =
      overflowX === "visible" ? outer.start : Math.max(outer.start, rect.start);
    const end =
      overflowX === "visible"
        ? outer.start + outer.width
        : Math.min(outer.start + outer.width, rect.start + rect.width);
    const top =
      overflowY === "visible" ? outer.top : Math.max(outer.top, rect.top);
    const bottom =
      overflowY === "visible"
        ? outer.top + outer.height
        : Math.min(outer.top + outer.height, rect.top + rect.height);
    const clipped = { start, top, width: end - start, height: bottom - top };
    clips.set(element, clipped);
    return clipped;
  };

  const targets = surface.querySelectorAll(
    "a[href], button, input, select, textarea, summary, [role='button'], [role='link'], [role='menuitem']",
  );
  return Array.from(targets).flatMap((element) => {
    if (
      overlay.contains(element) ||
      toolbar?.contains(element) ||
      element.closest("[data-media-preview]")
    )
      return [];
    const { visibility, pointerEvents } = getComputedStyle(element);
    if (visibility !== "visible" || pointerEvents === "none") return [];

    // Inline links can leave holes between their wrapped fragments. Clip each
    // fragment separately so folded caption text doesn't reserve invisible space.
    const clip = clipFor(element.parentElement ?? surface);
    return Array.from(element.getClientRects(), (rect) => {
      const target = position(rect);
      const start = Math.max(target.start, clip.start);
      const top = Math.max(target.top, clip.top);
      return {
        start,
        top,
        width:
          Math.min(target.start + target.width, clip.start + clip.width) -
          start,
        height:
          Math.min(target.top + target.height, clip.top + clip.height) - top,
      };
    }).filter(({ width, height }) => width > 0 && height > 0);
  });
}

export function placeMediaDisclosure(
  group: HTMLElement,
  list: HTMLElement,
  overlay: HTMLElement,
  row: HTMLElement | null,
  toolbar: HTMLElement | null,
) {
  const button = overlay.querySelector("button");
  const icon = button?.querySelector("svg");
  const label = button?.querySelector("span.truncate");
  const content = label?.parentElement;
  const previews = Array.from(list.children);
  const first = previews[0];
  if (!button || !icon || !label || !content || !first) return;

  const frame = group.getBoundingClientRect();
  const listStyle = getComputedStyle(list);
  const rtl = listStyle.direction === "rtl";
  const position = (rect: DOMRect): Position => ({
    start: rtl ? frame.right - rect.right : rect.left - frame.left,
    top: rect.top - frame.top,
    width: rect.width,
    height: rect.height,
  });
  const preview = position(first.getBoundingClientRect());
  if (!preview.width || !preview.height) return;
  const previewsInRow = new Set([
    ...previews,
    ...(row?.querySelectorAll("[data-media-preview]") ?? []),
  ]);
  const media = Array.from(previewsInRow, (item) =>
    position(item.getBoundingClientRect()),
  );
  const style = getComputedStyle(button);
  // The inline Button's padding supplies the same spacing as the media inset.
  const inset = Number.parseFloat(style.paddingInlineStart);
  const minimum = Number.parseFloat(style.minBlockSize);
  const height = button.getBoundingClientRect().height;
  const text = group.ownerDocument.createRange();
  text.selectNodeContents(label);
  const width = Math.ceil(
    text.getBoundingClientRect().width +
      icon.getBoundingClientRect().width +
      Number.parseFloat(getComputedStyle(content).columnGap) +
      inset +
      Number.parseFloat(style.paddingInlineEnd),
  );
  const normal = {
    start: preview.start + inset,
    top: preview.top + inset,
    width: Math.min(width, Math.max(minimum, preview.width - 2 * inset)),
    height,
  };

  const controls = Array.from(previewsInRow).flatMap((item) =>
    Array.from(
      item.querySelectorAll("[data-video-controls], button"),
      (control) => position(control.getBoundingClientRect()),
    ),
  );
  const anchor = row?.querySelector("[data-message-action-anchor]");
  const anchorRect =
    anchor && !anchor.contains(group) ? anchor.getBoundingClientRect() : null;
  const actionAnchor =
    anchorRect?.width && anchorRect.height ? position(anchorRect) : undefined;
  if (actionAnchor) controls.push(actionAnchor);
  const actionBar = actionBarBounds(toolbar);
  if (actionBar) controls.push(position(actionBar));
  const clears = (candidate: Position) =>
    !media.some((item) => coversCenter(candidate, item)) &&
    !controls.some((control) => overlaps(candidate, control));

  let placed = normal;
  const fitsOnPreview = (candidate: Position) =>
    candidate.start + candidate.width <= preview.start + preview.width &&
    candidate.top >= preview.top &&
    candidate.top + candidate.height <= preview.top + preview.height;
  if (!clears(normal) || !fitsOnPreview(normal)) {
    const card = group.closest("[data-forwarded-attachments]")?.parentElement;
    const surface = card ?? row ?? group;
    const bounds = position(surface.getBoundingClientRect());
    if (!bounds.width) return;
    const nearby = surroundingTargets(
      surface,
      overlay,
      toolbar,
      position,
      bounds,
    );
    const clearsNearby = (candidate: Position) =>
      clears(candidate) && !nearby.some((item) => overlaps(candidate, item));
    if (clearsNearby(normal)) {
      updatePosition(overlay, normal);
      return;
    }
    const fits = (candidate: Position) =>
      candidate.start >= bounds.start &&
      candidate.start + candidate.width <= bounds.start + bounds.width &&
      (!card ||
        (candidate.top >= bounds.top &&
          candidate.top + candidate.height <= bounds.top + bounds.height));
    const beside = {
      ...normal,
      top: preview.top,
      width,
    };
    const before = { ...beside, start: preview.start - inset - width };
    const after = { ...beside, start: preview.start + preview.width + inset };
    const endAligned = listStyle.alignItems === "flex-end";
    const candidates = endAligned ? [before, after] : [after, before];
    const besidePreview = candidates.find(
      (candidate) =>
        fits(candidate) &&
        !media.some((item) => overlaps(candidate, item)) &&
        clearsNearby(candidate),
    );
    if (besidePreview) placed = besidePreview;
    else {
      // This band stays outside the preview without changing the message's
      // layout. Fit the label in the row and leave room for any controls in
      // that band, including the caption and the forwarded-card toggle.
      const aboveWidth = Math.min(width, bounds.width);
      const start = Math.max(
        bounds.start,
        Math.min(normal.start, bounds.start + bounds.width - aboveWidth),
      );
      const above = {
        ...beside,
        start,
        top: preview.top - height - inset,
        width: aboveWidth,
      };
      // An above-preview label can cover the caption that reveals the toolbar.
      // When the button fits above the preview center, give up some inset to
      // leave that hover target clear while keeping the button's full hit area.
      // Keep one CSS pixel clear of the center for fractional pointer rounding.
      if (actionAnchor && overlaps(above, actionAnchor)) {
        const corner = {
          ...normal,
          top: preview.top + Math.min(inset, preview.height / 2 - height - 1),
        };
        if (fitsOnPreview(corner) && clearsNearby(corner)) {
          updatePosition(overlay, corner);
          return;
        }
      }
      const obstructions = [...media, ...controls, ...nearby];
      const tops = [
        above.top,
        ...obstructions
          .filter((item) => item.top < above.top + height)
          .map((item) => item.top - height - inset),
      ];
      if (card) tops.push(bounds.top);
      const availableTops = Array.from(new Set(tops))
        .filter((top) => !card || (top >= bounds.top && top <= above.top))
        .sort((a, b) => b - a);
      let freePosition: Position | undefined;
      for (const top of availableTops) {
        const starts = [
          start,
          ...obstructions
            .filter(
              (item) => item.top < top + height && item.top + item.height > top,
            )
            .flatMap((item) => [
              item.start - aboveWidth - inset,
              item.start + item.width + inset,
            ]),
        ].sort((a, b) => Math.abs(a - start) - Math.abs(b - start));
        const free = starts
          .map((start) => ({ ...above, start, top }))
          .find(
            (candidate) =>
              fits(candidate) &&
              clearsNearby(candidate) &&
              !media.some((item) => overlaps(candidate, item)),
          );
        if (free) {
          freePosition = free;
          break;
        }
      }
      if (!freePosition) return;
      placed = freePosition;
    }
  }

  updatePosition(overlay, placed);
}

function updatePosition(overlay: HTMLElement, placed: Position) {
  const geometry = {
    "--disclosure-start": placed.start,
    "--disclosure-top": placed.top,
    "--disclosure-width": placed.width,
  };
  for (const [key, pixels] of Object.entries(geometry)) {
    const value = `${pixels}px`;
    if (overlay.style.getPropertyValue(key) !== value) {
      overlay.style.setProperty(key, value);
    }
  }
}
