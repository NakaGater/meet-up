/**
 * Where a dragged card may be dropped (pure). Mirrors the parent rules of the domain (src/core/board.ts):
 * option → issue; pro / con → option | issue; every other card → topic | issue | none.
 */
import type { BoardItem, ItemKind } from '../../../../src/core/types.js';
import type { BoardView } from '../../../../src/core/view.js';
import { bottom, right, UNASSIGNED_ID, type Layout, type Point, type Rect } from '../../map/layout.js';
import { cardAt } from '../../map/selection.js';

const LOOSE: ReadonlyArray<ItemKind | ''> = ['topic', 'issue', ''];
const PARENTS = new Map<ItemKind, ReadonlyArray<ItemKind | ''>>([
  ['issue', ['topic', '']],
  ['option', ['issue']],
  ['pro', ['option', 'issue']],
  ['con', ['option', 'issue']],
  ['fact', LOOSE],
  ['risk', LOOSE],
  ['open_question', LOOSE],
  ['action_item', LOOSE],
  ['parking', LOOSE],
  ['note', LOOSE],
]);

/** True when a card of `kind` may hang below a parent of kind `parent` ('' = no parent). */
export function allowedParent(kind: ItemKind, parent: ItemKind | ''): boolean {
  return PARENTS.get(kind)?.includes(parent) ?? false;
}

/** True when the point lies inside the rectangle (edges included). */
export function holds(rect: Rect, p: Point): boolean {
  return p.x >= rect.x && p.x <= right(rect) && p.y >= rect.y && p.y <= bottom(rect);
}

/** Layout without the given cards (they are being dragged and cannot be dropped on themselves). */
export function withoutCards(layout: Layout, ids: Iterable<string>): Layout {
  const cards = new Map(layout.cards);
  for (const id of ids) cards.delete(id);
  return { ...layout, cards };
}

/**
 * What lies under a world point, innermost first: an option card, else the issue frame, else the topic frame,
 * else '' (the open canvas).
 */
export function containerAt(view: BoardView, layout: Layout, p: Point): string {
  const card = view.byId.get(cardAt(layout, p) as string);
  if (card?.kind === 'option') return card.id;
  const issue = layout.issues.find((rect) => holds(rect, p));
  if (issue) return issue.id;
  const frame = layout.frames.find((rect) => rect.id !== UNASSIGNED_ID && holds(rect, p));
  return frame?.id ?? '';
}

function isInside(view: BoardView, item: BoardItem, containerId: string): boolean {
  const seen = new Set<BoardItem>();
  for (let above = view.byId.get(item.parentId); above && !seen.has(above); above = view.byId.get(above.parentId)) {
    if (above.id === containerId) return true;
    seen.add(above);
  }
  return containerId === '' && item.parentId === '';
}

export interface Drop {
  /** The new parent ('' = none). */
  parentId: string;
  /** True when dropped on an option card: the card joins that option's column instead of being pinned. */
  attach: boolean;
}

/**
 * The re-parenting a drop at `p` means for `item`, or undefined when the parent stays (the container under the
 * point already holds the card, or the kind rules do not allow it there). `layout` must not contain the dragged cards.
 */
export function dropParent(view: BoardView, layout: Layout, item: BoardItem, p: Point): Drop | undefined {
  const parentId = containerAt(view, layout, p);
  const parent = view.byId.get(parentId);
  if (isInside(view, item, parentId) || !allowedParent(item.kind, parent?.kind ?? '')) return undefined;
  return { parentId, attach: parent?.kind === 'option' };
}
