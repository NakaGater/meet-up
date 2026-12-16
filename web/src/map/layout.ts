/**
 * Auto-layout of the discussion map (pure; no DOM). Input: the shared view model plus measured card
 * heights; output: rectangles in world coordinates.
 *
 * Geometry (as the prototype): topics left → right as frames; inside a topic its issues are stacked; inside an
 * issue the options stand side by side as columns with their pro/con stickies beneath; cards that hang directly
 * off an issue, and the loose cards of a topic, sit in a row-major grid (three columns) below; cards without a topic go to an
 * "未分類" frame at the end. Cards pinned by a human (`item.pos`) sit at their position and are taken out of the
 * flow entirely.
 *
 * Stability (tested):
 *  - deterministic: same input → same output;
 *  - a pinned card never influences any other rectangle (the result equals the layout without that card);
 *  - appending a sticky to the end of a column moves nothing above or beside it, nothing in other topics, and
 *    only pushes later content of the same topic down;
 *  - appending a loose card to a topic moves no existing card;
 *  - appending an option column moves no card above or inside that issue's existing columns (later content of the
 *    topic can only move down); later topics shift right, never vertically; the loose grids never reflow;
 *  - appending a topic moves no card of an existing topic.
 * Flow positions are on the 8px grid (measured heights are rounded up to it when advancing).
 */
import type { BoardItem, ItemKind } from '../../../src/core/types.js';
import type { BoardView, TreeNode } from '../../../src/core/view.js';

export interface Point { x: number; y: number }
export interface Size { w: number; h: number }
export interface Rect { x: number; y: number; w: number; h: number }

/** Measured height of a card (or, for kind 'issue', of the issue header) rendered at `width`. */
export type SizeLookup = (id: string, kind: ItemKind, width: number) => number;

export interface LayoutOptions {
  /** Measured height of an issue's decision footer at `width` (default: no footer). */
  footer?: (issueId: string, width: number) => number;
}

export interface CardRect extends Rect { pinned: boolean }
export interface FrameRect extends Rect {
  /** Topic id, or UNASSIGNED_ID for the "未分類" frame. */
  id: string;
  /** Title strip, directly above the frame outline. */
  header: Rect;
}
export interface Bracket {
  mode: 'xor' | 'any';
  /** y of the bracket's horizontal line. */
  y: number;
  /** Centre x of each bracketed option, left → right (at least two). */
  xs: number[];
}
export interface IssueRect extends Rect {
  id: string;
  /** Id of the frame that contains the issue (topic id or UNASSIGNED_ID). */
  frameId: string;
  header: Rect;
  /** y where the option columns start. */
  colsTop: number;
  bracket: Bracket | null;
  footer: Rect;
}
export interface Layout {
  frames: FrameRect[];
  issues: IssueRect[];
  /** Every visible card. Flow cards first (reading order), pinned cards last (they are drawn on top). */
  cards: Map<string, CardRect>;
  bounds: Rect;
}

export const GRID = 8;
export const CARD_W = 224;
/** Vertical gap below a sticky / below an option card. */
export const STACK_GAP = 8;
export const OPTION_GAP = 16;
export const COL_GAP = 32;
export const COL_PITCH = CARD_W + COL_GAP;
export const GRID_GAP = 16;
export const ISSUE_PAD = 24;
export const ISSUE_GAP = 24;
/** Band between the issue header and the option columns, where the 排反/両立可 bracket is drawn. */
export const BRACKET_BAND = 48;
/** Distance from the bracket line down to the top of the option columns. */
export const BRACKET_RISE = 24;
export const MIN_COLUMNS = 3;
/** Columns of the loose-card grids (fixed, so widening a topic never reflows them). */
export const GRID_COLUMNS = MIN_COLUMNS;
export const MIN_COLUMN_AREA_H = 64;
export const FOOTER_GAP = 16;
export const TOPIC_PAD = 24;
export const TOPIC_GAP = 88;
export const TOPIC_HEADER_H = 48;
/** Room kept above the frames for relations that arc over them. */
export const ARC_HEADROOM = 160;
/** Frame id of "未分類" ('*' can never be an item id). */
export const UNASSIGNED_ID = '*';
/** Size of the bounds of an empty board (at the origin). */
export const EMPTY_W = 400;
export const EMPTY_H = 304;

export function snap(value: number): number {
  return Math.ceil(value / GRID) * GRID;
}

export function right(r: Rect): number { return r.x + r.w; }
export function bottom(r: Rect): number { return r.y + r.h; }
export function centerOf(r: Rect): Point { return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; }

/** Smallest rectangle containing all of `rects` (undefined when there are none). */
export function unionRects(rects: Iterable<Rect>): Rect | undefined {
  let out: Rect | undefined;
  for (const r of rects) {
    if (!out) { out = { x: r.x, y: r.y, w: r.w, h: r.h }; continue; }
    const x = Math.min(out.x, r.x), y = Math.min(out.y, r.y);
    out = { x, y, w: Math.max(right(out), right(r)) - x, h: Math.max(bottom(out), bottom(r)) - y };
  }
  return out;
}

/** True when the two rectangles share interior area (touching edges do not count). */
export function intersects(a: Rect, b: Rect): boolean {
  return a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a);
}

const isContainer = (kind: ItemKind): boolean => kind === 'topic' || kind === 'issue' || kind === 'link';

/** Cards of a subtree in depth-first order; containers (and whatever hangs off them) are not cards. */
function collectCards(nodes: TreeNode[], out: BoardItem[] = []): BoardItem[] {
  for (const node of nodes) {
    if (isContainer(node.item.kind)) continue;
    out.push(node.item);
    collectCards(node.children, out);
  }
  return out;
}

interface IssuePlan { item: BoardItem; columns: Array<{ flow: BoardItem[]; bracketed: boolean }>; shelf: BoardItem[] }

export function layoutBoard(view: BoardView, sizes: SizeLookup, options: LayoutOptions = {}): Layout {
  const cards = new Map<string, CardRect>();
  const pinned: BoardItem[] = [];
  const frames: FrameRect[] = [];
  const issues: IssueRect[] = [];

  /** Measurements come from the DOM: anything that is not a positive finite number (or is absent) counts as 0. */
  const clean = (h: number | undefined): number => (Number.isFinite(h) ? Math.max(h as number, 0) : 0);
  const measure = (id: string, kind: ItemKind, width: number): number => clean(sizes(id, kind, width));
  /** Splits off pinned cards (placed at the very end so they come last) and returns the flow cards. */
  const flowOf = (items: BoardItem[]): BoardItem[] => items.filter((item) => {
    if (item.pos) pinned.push(item);
    return !item.pos;
  });
  /** Places a flow card and returns the grid-snapped height it occupies. */
  const put = (item: BoardItem, x: number, y: number): number => {
    const h = measure(item.id, item.kind, CARD_W);
    cards.set(item.id, { x, y, w: CARD_W, h, pinned: false });
    return snap(h);
  };
  /**
   * Row-major grid, always GRID_COLUMNS wide (a topic that widens for more options must not reflow it);
   * returns the y below it (`y` itself when empty).
   */
  const putGrid = (items: BoardItem[], x: number, y: number): number => {
    for (let i = 0; i < items.length; i += GRID_COLUMNS) {
      let rowH = 0;
      items.slice(i, i + GRID_COLUMNS).forEach((item, k) => { rowH = Math.max(rowH, put(item, x + k * COL_PITCH, y)); });
      y += rowH + GRID_GAP;
    }
    return y;
  };

  const planIssue = (node: TreeNode): IssuePlan => {
    const columns: IssuePlan['columns'] = [];
    for (const child of node.children) {
      if (child.item.kind !== 'option') continue;
      const flow = flowOf([child.item, ...collectCards(child.children)]);
      if (flow.length > 0) columns.push({ flow, bracketed: !child.item.pos });
    }
    return { item: node.item, columns, shelf: flowOf(collectCards(node.children.filter((n: TreeNode) => n.item.kind !== 'option'))) };
  };

  const placeIssue = (plan: IssuePlan, frameId: string, x: number, y: number, w: number): number => {
    const { id, optionMode } = plan.item;
    const header = { x, y, w, h: snap(measure(id, 'issue', w)) };
    const colsTop = bottom(header) + BRACKET_BAND;
    let colsBottom = colsTop + MIN_COLUMN_AREA_H;
    const xs: number[] = [];
    plan.columns.forEach((column, k) => {
      const cx = x + ISSUE_PAD + k * COL_PITCH;
      let cy = colsTop;
      for (const item of column.flow) cy += put(item, cx, cy) + (item.kind === 'option' ? OPTION_GAP : STACK_GAP);
      colsBottom = Math.max(colsBottom, cy);
      if (column.bracketed) xs.push(cx + CARD_W / 2);
    });
    const shelfBottom = putGrid(plan.shelf, x + ISSUE_PAD, colsBottom);
    const footer = { x, y: shelfBottom + FOOTER_GAP, w, h: snap(clean(options.footer?.(id, w))) };
    const bracket = optionMode !== '' && xs.length >= 2 ? { mode: optionMode, y: colsTop - BRACKET_RISE, xs } : null;
    issues.push({ id, frameId, x, y, w, h: bottom(footer) - y, header, colsTop, bracket, footer });
    return bottom(footer);
  };

  /** Lays out one frame at `x`; returns the x for the next frame. An `optional` frame with no flow content is omitted. */
  const placeFrame = (id: string, nodes: TreeNode[], x: number, optional: boolean): number => {
    const plans = nodes.filter((n) => n.item.kind === 'issue').map(planIssue);
    const loose = flowOf(collectCards(nodes));
    if (optional && plans.length + loose.length === 0) return x;
    const cols = Math.max(MIN_COLUMNS, ...plans.map((p) => p.columns.length));
    const issueW = cols * COL_PITCH - COL_GAP + 2 * ISSUE_PAD;
    const w = issueW + 2 * TOPIC_PAD;
    let y = TOPIC_PAD;
    for (const plan of plans) y = placeIssue(plan, id, x + TOPIC_PAD, y, issueW) + ISSUE_GAP;
    y = putGrid(loose, x + TOPIC_PAD + ISSUE_PAD, y);
    frames.push({ id, x, y: 0, w, h: y + TOPIC_PAD, header: { x, y: -TOPIC_HEADER_H, w, h: TOPIC_HEADER_H } });
    return x + w + TOPIC_GAP;
  };

  let x = 0;
  for (const topic of view.topics) x = placeFrame(topic.item.id, topic.children, x, false);
  // "未分類" exists only while something flows into it (pinned-only stickies float freely).
  placeFrame(UNASSIGNED_ID, view.unassigned, x, true);

  for (const item of pinned) {
    const pos = item.pos as Point;
    cards.set(item.id, { x: pos.x, y: pos.y, w: CARD_W, h: measure(item.id, item.kind, CARD_W), pinned: true });
  }

  const headroom = frames.map((f) => ({ x: f.x, y: f.y - ARC_HEADROOM, w: f.w, h: ARC_HEADROOM }));
  const bounds = unionRects([...frames, ...headroom, ...cards.values()]) ?? { x: 0, y: 0, w: EMPTY_W, h: EMPTY_H };
  return { frames, issues, cards, bounds };
}
