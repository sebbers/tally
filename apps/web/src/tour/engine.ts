/**
 * The guided tour's logic, kept free of React so it can be tested on its own: which step comes
 * next when targets are missing, whether to start by itself, and where the popover goes.
 */

export const TOUR_STORAGE_KEY = "tally.tour.v1";
export type TourOutcome = "completed" | "skipped";

type ReadStore = Pick<Storage, "getItem">;
type WriteStore = Pick<Storage, "setItem">;

/** localStorage, or null when the browser blocks it (private windows, disabled storage). */
export function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readOutcome(store: ReadStore | null): TourOutcome | null {
  try {
    const v = store?.getItem(TOUR_STORAGE_KEY);
    return v === "completed" || v === "skipped" ? v : null;
  } catch {
    return null;
  }
}

export function saveOutcome(store: WriteStore | null, outcome: TourOutcome): void {
  try {
    store?.setItem(TOUR_STORAGE_KEY, outcome);
  } catch {
    // Storage full or blocked: the tour may start again next visit, which is harmless.
  }
}

/** The tour starts by itself once: in a demo company, until it's been finished or skipped. */
export function shouldAutoStart(isDemo: boolean, store: ReadStore | null): boolean {
  return isDemo && readOutcome(store) === null;
}

/**
 * Walks from `from` in `dir` until `find` locates a step's element, skipping steps whose
 * element doesn't turn up. Returns null when there's nothing left in that direction.
 * `isCurrent` lets a superseded walk stop early (the visitor pressed Next again, or closed it).
 */
export async function resolveStep<S, E>(
  steps: readonly S[],
  from: number,
  dir: 1 | -1,
  find: (step: S, index: number) => Promise<E | null>,
  isCurrent: () => boolean = () => true,
): Promise<{ index: number; el: E } | null> {
  for (let i = from; i >= 0 && i < steps.length; i += dir) {
    if (!isCurrent()) return null;
    const el = await find(steps[i]!, i);
    if (!isCurrent()) return null;
    if (el) return { index: i, el };
  }
  return null;
}

/** Polls for a selector until it matches a rendered element, or gives up after `timeoutMs`. */
export function waitForElement(
  selector: string,
  timeoutMs: number,
  isCurrent: () => boolean = () => true,
  root: ParentNode = document,
): Promise<HTMLElement | null> {
  const look = () => {
    const el = root.querySelector<HTMLElement>(selector);
    return el && el.isConnected ? el : null;
  };
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      const el = look();
      if (el || !isCurrent() || Date.now() - start >= timeoutMs) return resolve(el);
      setTimeout(tick, 60);
    };
    tick();
  });
}

export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}
export type Side = "bottom" | "top" | "right" | "left" | "over" | "sheet-top" | "sheet-bottom";
export interface Placement {
  side: Side;
  top: number;
  left: number;
}

/** Below this width the popover becomes a sheet across the top or bottom of the screen. */
export const SHEET_BELOW = 600;
const MARGIN = 12;
const GAP = 12;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)));

/**
 * Where the popover goes, in viewport pixels, always fully inside the viewport. Prefers below
 * the target, then above, right, left; a target too big for any of those (a whole table) gets
 * the popover laid over its lower part. On a phone it's a sheet on the side away from the target.
 */
export function placePopover(
  target: Box,
  pop: { width: number; height: number },
  vp: { width: number; height: number },
): Placement {
  const maxTop = vp.height - pop.height - MARGIN;
  const maxLeft = vp.width - pop.width - MARGIN;

  if (vp.width < SHEET_BELOW) {
    const targetMid = target.top + target.height / 2;
    return targetMid > vp.height / 2
      ? { side: "sheet-top", top: MARGIN, left: MARGIN }
      : { side: "sheet-bottom", top: clamp(maxTop, MARGIN, maxTop), left: MARGIN };
  }

  const bottom = target.top + target.height;
  const right = target.left + target.width;
  const alignedLeft = clamp(target.left, MARGIN, maxLeft);
  const alignedTop = clamp(target.top, MARGIN, maxTop);

  if (bottom + GAP + pop.height <= vp.height - MARGIN) return { side: "bottom", top: bottom + GAP, left: alignedLeft };
  if (target.top - GAP - pop.height >= MARGIN)
    return { side: "top", top: target.top - GAP - pop.height, left: alignedLeft };
  if (right + GAP + pop.width <= vp.width - MARGIN) return { side: "right", top: alignedTop, left: right + GAP };
  if (target.left - GAP - pop.width >= MARGIN)
    return { side: "left", top: alignedTop, left: target.left - GAP - pop.width };
  // Nothing fits beside it: sit over the target's visible lower right, inside the viewport.
  const visibleBottom = Math.min(bottom, vp.height);
  return {
    side: "over",
    top: clamp(visibleBottom - pop.height - 24, MARGIN, maxTop),
    left: clamp(right - pop.width - 24, MARGIN, maxLeft),
  };
}
