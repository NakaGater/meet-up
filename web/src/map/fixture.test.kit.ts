/**
 * Test kit for the map engine (not a test file, not mutated): hand-built BoardView fixtures,
 * a seeded PRNG and tiny SVG-path helpers, so the engine tests do not depend on core/view's implementation.
 */
import type { BoardItem, ItemKind } from '../../../src/core/types.js';
import type { BoardView, TreeNode } from '../../../src/core/view.js';
import type { Point, Rect, SizeLookup } from './layout.js';

export function makeItem(partial: Partial<BoardItem> & { id: string; kind: ItemKind }): BoardItem {
  return {
    text: `item ${partial.id}`,
    detail: '',
    status: '',
    owner: '',
    due: '',
    parentId: '',
    optionMode: '',
    axis: '',
    chosen: [],
    rationale: '',
    rejectedReason: '',
    speaker: '',
    plannedMinutes: 0,
    from: '',
    to: '',
    linkType: '',
    evidence: [],
    confidence: 'high',
    confirmedBy: '',
    rejectedEvidence: [],
    reconsider: '',
    revisits: 0,
    activeSeconds: 0,
    activeSince: '',
    pos: null,
    reactions: {},
    origin: 'ai',
    lockedFields: [],
    deleted: false,
    version: 1,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    updatedBy: 'AI',
    order: 0,
    ...partial,
  };
}

/** Minimal stand-in for core/view's buildView: tree by parentId, in the order given. */
export function makeView(items: BoardItem[]): BoardView {
  const ordered = items.map((item, index) => ({ ...item, order: index + 1 }));
  const byId = new Map(ordered.map((item) => [item.id, item]));
  const nodes = new Map<string, TreeNode>(ordered.map((item) => [item.id, { item, children: [] }]));
  const topics: TreeNode[] = [];
  const unassigned: TreeNode[] = [];
  const links: BoardItem[] = [];
  for (const item of ordered) {
    const node = nodes.get(item.id) as TreeNode;
    if (item.kind === 'link') links.push(item);
    else if (item.parentId !== '') (nodes.get(item.parentId) as TreeNode).children.push(node);
    else if (item.kind === 'topic') topics.push(node);
    else unassigned.push(node);
  }
  return { topics, unassigned, links, byId };
}

/** Compact item constructors: `t('t1')`, `c('option', 'o1', 'i1')`, `link('l1', 'supports', 'a', 'b')`. */
export const t = (id: string): BoardItem => makeItem({ id, kind: 'topic' });
export const c = (kind: ItemKind, id: string, parentId = '', extra: Partial<BoardItem> = {}): BoardItem =>
  makeItem({ id, kind, parentId, ...extra });
export const link = (id: string, linkType: BoardItem['linkType'], from: string, to: string): BoardItem =>
  makeItem({ id, kind: 'link', linkType, from, to, text: '' });

/** Every card measures `height` unless listed in `overrides`. */
export function fixedSizes(height: number, overrides: Record<string, number> = {}): SizeLookup {
  return (id) => (Object.hasOwn(overrides, id) ? (overrides[id] as number) : height);
}

/** mulberry32: small deterministic PRNG for property-style tests. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const LOOSE: ItemKind[] = ['fact', 'risk', 'open_question', 'action_item', 'parking', 'note'];

/** A random but rule-conforming board: topics → issues → options → pro/con, plus loose cards and unassigned ones. */
export function randomBoard(seed: number, pinRatio = 0): { items: BoardItem[]; sizes: SizeLookup } {
  const rnd = prng(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(rnd() * (hi - lo + 1));
  const items: BoardItem[] = [];
  const heights = new Map<string, number>();
  let n = 0;
  const add = (kind: ItemKind, parentId: string, extra: Partial<BoardItem> = {}): string => {
    const id = `x${++n}`;
    const pinned = kind !== 'topic' && kind !== 'issue' && rnd() < pinRatio;
    items.push(c(kind, id, parentId, { ...extra, pos: pinned ? { x: int(-400, 2400), y: int(-400, 1600) } : null }));
    heights.set(id, int(20, 180));
    return id;
  };
  const issue = (parent: string): void => {
    const id = add('issue', parent, { optionMode: (['xor', 'any', ''] as const)[int(0, 2)] });
    for (let o = int(0, 5); o > 0; o--) {
      const oid = add('option', id);
      for (let a = int(0, 4); a > 0; a--) add(rnd() < 0.5 ? 'pro' : 'con', oid);
    }
    for (let a = int(0, 3); a > 0; a--) add((['pro', 'con', 'fact', 'risk'] as const)[int(0, 3)] as ItemKind, id);
  };
  const loose = (parent: string): void => {
    for (let k = int(0, 7); k > 0; k--) add(LOOSE[int(0, LOOSE.length - 1)] as ItemKind, parent);
  };
  for (let k = int(0, 4); k > 0; k--) {
    const id = add('topic', '');
    for (let i = int(0, 3); i > 0; i--) issue(id);
    loose(id);
  }
  for (let i = int(0, 1); i > 0; i--) issue('');
  loose('');
  return { items, sizes: (id) => heights.get(id) as number };
}

export const overlaps = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
export const inside = (inner: Rect, outer: Rect): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
export const strictlyInside = (p: Point, r: Rect): boolean => p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h;

/** All coordinate pairs that appear in an SVG path made of M/L/C/Q commands with absolute "x,y" pairs. */
export function pathPoints(d: string): Point[] {
  return [...d.matchAll(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
}
