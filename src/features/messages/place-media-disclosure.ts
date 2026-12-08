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
  const actionBar = actionBarBounds(toolbar);
  if (actionBar) controls.push(position(actionBar));
  const clears = (candidate: Position) =>
    !media.some((item) => coversCenter(candidate, item)) &&
    !controls.some((control) => overlaps(candidate, control));

  let placed = normal;
  if (!clears(normal)) {
    const card = group.closest("[data-forwarded-attachments]")?.parentElement;
    const bounds = position((card ?? row ?? group).getBoundingClientRect());
    if (!bounds.width) return;
    const fits = (candidate: Position) =>
      candidate.start >= bounds.start &&
      candidate.start + candidate.width <= bounds.start + bounds.width;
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
        clears(candidate),
    );
    if (besidePreview) placed = besidePreview;
    else {
      // This band stays outside the preview without changing the message's
      // layout. Fit the label in the row, and leave any toolbar in that band
      // its own space.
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
      const obstructions = [...media, ...controls];
      const tops = [
        above.top,
        ...obstructions
          .filter((item) => item.top < above.top + height)
          .map((item) => item.top - height - inset),
      ].sort((a, b) => b - a);
      placed = above;
      for (const top of tops) {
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
          .find((candidate) => fits(candidate) && clears(candidate));
        if (free) {
          placed = free;
          break;
        }
      }
    }
  }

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
