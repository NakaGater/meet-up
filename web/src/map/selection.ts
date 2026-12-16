/**
 * Selection model of the map (pure): which cards are selected, hit testing against the layout, and keyboard
 * navigation between cards.
 */
import { bottom, centerOf, intersects, right, type Layout, type Point, type Rect } from './layout.js';

export type Selection = ReadonlySet<string>;
export type Direction = 'left' | 'right' | 'up' | 'down';

/** How much farther a card counts when it is off the axis of travel (arrow-key navigation). */
export const CROSS_AXIS_WEIGHT = 2.5;

export const NONE: Selection = new Set<string>();

export function clear(): Selection {
  return NONE;
}

export function selectOnly(id: string): Selection {
  return new Set([id]);
}

/** Adds the id when absent, removes it when present. */
export function toggle(selection: Selection, id: string): Selection {
  const next = new Set(selection);
  if (!next.delete(id)) next.add(id);
  return next;
}

/**
 * Pointer press on a card: shift toggles it; otherwise an unselected card becomes the only selection, and a
 * card that is already selected keeps the whole selection (so a group can be dragged).
 */
export function press(selection: Selection, id: string, shift: boolean): Selection {
  if (shift) return toggle(selection, id);
  return selection.has(id) ? selection : selectOnly(id);
}

export function selectAll(layout: Layout): Selection {
  return new Set(layout.cards.keys());
}

/** Drops ids whose card no longer exists (deleted or hidden since). */
export function prune(selection: Selection, layout: Layout): Selection {
  return new Set([...selection].filter((id) => layout.cards.has(id)));
}

/** Rectangle spanned by two opposite corners, in any order. */
export function rectFromPoints(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

/** Ids of the cards a marquee dragged from `a` to `b` (world coordinates) touches, in layout order. */
export function cardsInMarquee(layout: Layout, a: Point, b: Point): string[] {
  const area = rectFromPoints(a, b);
  return [...layout.cards].filter(([, rect]) => intersects(rect, area)).map(([id]) => id);
}

/** Marquee release: the touched cards replace the selection, or are added to it when `additive`. */
export function marquee(selection: Selection, layout: Layout, a: Point, b: Point, additive: boolean): Selection {
  return new Set([...(additive ? selection : NONE), ...cardsInMarquee(layout, a, b)]);
}

/** Topmost card at a world point (later cards, and so pinned ones, are on top); edges count as inside. */
export function cardAt(layout: Layout, p: Point): string | undefined {
  let hit: string | undefined;
  for (const [id, r] of layout.cards) if (p.x >= r.x && p.x <= right(r) && p.y >= r.y && p.y <= bottom(r)) hit = id;
  return hit;
}

/** Cards in reading order: left to right by column, top to bottom inside a column (ties keep layout order). */
export function readingOrder(layout: Layout): string[] {
  return [...layout.cards]
    .sort(([, a], [, b]) => a.x - b.x || a.y - b.y)
    .map(([id]) => id);
}

const AXIS: Record<Direction, { main: 'x' | 'y'; cross: 'x' | 'y'; forward: boolean }> = {
  left: { main: 'x', cross: 'y', forward: false },
  right: { main: 'x', cross: 'y', forward: true },
  up: { main: 'y', cross: 'x', forward: false },
  down: { main: 'y', cross: 'x', forward: true },
};

/**
 * Arrow-key navigation. From `current`, the candidates are the cards whose centre lies strictly in the pressed
 * direction; the nearest wins, where distance = |offset along the direction| + CROSS_AXIS_WEIGHT × |offset across
 * it| between centres (so a card straight ahead beats a closer one off to the side). Equal distances resolve to
 * the earlier card in reading order. Returns undefined when there is nothing in that direction. Without a
 * current card (or when it is gone) the first card in reading order is returned.
 */
export function navigate(layout: Layout, current: string | undefined, direction: Direction): string | undefined {
  const order = readingOrder(layout);
  const from = layout.cards.get(current as string);
  if (!from) return order[0];
  const { main, cross, forward } = AXIS[direction];
  const origin = centerOf(from);
  let best: string | undefined, bestDistance = Infinity;
  for (const id of order) {
    const c = centerOf(layout.cards.get(id) as Rect);
    const along = forward ? c[main] - origin[main] : origin[main] - c[main];
    const distance = along + CROSS_AXIS_WEIGHT * Math.abs(c[cross] - origin[cross]);
    if (along > 0 && distance < bestDistance) { best = id; bestDistance = distance; }
  }
  return best;
}
