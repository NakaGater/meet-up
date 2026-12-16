import { describe, expect, it } from 'vitest';
import { buildView } from '../../../../src/core/view.js';
import { makeItem } from '../../fakeBackend.kit.js';
import { FOLLOW_QUIET_MS } from '../../map/follow.js';
import { layoutBoard, type Layout, type Rect } from '../../map/layout.js';
import { fit, focusOn, visibleRect, WHEEL_LINE_PX } from '../../map/viewport.js';
import { barAnchor, changedCards, contains, followCamera, gridStyle, liveCamera, movedCount, movedOnly, nearbyRect, placeCards, POP_INSET_X, POP_ROOM, popAnchor, rectOf, revealCamera, wheelInput, worldTransform, ZOOM_WHEEL_CAP } from './camera.js';

const items = [
  makeItem({ id: 't1', kind: 'topic', status: 'active', order: 1 }),
  makeItem({ id: 'q1', kind: 'issue', parentId: 't1', order: 2 }),
  makeItem({ id: 'a', kind: 'option', parentId: 'q1', order: 3 }),
  makeItem({ id: 'p1', kind: 'pro', parentId: 'a', order: 4 }),
  makeItem({ id: 't2', kind: 'topic', status: 'active', order: 5 }),
  makeItem({ id: 'f2', kind: 'fact', parentId: 't2', order: 6 }),
  makeItem({ id: 't3', kind: 'topic', status: 'done', order: 7 }),
  makeItem({ id: 'f3', kind: 'fact', parentId: 't3', order: 8 }),
];
const view = buildView(items);
const layout = layoutBoard(view, () => 80);
const SIZE = { w: 1000, h: 600 };
const card = (id: string): Rect => layout.cards.get(id) as Rect;
const frame = (id: string): Rect => layout.frames.find((candidate) => candidate.id === id) as Rect;

describe('contains', () => {
  const outer = { x: 0, y: 0, w: 100, h: 100 };
  it('is true for a rectangle inside, edges touching included', () => {
    expect(contains(outer, { x: 10, y: 10, w: 20, h: 20 })).toBe(true);
    expect(contains(outer, outer)).toBe(true);
  });
  it.each([
    [{ x: -1, y: 10, w: 20, h: 20 }],
    [{ x: 10, y: -1, w: 20, h: 20 }],
    [{ x: 81, y: 10, w: 20, h: 20 }],
    [{ x: 10, y: 81, w: 20, h: 20 }],
  ])('is false when a side sticks out (%j)', (inner) => expect(contains(outer, inner)).toBe(false));
});

describe('rectOf', () => {
  it('finds a card, an issue frame and a topic frame', () => {
    expect(rectOf(layout, 'p1')).toBe(layout.cards.get('p1'));
    expect(rectOf(layout, 'q1')).toBe(layout.issues[0]);
    expect(rectOf(layout, 't2')).toBe(layout.frames[1]);
  });
  it('is undefined for anything else', () => expect(rectOf(layout, 'nope')).toBeUndefined());
});

describe('placeCards', () => {
  it('returns the layout itself when nothing is displaced', () => expect(placeCards(layout, new Map())).toBe(layout));
  it('shows the given cards at their positions, pinned, without touching the rest', () => {
    const next = placeCards(layout, new Map([['p1', { x: 500, y: -70 }], ['unknown', { x: 1, y: 1 }]]));
    expect(next.cards.get('p1')).toEqual({ ...card('p1'), x: 500, y: -70, pinned: true });
    expect(next.cards.get('a')).toBe(layout.cards.get('a'));
    expect(next.cards.has('unknown')).toBe(false);
    expect(next.frames).toBe(layout.frames);
    expect(layout.cards.get('p1')?.pinned).toBe(false);
  });
});

describe('gridStyle', () => {
  it('moves the dots with the camera', () => expect(gridStyle({ x: 12, y: -7, k: 1 })).toEqual({ backgroundSize: '24px 24px', backgroundPosition: '12px -7px' }));
  it('scales the dots with the zoom down to 80%', () => expect(gridStyle({ x: 0, y: 0, k: 0.8 }).backgroundSize).toBe(`${24 * 0.8}px ${24 * 0.8}px`));
  it('shows every second dot below 80% and every fourth below 40%', () => {
    expect(gridStyle({ x: 0, y: 0, k: 0.5 }).backgroundSize).toBe('24px 24px');
    expect(gridStyle({ x: 0, y: 0, k: 0.4 }).backgroundSize).toBe(`${24 * 0.4 * 2}px ${24 * 0.4 * 2}px`);
    expect(gridStyle({ x: 0, y: 0, k: 0.25 }).backgroundSize).toBe('24px 24px');
  });
});

describe('worldTransform', () => {
  it('is the CSS transform of the camera', () => expect(worldTransform({ x: 3, y: -4, k: 0.5 })).toBe('translate(3px,-4px) scale(0.5)'));
});

describe('liveCamera', () => {
  it('shows the last active topic with room for its title, never closer than 92%', () => {
    const f = frame('t2');
    expect(liveCamera(view, layout, SIZE)).toEqual(fit({ x: f.x - 24, y: f.y - 150, w: f.w + 48, h: Math.max(f.h + 174, 520) }, SIZE, 28, 0.92));
  });
  it('gives a tall topic the room it needs', () => {
    const tall = layoutBoard(view, () => 400);
    const f = tall.frames[1] as Rect;
    expect(f.h + 174).toBeGreaterThan(520);
    expect(liveCamera(view, tall, SIZE)).toEqual(fit({ x: f.x - 24, y: f.y - 150, w: f.w + 48, h: f.h + 174 }, SIZE, 28, 0.92));
  });
  it('falls back to the last topic when none is active', () => {
    const calm = buildView(items.map((item) => ({ ...item, status: item.kind === 'topic' ? ('done' as const) : item.status })));
    const f = frame('t3');
    expect(liveCamera(calm, layout, SIZE)).toEqual(fit({ x: f.x - 24, y: f.y - 150, w: f.w + 48, h: 520 }, SIZE, 28, 0.92));
  });
  it('shows the whole board when there is no topic', () => {
    const loose = buildView([makeItem({ id: 'n', kind: 'note' })]);
    const flat = layoutBoard(loose, () => 80);
    expect(liveCamera(loose, flat, SIZE)).toEqual(fit(flat.bounds, SIZE));
  });
});

describe('revealCamera', () => {
  const vp = { x: 0, y: 0, k: 1 };
  it('stays when the card is completely visible', () => {
    const rect = card('p1');
    expect(contains(visibleRect(vp, SIZE), rect)).toBe(true);
    expect(revealCamera(vp, layout, 'p1', SIZE)).toBeUndefined();
  });
  it('centres a card that is not completely visible, at a readable zoom', () => {
    const far = { x: -5000, y: 0, k: 0.3 };
    expect(revealCamera(far, layout, 'p1', SIZE)).toEqual(focusOn(far, card('p1'), SIZE));
  });
  it('fits a frame with a margin around it', () => {
    const f = frame('t3');
    expect(revealCamera(vp, layout, 't3', SIZE)).toEqual(fit({ x: f.x - 60, y: f.y - 60, w: f.w + 120, h: f.h + 120 }, SIZE));
  });
  it('stays for something that is not on the map', () => expect(revealCamera(vp, layout, 'nope', SIZE)).toBeUndefined());
});

describe('followCamera', () => {
  const state = { vp: { x: 0, y: 0, k: 1 }, size: SIZE, busy: false, lastManualAt: undefined, now: 100000 };
  it('stays when the changed cards are comfortably on screen', () => expect(followCamera(layout, ['p1'], state)).toBeUndefined());
  it('stays when nothing that changed is on the map', () => expect(followCamera(layout, ['nope'], state)).toBeUndefined());
  it('pans, keeping the zoom, to a card off screen', () => {
    const next = followCamera(layout, ['f3'], state);
    expect(next?.k).toBe(1);
    expect(contains(visibleRect(next as typeof state.vp, SIZE), card('f3'))).toBe(true);
    expect(next?.x).toBeLessThan(0);
  });
  it('fits the changed cards when they do not fit at the current zoom', () => {
    const next = followCamera(layout, ['p1', 'f3', 'nope'], state);
    const a = card('p1');
    const b = card('f3');
    expect(next).toEqual(fit({ x: a.x, y: Math.min(a.y, b.y), w: b.x + b.w - a.x, h: Math.max(a.y + a.h, b.y + b.h) - Math.min(a.y, b.y) }, SIZE));
  });
  it('follows a frame that changed', () => expect(followCamera(layout, ['t3'], state)).toBeDefined());
  it('leaves the canvas alone while the user is busy or has just moved it', () => {
    expect(followCamera(layout, ['f3'], { ...state, busy: true })).toBeUndefined();
    expect(followCamera(layout, ['f3'], { ...state, lastManualAt: state.now - FOLLOW_QUIET_MS + 1 })).toBeUndefined();
    expect(followCamera(layout, ['f3'], { ...state, lastManualAt: state.now - FOLLOW_QUIET_MS })).toBeDefined();
  });
});

describe('barAnchor', () => {
  const at = (vp: { x: number; y: number; k: number }, ids: string[], shown: Layout = layout) => barAnchor(vp, shown, ids, SIZE);
  it('sits above the middle of the selection', () => {
    const a = card('a');
    expect(at({ x: 200, y: 300, k: 0.5 }, ['a'])).toEqual({ x: 200 + (a.x + a.w / 2) * 0.5, y: 300 + a.y * 0.5 - 12 });
  });
  it('spans several selected things', () => {
    const a = card('a');
    const p = card('p1');
    expect(at({ x: 300, y: 200, k: 1 }, ['p1', 'a', 'nope'])).toEqual({ x: 300 + a.x + a.w / 2, y: 200 + Math.min(a.y, p.y) - 12 });
  });
  it('stays inside the canvas', () => {
    expect(at({ x: -5000, y: -5000, k: 1 }, ['a'])).toEqual({ x: 150, y: 52 });
    expect(at({ x: 5000, y: 0, k: 1 }, ['a'])?.x).toBe(850);
  });
  it('is nowhere when nothing selected is on the map', () => expect(at({ x: 0, y: 0, k: 1 }, ['nope'])).toBeUndefined());
});

describe('changedCards', () => {
  const before = new Map(items.map((item) => [item.id, item]));
  const change = (extra: object) => changedCards(before, [...items.slice(0, 3), { ...(items[3] as (typeof items)[number]), ...extra }], '田中');
  it('reports nothing when nothing changed', () => expect(changedCards(before, items, '田中').size).toBe(0));
  it('reports a card someone else rewrote', () => expect([...change({ version: 2, updatedBy: 'AI' })]).toEqual([['p1', 'changed']]));
  it('reports a card someone else added', () => {
    const added = makeItem({ id: 'new', kind: 'con', updatedBy: '佐藤' });
    expect([...changedCards(before, [...items, added], '田中')]).toEqual([['new', 'new']]);
  });
  it('does not report my own edits', () => expect(change({ version: 2, updatedBy: '田中' }).size).toBe(0));
  it('does not report moves and stamps, which keep the version', () => expect(change({ pos: { x: 1, y: 2 }, reactions: { like: ['佐藤'] } }).size).toBe(0));
  it('does not report removed cards and relations', () => {
    expect(change({ version: 2, deleted: true }).size).toBe(0);
    const link = makeItem({ id: 'l', kind: 'link', linkType: 'leads', from: 'a', to: 'p1' });
    expect(changedCards(before, [...items, link], '田中').size).toBe(0);
  });
});

describe('wheelInput', () => {
  const at = { x: 7, y: 9 };
  const plain = { deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false };

  it('passes a plain wheel through in px, at the pointer', () => {
    expect(wheelInput({ ...plain, deltaX: -200, deltaY: 300 }, at)).toEqual({ ...plain, deltaX: -200, deltaY: 300, x: 7, y: 9 });
    expect(wheelInput({ ...plain, deltaX: 1, deltaY: 3, deltaMode: 1 }, at)).toEqual({ ...plain, deltaX: WHEEL_LINE_PX, deltaY: 3 * WHEEL_LINE_PX, x: 7, y: 9 });
  });

  it('caps a zoom step in both directions, with ctrl or ⌘, and leaves small steps alone', () => {
    expect(wheelInput({ ...plain, deltaY: 120, ctrlKey: true }, at)).toEqual({ ...plain, deltaY: ZOOM_WHEEL_CAP, ctrlKey: true, x: 7, y: 9 });
    expect(wheelInput({ ...plain, deltaY: -120, metaKey: true }, at)).toEqual({ ...plain, deltaY: -ZOOM_WHEEL_CAP, metaKey: true, x: 7, y: 9 });
    expect(wheelInput({ ...plain, deltaY: 3, deltaMode: 1, ctrlKey: true }, at).deltaY).toBe(ZOOM_WHEEL_CAP);
    expect(wheelInput({ ...plain, deltaY: -4, ctrlKey: true }, at).deltaY).toBe(-4);
    expect(wheelInput({ ...plain, deltaY: 4, metaKey: true }, at).deltaY).toBe(4);
    expect(wheelInput({ ...plain, deltaX: 90, deltaY: 4, metaKey: true }, at).deltaX).toBe(90);
  });
});

describe('popAnchor', () => {
  const size = { w: 1000, h: 600 };

  it('leaves a point in the middle where it is, opening downwards', () => {
    expect(popAnchor({ x: 500, y: 100 }, size)).toEqual({ at: { x: 500, y: 100 }, up: false });
    expect(popAnchor({ x: POP_INSET_X, y: 600 - POP_ROOM }, size)).toEqual({ at: { x: POP_INSET_X, y: 600 - POP_ROOM }, up: false });
    expect(popAnchor({ x: 1000 - POP_INSET_X, y: 0 }, size).at.x).toBe(1000 - POP_INSET_X);
  });

  it('keeps the popover inside the canvas sideways', () => {
    expect(popAnchor({ x: 3, y: 100 }, size).at).toEqual({ x: POP_INSET_X, y: 100 });
    expect(popAnchor({ x: 990, y: 100 }, size).at).toEqual({ x: 1000 - POP_INSET_X, y: 100 });
    expect(popAnchor({ x: 100, y: 100 }, { w: 200, h: 600 }).at.x).toBe(POP_INSET_X);
  });

  it('opens upwards when there is not enough room below', () => {
    expect(popAnchor({ x: 500, y: 600 - POP_ROOM + 1 }, size).up).toBe(true);
  });
});

describe('nearbyRect', () => {
  it('has no limit until the canvas has a size', () => {
    expect(nearbyRect({ x: 0, y: 0, k: 1 }, { w: 0, h: 600 })).toBeUndefined();
    expect(nearbyRect({ x: 0, y: 0, k: 1 }, { w: 1000, h: 0 })).toBeUndefined();
  });
  it.each([
    [{ x: 0, y: 0, k: 1 }],
    [{ x: -3000, y: 450, k: 0.5 }],
    [{ x: 120, y: -80, k: 2.5 }],
  ])('surrounds the screen evenly, by more than a card, at any camera (%j)', (vp) => {
    const area = nearbyRect(vp, SIZE) as Rect;
    const seen = visibleRect(vp, SIZE);
    expect(contains(area, seen)).toBe(true);
    const around = [seen.x - area.x, seen.y - area.y, area.x + area.w - (seen.x + seen.w), area.y + area.h - (seen.y + seen.h)];
    expect(around[0]).toBeCloseTo(around[2] as number, 6);
    expect(around[1]).toBeCloseTo(around[3] as number, 6);
    // a whole card (224 px wide, 80 high) just beyond the screen's edge is still near, one a screen away is not
    expect(around[0]).toBeGreaterThan(224 / vp.k);
    expect(around[1]).toBeGreaterThan(80 / vp.k);
    expect(around[0]).toBeLessThan(2 * seen.w);
    expect(around[1]).toBeLessThan(2 * seen.h);
  });
});

describe('movedCount', () => {
  const at = (...points: Array<[string, number, number]>): Map<string, { x: number; y: number }> => new Map(points.map(([id, x, y]) => [id, { x, y }]));
  it('counts the cards that stand somewhere else, in either coordinate', () => {
    expect(movedCount(at(['a', 0, 0], ['b', 5, 5], ['c', 1, 1], ['d', 2, 2]), at(['a', 0, 0], ['b', 6, 5], ['c', 1, 2], ['d', 2, 2]))).toBe(2);
  });
  it('does not count cards that are new or gone, nor the same board again', () => {
    expect(movedCount(at(['a', 0, 0], ['b', 1, 1]), at(['a', 0, 0], ['n', 9, 9]))).toBe(0);
    expect(movedCount(at(), at(['a', 1, 1]))).toBe(0);
    expect(movedCount(at(['a', 1, 1]), at())).toBe(0);
  });
});

describe('movedOnly', () => {
  const pinned = makeItem({ id: 'n1', kind: 'note', text: 'メモ', evidence: ['s1', 's2'], reactions: { like: ['田中'] }, pos: { x: 1, y: 2 } });
  /** What the server sends again: equal in every way, but not one object shared with the other. */
  const copy = (over: object = {}) => ({ ...structuredClone(pinned), ...over });
  it('is true for the same card at another place, however the data was copied', () => {
    expect(movedOnly(pinned, copy())).toBe(true);
    expect(movedOnly(pinned, copy({ pos: { x: 900, y: -40 } }))).toBe(true);
    expect(movedOnly(pinned, pinned)).toBe(true);
  });
  it('is false as soon as anything the card shows differs', () => {
    expect(movedOnly(pinned, copy({ text: 'メモ！' }))).toBe(false);
    expect(movedOnly(pinned, copy({ evidence: ['s1'] }))).toBe(false);
    expect(movedOnly(pinned, copy({ evidence: ['s2', 's1'] }))).toBe(false);
    expect(movedOnly(pinned, copy({ reactions: { like: ['田中', '鈴木'] } }))).toBe(false);
    expect(movedOnly(pinned, copy({ reactions: {} }))).toBe(false);
    expect(movedOnly(pinned, copy({ reactions: [] }))).toBe(false);
    expect(movedOnly(pinned, copy({ version: 2 }))).toBe(false);
  });
  it('is false when the card gets pinned or let go, because the toolbar offers to unpin only a pinned card', () => {
    expect(movedOnly(pinned, copy({ pos: null }))).toBe(false);
    expect(movedOnly(copy({ pos: null }), pinned)).toBe(false);
    expect(movedOnly(copy({ pos: null }), copy({ pos: null }))).toBe(true);
  });
  it('tells a number, nothing and an empty list or record apart, whichever side holds which', () => {
    const holding = (value: unknown) => copy({ version: value }) as never;
    const kinds = [3, null, {}, [], 'x'];
    for (const [i, a] of kinds.entries()) {
      for (const [j, b] of kinds.entries()) expect(movedOnly(holding(a), holding(b))).toBe(i === j);
    }
  });
  it('is false for a card with a field more or less', () => {
    const { text: _text, ...without } = copy();
    expect(movedOnly(pinned, without as never)).toBe(false);
    expect(movedOnly(without as never, pinned)).toBe(false);
  });
});
