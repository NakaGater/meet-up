/** Camera decisions of the map on top of the engine's viewport math (pure). */
import type { BoardItem } from '../../../../src/core/types.js';
import type { BoardView } from '../../../../src/core/view.js';
import { followDecision } from '../../map/follow.js';
import { bottom, right, unionRects, type Layout, type Point, type Rect, type Size } from '../../map/layout.js';
import { fit, focusOn, lookAt, normalizeWheel, visibleRect, worldToScreen, type Viewport, type WheelInput } from '../../map/viewport.js';

/** Dot grid: one dot every this many world px at full zoom. */
export const GRID_DOT = 24;
/** When jumping to "where the meeting is": padding, largest zoom, and room kept above the topic for its title and arcs. */
export const LIVE_PADDING = 28;
export const LIVE_MAX_ZOOM = 0.92;
export const LIVE_HEADROOM = 150;
export const LIVE_SIDE = 24;
export const LIVE_MIN_H = 520;
/** Room shown around a frame the camera jumps to. */
export const FRAME_MARGIN = 60;
/** The selection bar floats this far above the selection and stays this far inside the canvas. */
export const BAR_GAP = 12;
export const BAR_INSET_X = 150;
export const BAR_INSET_Y = 52;

/** Zooming with the wheel moves at most this many px per event: a mouse wheel notch (~100 px) is one comfortable step, a touchpad pinch (a few px) is untouched. */
export const ZOOM_WHEEL_CAP = 30;
/** Popovers stay this far (half their widest width) inside the canvas and open upwards when less than this much room is left below. */
export const POP_INSET_X = 190;
export const POP_ROOM = 280;

/** True when `inner` lies completely inside `outer`. */
export function contains(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && right(inner) <= right(outer) && bottom(inner) <= bottom(outer);
}

/** Rectangle of a card, an issue frame or a topic frame. */
export function rectOf(layout: Layout, id: string): Rect | undefined {
  return layout.cards.get(id) ?? layout.issues.find((issue) => issue.id === id) ?? layout.frames.find((frame) => frame.id === id);
}

/** The layout with some cards at other positions (a drag in progress, a drop not yet confirmed by the server). */
export function placeCards(layout: Layout, positions: ReadonlyMap<string, Point>): Layout {
  if (positions.size === 0) return layout;
  const cards = new Map(layout.cards);
  for (const [id, pos] of positions) {
    const rect = cards.get(id);
    if (rect) cards.set(id, { ...rect, x: pos.x, y: pos.y, pinned: true });
  }
  return { ...layout, cards };
}

/** Cards this far (as a share of the screen's width and height) beyond the screen still follow the layout at once. */
export const NEAR_MARGIN = 0.5;

/**
 * The part of the world in and around the screen, in which cards are kept exactly where the layout puts them.
 * What lies further away is invisible: it is not moved until it comes near, so a change elsewhere on a big board
 * costs the browser nothing. Undefined while the canvas has no size yet (everything counts as near).
 */
export function nearbyRect(vp: Viewport, size: Size): Rect | undefined {
  if (size.w === 0 || size.h === 0) return undefined;
  const seen = visibleRect(vp, size);
  const dx = seen.w * NEAR_MARGIN, dy = seen.h * NEAR_MARGIN;
  return { x: seen.x - dx, y: seen.y - dy, w: seen.w + 2 * dx, h: seen.h + 2 * dy };
}

/** Equality of what an item holds: numbers, strings, flags, and (nested) lists and records of them. */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/**
 * True when `next` is `before` moved to another place, and nothing else: a card shows whether it is pinned,
 * not where. Such a card keeps its content (and the browser keeps its text and icons) while the box around it moves.
 */
export function movedOnly(before: BoardItem, next: BoardItem): boolean {
  return (before.pos === null) === (next.pos === null) && sameData({ ...before, pos: null }, { ...next, pos: null });
}

/** How many cards of `next` stand elsewhere than in `before` (new cards do not count). */
export function movedCount(before: ReadonlyMap<string, Point>, next: ReadonlyMap<string, Point>): number {
  let moved = 0;
  for (const [id, at] of next) {
    const old = before.get(id);
    if (old && (old.x !== at.x || old.y !== at.y)) moved++;
  }
  return moved;
}

/** CSS of the dot grid behind the world: it moves with the camera and thins out when zoomed far out. */
export function gridStyle(vp: Viewport): { backgroundSize: string; backgroundPosition: string } {
  const step = GRID_DOT * vp.k * (vp.k < 0.4 ? 4 : vp.k < 0.8 ? 2 : 1);
  return { backgroundSize: `${step}px ${step}px`, backgroundPosition: `${vp.x}px ${vp.y}px` };
}

export function worldTransform(vp: Viewport): string {
  return `translate(${vp.x}px,${vp.y}px) scale(${vp.k})`;
}

/** Where the meeting is: the topic under discussion (the last active one, else the last one), with its title. */
export function liveCamera(view: BoardView, layout: Layout, size: Size): Viewport {
  const topic = view.topics.findLast((node) => node.item.status === 'active') ?? view.topics.at(-1);
  const frame = layout.frames.find((candidate) => candidate.id === topic?.item.id);
  if (!frame) return fit(layout.bounds, size);
  const target = { x: frame.x - LIVE_SIDE, y: frame.y - LIVE_HEADROOM, w: frame.w + 2 * LIVE_SIDE, h: Math.max(frame.h + LIVE_HEADROOM + LIVE_SIDE, LIVE_MIN_H) };
  return fit(target, size, LIVE_PADDING, LIVE_MAX_ZOOM);
}

/** Camera that brings `id` into view, or undefined when it is already completely visible (or not on the map). */
export function revealCamera(vp: Viewport, layout: Layout, id: string, size: Size): Viewport | undefined {
  const rect = rectOf(layout, id);
  if (!rect || contains(visibleRect(vp, size), rect)) return undefined;
  if (layout.cards.has(id)) return focusOn(vp, rect, size);
  return fit({ x: rect.x - FRAME_MARGIN, y: rect.y - FRAME_MARGIN, w: rect.w + 2 * FRAME_MARGIN, h: rect.h + 2 * FRAME_MARGIN }, size);
}

export interface FollowState {
  vp: Viewport;
  size: Size;
  busy: boolean;
  lastManualAt: number | undefined;
  now: number;
}

/** Camera that shows the cards that just changed, or undefined when the canvas should stay where it is. */
export function followCamera(layout: Layout, ids: Iterable<string>, state: FollowState): Viewport | undefined {
  const rects = [...ids].map((id) => rectOf(layout, id)).filter((rect) => rect !== undefined);
  const decision = followDecision({ view: visibleRect(state.vp, state.size), changed: unionRects(rects), busy: state.busy, lastManualAt: state.lastManualAt, now: state.now });
  if (decision.action === 'pan') return lookAt(state.vp, decision.target);
  return decision.action === 'fit' ? fit(decision.target, state.size) : undefined;
}

/** Screen point (bottom centre) of the selection bar: above the selected rectangles, kept inside the canvas. */
export function barAnchor(vp: Viewport, layout: Layout, ids: Iterable<string>, size: Size): Point | undefined {
  const area = unionRects([...ids].map((id) => rectOf(layout, id)).filter((rect) => rect !== undefined));
  if (!area) return undefined;
  const top = worldToScreen(vp, { x: area.x + area.w / 2, y: area.y });
  return {
    x: Math.max(BAR_INSET_X, Math.min(size.w - BAR_INSET_X, top.x)),
    y: Math.max(BAR_INSET_Y, top.y - BAR_GAP),
  };
}

/**
 * Cards another participant or the AI just added ('new') or rewrote ('changed') between two item lists.
 * The user's own edits, moves and stamps (which do not bump the version) are not reported.
 */
export function changedCards(before: ReadonlyMap<string, BoardItem>, items: readonly BoardItem[], me: string): Map<string, 'new' | 'changed'> {
  const out = new Map<string, 'new' | 'changed'>();
  for (const item of items) {
    const old = before.get(item.id);
    if (item.deleted || item.kind === 'link' || item.updatedBy === me || (old && old.version >= item.version)) continue;
    out.set(item.id, old ? 'changed' : 'new');
  }
  return out;
}

/** A wheel event at canvas point `at` as the engine's input, in px, with zoom steps capped (see ZOOM_WHEEL_CAP). */
export function wheelInput(event: Pick<WheelInput, 'deltaX' | 'deltaY' | 'deltaMode' | 'ctrlKey' | 'metaKey'>, at: Point): WheelInput {
  const { dx, dy } = normalizeWheel(event);
  const zoom = event.ctrlKey || event.metaKey;
  return { deltaX: dx, deltaY: zoom ? Math.max(-ZOOM_WHEEL_CAP, Math.min(ZOOM_WHEEL_CAP, dy)) : dy, deltaMode: 0, ctrlKey: event.ctrlKey, metaKey: event.metaKey, x: at.x, y: at.y };
}

/** Where a popover for canvas point `at` goes: kept inside the canvas sideways, and above the point (`up`) near the bottom edge. */
export function popAnchor(at: Point, size: Size): { at: Point; up: boolean } {
  return { at: { x: Math.max(POP_INSET_X, Math.min(size.w - POP_INSET_X, at.x)), y: at.y }, up: at.y + POP_ROOM > size.h };
}
