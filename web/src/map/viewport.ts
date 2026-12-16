/**
 * Pan/zoom math of the map (pure). A viewport maps world to screen coordinates: screen = world * k + (x, y).
 */
import { centerOf, type Point, type Rect, type Size } from './layout.js';

export interface Viewport { x: number; y: number; k: number }

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 2.5;
/** Padding (screen px) kept around the content by `fit`. */
export const FIT_PADDING = 56;
/** `fit` never magnifies beyond this unless told otherwise. */
export const FIT_MAX_ZOOM = 1;
/** Zoom range used when jumping to a single card. */
export const FOCUS_MIN_ZOOM = 0.85;
export const FOCUS_MAX_ZOOM = 1.1;
/** Below this zoom cards are unreadable: issues show their "question and conclusion" plate instead. */
export const PLATE_BELOW = 0.5;
/** Below this zoom cards hide secondary detail. */
export const COMPACT_BELOW = 0.75;
/** Pixels per wheel "line" / "page" (WheelEvent.deltaMode 1 / 2). */
export const WHEEL_LINE_PX = 16;
export const WHEEL_PAGE_PX = 800;
/** Zoom change per wheel pixel while ctrl/⌘ is held (trackpad pinch arrives this way too). */
export const WHEEL_ZOOM_RATE = 0.01;
/** Factor of one step of the +/- buttons. */
export const ZOOM_STEP = 1.25;

export const IDENTITY: Viewport = { x: 0, y: 0, k: 1 };

export type LevelOfDetail = 'plate' | 'compact' | 'full';

export function clampZoom(k: number, max: number = MAX_ZOOM): number {
  return Math.max(MIN_ZOOM, Math.min(max, k));
}

export function worldToScreen(vp: Viewport, p: Point): Point {
  return { x: p.x * vp.k + vp.x, y: p.y * vp.k + vp.y };
}

export function screenToWorld(vp: Viewport, p: Point): Point {
  return { x: (p.x - vp.x) / vp.k, y: (p.y - vp.y) / vp.k };
}

/** The part of the world that is on screen. */
export function visibleRect(vp: Viewport, size: Size): Rect {
  const origin = screenToWorld(vp, { x: 0, y: 0 });
  return { x: origin.x, y: origin.y, w: size.w / vp.k, h: size.h / vp.k };
}

export function panBy(vp: Viewport, dx: number, dy: number): Viewport {
  return { x: vp.x + dx, y: vp.y + dy, k: vp.k };
}

/** Sets the zoom to `k` (clamped) keeping the world point under screen `point` where it is. */
export function zoomTo(vp: Viewport, point: Point, k: number): Viewport {
  const world = screenToWorld(vp, point);
  const next = clampZoom(k);
  return { x: point.x - world.x * next, y: point.y - world.y * next, k: next };
}

/** Multiplies the zoom by `factor` (clamped to MIN_ZOOM..MAX_ZOOM) keeping the point under the cursor fixed. */
export function zoomAt(vp: Viewport, point: Point, factor: number): Viewport {
  return zoomTo(vp, point, vp.k * factor);
}

/** One step of the +/- buttons (`direction` > 0 zooms in), around the middle of the screen. */
export function zoomStep(vp: Viewport, size: Size, direction: number): Viewport {
  return zoomAt(vp, { x: size.w / 2, y: size.h / 2 }, direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
}

/** Viewport at zoom `k` with the centre of `rect` in the middle of the screen. */
function centred(rect: Rect, size: Size, k: number): Viewport {
  const c = centerOf(rect);
  return { x: size.w / 2 - c.x * k, y: size.h / 2 - c.y * k, k };
}

/** Shows all of `bounds`, centred, with `padding` screen px around it; never magnifies beyond `maxZoom`. */
export function fit(bounds: Rect, size: Size, padding: number = FIT_PADDING, maxZoom: number = FIT_MAX_ZOOM): Viewport {
  const kx = (size.w - 2 * padding) / bounds.w, ky = (size.h - 2 * padding) / bounds.h;
  // A degenerate (zero-area) rectangle gives Infinity or NaN: it fits at any zoom, so use the largest allowed.
  const raw = Math.min(kx, ky);
  return centred(bounds, size, clampZoom(Number.isFinite(raw) ? raw : maxZoom, maxZoom));
}

/** Centres `rect` without changing the zoom. */
export function centerOn(vp: Viewport, rect: Rect, size: Size): Viewport {
  return centred(rect, size, vp.k);
}

/** Centres a card and brings the zoom into the readable range (as when jumping to a card). */
export function focusOn(vp: Viewport, rect: Rect, size: Size): Viewport {
  return centred(rect, size, Math.max(FOCUS_MIN_ZOOM, Math.min(FOCUS_MAX_ZOOM, vp.k)));
}

/** Viewport (same zoom) whose top-left screen corner shows world point `rect.x, rect.y`. */
export function lookAt(vp: Viewport, rect: Point): Viewport {
  return { x: -rect.x * vp.k, y: -rect.y * vp.k, k: vp.k };
}

export interface WheelInput {
  deltaX: number;
  deltaY: number;
  /** WheelEvent.deltaMode: 0 pixels, 1 lines, 2 pages. */
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  /** Pointer position relative to the map element. */
  x: number;
  y: number;
}

const WHEEL_UNIT = new Map<number, number>([[1, WHEEL_LINE_PX], [2, WHEEL_PAGE_PX]]);

/** Wheel deltas in pixels whatever the device reports. */
export function normalizeWheel(input: Pick<WheelInput, 'deltaX' | 'deltaY' | 'deltaMode'>): { dx: number; dy: number } {
  const unit = WHEEL_UNIT.get(input.deltaMode) ?? 1;
  return { dx: input.deltaX * unit, dy: input.deltaY * unit };
}

/** ctrl/⌘ + wheel zooms around the pointer; a plain wheel (or two-finger scroll) pans. */
export function applyWheel(vp: Viewport, input: WheelInput): Viewport {
  const { dx, dy } = normalizeWheel(input);
  if (input.ctrlKey || input.metaKey) return zoomAt(vp, { x: input.x, y: input.y }, Math.exp(-dy * WHEEL_ZOOM_RATE));
  return panBy(vp, -dx, -dy);
}

export interface Pinch { start: Viewport; mid: Point; distance: number }

const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

/** Starts a two-pointer gesture (pointer positions relative to the map element). */
export function pinchStart(vp: Viewport, a: Point, b: Point): Pinch {
  return { start: vp, mid: midpoint(a, b), distance: distance(a, b) };
}

/**
 * Viewport for the current pointer positions: the zoom follows the finger distance and the world point that
 * was between the fingers at the start stays between them (so two fingers also pan).
 */
export function pinchMove(pinch: Pinch, a: Point, b: Point): Viewport {
  const factor = pinch.distance > 0 ? distance(a, b) / pinch.distance : 1;
  const zoomed = zoomAt(pinch.start, pinch.mid, factor);
  const mid = midpoint(a, b);
  return panBy(zoomed, mid.x - pinch.mid.x, mid.y - pinch.mid.y);
}

export function levelOfDetail(k: number): LevelOfDetail {
  if (k < PLATE_BELOW) return 'plate';
  return k < COMPACT_BELOW ? 'compact' : 'full';
}
