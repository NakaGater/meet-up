/**
 * Live-follow decision (pure): should the canvas move to show what the AI just changed?
 * Never while the user is busy (dragging, editing) or shortly after they moved the canvas themselves, and never
 * when the change is already comfortably on screen.
 */
import { bottom, right, type Rect } from './layout.js';

/** After a manual pan/zoom the canvas is left alone for this long. */
export const FOLLOW_QUIET_MS = 5000;
/** "Comfortably visible" = inside the view shrunk by this fraction of its shorter side on every edge. */
export const COMFORT_MARGIN = 0.08;

export interface FollowInput {
  /** The part of the world currently on screen. */
  view: Rect;
  /** Bounding rectangle of the cards that just changed (undefined: nothing changed). */
  changed: Rect | undefined;
  /** True while the user is dragging, panning or editing a card. */
  busy: boolean;
  /** Time (ms) of the user's last manual pan/zoom, or undefined if never. */
  lastManualAt: number | undefined;
  now: number;
}

export type FollowDecision =
  | { action: 'none' }
  /** Keep the zoom; `target` is the new visible world rectangle (same size as `view`), moved as little as needed. */
  | { action: 'pan'; target: Rect }
  /** The change does not fit at the current zoom: fit the view to `target` (the changed rectangle). */
  | { action: 'fit'; target: Rect };

const STAY: FollowDecision = { action: 'none' };

/** Smallest shift of the interval [start, start + size] so that [lo, hi] lies inside it (assumes it fits). */
function shift(start: number, size: number, lo: number, hi: number): number {
  return Math.max(hi - size, Math.min(lo, start));
}

export function followDecision(input: FollowInput): FollowDecision {
  const { view, changed } = input;
  if (!changed || input.busy) return STAY;
  if (input.lastManualAt !== undefined && input.now - input.lastManualAt < FOLLOW_QUIET_MS) return STAY;
  const margin = COMFORT_MARGIN * Math.min(view.w, view.h);
  const wanted = { x: changed.x - margin, y: changed.y - margin, w: changed.w + 2 * margin, h: changed.h + 2 * margin };
  if (wanted.w > view.w || wanted.h > view.h) return { action: 'fit', target: changed };
  const x = shift(view.x, view.w, wanted.x, right(wanted)), y = shift(view.y, view.h, wanted.y, bottom(wanted));
  if (x === view.x && y === view.y) return STAY;
  return { action: 'pan', target: { x, y, w: view.w, h: view.h } };
}
