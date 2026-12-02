export type ThreadScrollMode =
  | "positioning"
  | "following"
  | "reading"
  | "jumping";

export type UnreadLineGeometry = Readonly<{
  top: number;
  cover: number;
  measuredToEnd: boolean;
  tailGrew: boolean;
  viewport: number;
}>;

export type ScrollTransitionInput = Readonly<{
  mode: ThreadScrollMode;
  physicalReadback: number;
  legalMax: number;
  extentChange: number;
  scrollShift: number;
  origin: number;
  total: number;
  activeInput: boolean;
  deferCorrection: boolean;
  upward: number;
  /** Absolute scroll offset that places the measured landmark at its desired top. */
  desiredLandmark: number;
  unread?: UnreadLineGeometry | undefined;
}>;

export type ScrollTransitionResult = Readonly<{
  target: number;
  shift: number;
  mode: ThreadScrollMode;
}>;

const SHIFT_EDGE_MARGIN_PX = 96;

/**
 * Returns true when an active `scrollShift` is approaching the top/header edge
 * or exceeds the list's total height, so it must flush cleanly to real `scrollTop`.
 */
export function nearShiftEdge(
  shift: number,
  top: number,
  origin: number,
  total: number,
  edgeMarginPx = SHIFT_EDGE_MARGIN_PX,
): boolean {
  return (
    shift !== 0 &&
    (top - origin <= Math.max(0, -shift) + edgeMarginPx || total <= shift)
  );
}

/**
 * Pure scroll transition solver operating in the currently translated list's
 * coordinate system.
 *
 * When user scroll/momentum input is active in `reading` mode and deferral is
 * enabled, upstream prepends and row-height deltas are absorbed into `shift`
 * (`scrollShift`) instead of writing `scrollTop`, preserving native momentum.
 * Once scrolling goes quiet, leaves `reading`, nears an edge, or would exceed
 * natural bounds, `shift` flushes back cleanly to real `scrollTop`.
 */
export function solveScrollTransition(
  g: ScrollTransitionInput,
): ScrollTransitionResult {
  const top = Math.max(0, Math.min(g.physicalReadback, g.legalMax));
  let mode = g.mode;
  const line = g.unread;

  if (
    line &&
    mode === "following" &&
    line.tailGrew &&
    line.top >= line.cover - 0.5 &&
    line.top < line.viewport &&
    line.top - (g.legalMax - top) < line.cover
  ) {
    mode = "reading";
  } else if (
    line &&
    mode === "reading" &&
    line.measuredToEnd &&
    top + line.top - line.cover >= g.legalMax - 0.5
  ) {
    mode = "following";
  }

  let shift = g.scrollShift;
  let target = mode === "reading" ? g.desiredLandmark : top;

  // Evaluate natural (unshifted) bounds so a positive deferred prepend does
  // not falsely reject negative measurement deltas near the top.
  const naturalTarget = target + shift;
  const naturalMax = g.legalMax + g.extentChange + shift;

  if (
    mode === "reading" &&
    g.activeInput &&
    g.deferCorrection &&
    naturalTarget >= 0 &&
    naturalTarget <= naturalMax + 0.5
  ) {
    shift += target - g.physicalReadback;
    target = top;
  }

  if (
    !g.activeInput ||
    mode !== "reading" ||
    naturalTarget < 0 ||
    naturalTarget > naturalMax + 0.5 ||
    nearShiftEdge(shift, Math.max(0, target), g.origin, g.total)
  ) {
    target += shift;
    shift = 0;
  }

  // Releasing translation grows the physical maximum by the flushed shift.
  if (mode === "following" && !g.upward) {
    target = g.legalMax + g.scrollShift;
  }

  return { target, shift, mode };
}
