// @vitest-environment jsdom
import { act, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { makeItem } from '../../harness.test.kit.js';
import { board, boxOf, card, near, placeOf, showMap, type MapHarness } from './map.test.kit.js';

/** What a change on a big board costs the browser: the DOM changes it makes, as a user's machine would have to apply them. */
function watch(root: Element): { stop(): MutationRecord[] } {
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((batch) => records.push(...batch));
  observer.observe(root, { subtree: true, attributes: true, childList: true, characterData: true, characterDataOldValue: true });
  return {
    stop() {
      records.push(...observer.takeRecords());
      observer.disconnect();
      // writing the words a text already has (the renderer does that for empty text) changes nothing for anyone
      return records.filter((record) => record.type !== 'characterData' || record.oldValue !== record.target.nodeValue);
    },
  };
}

const note = (n: number, over: Partial<BoardItem> = {}): BoardItem => makeItem({ id: `i9${String(n).padStart(2, '0')}`, kind: 'note', text: `メモ${n}`, parentId: 'i101', order: 100 + n, origin: 'human', ...over });
const notes = (count: number): BoardItem[] => Array.from({ length: count }, (_, index) => note(index + 1));
const NOTE = (n: number): string => `メモ：メモ${n}`;
/** Another participant moves a card (a move does not make a new version of it). */
const peerMoves = async (h: MapHarness, item: BoardItem, pos: { x: number; y: number }): Promise<void> => {
  h.backend.change([{ ...item, pos }], undefined, '田中');
  await h.tick();
};
const inSvg = (target: Node): boolean => target instanceof SVGElement || (target.parentElement?.closest('svg') ?? null) !== null;

describe('MapView: a move redraws only what it moves', () => {
  it('touches nothing but the box of the card that was moved by someone else (cards, relations and frames stay as they are)', async () => {
    const pinned = note(1, { pos: { x: 40, y: 700 } });
    const h = await showMap([...board(), pinned, ...notes(3).slice(1)]);
    const cardsBefore = screen.getAllByRole('article');
    const relations = screen.getAllByRole('button', { name: /^(対立|支持|ブロック|派生|応答)：/ });
    const box = boxOf(NOTE(1));
    expect(placeOf(box)).toEqual({ x: 40, y: 700, k: 1 });
    const seen = watch(h.region);
    await peerMoves(h, pinned, { x: 300, y: 760 });
    const records = seen.stop();
    expect(placeOf(box)).toEqual({ x: 300, y: 760, k: 1 });
    // nothing else was rewritten: every change is to the style of that one box, or to the minimap and the peers' layer
    expect(records.filter((record) => record.target !== box && !inSvg(record.target))).toEqual([]);
    expect(records.filter((record) => record.target === box).every((record) => record.attributeName === 'style')).toBe(true);
    // no card was replaced, and no relation was touched
    const cardsAfter = screen.getAllByRole('article');
    expect(cardsAfter).toHaveLength(cardsBefore.length);
    cardsBefore.forEach((element, index) => expect(cardsAfter[index]).toBe(element));
    expect(records.filter((record) => relations.some((relation) => relation.contains(record.target) && !relation.getAttribute('aria-label')?.includes('メモ')))).toEqual([]);
  });

  it('redraws the relations of the card that moved, and only those', async () => {
    const pinned = note(1, { pos: { x: 40, y: 700 } });
    const other = note(2, { pos: { x: 600, y: 700 } });
    const linked = [makeItem({ id: 'i950', kind: 'link', linkType: 'supports', from: 'i901', to: 'i302', order: 200 }), makeItem({ id: 'i951', kind: 'link', linkType: 'blocks', from: 'i902', to: 'i302', order: 201 })];
    const h = await showMap([...board(), pinned, other, ...linked]);
    const mine = screen.getByRole('button', { name: '支持：メモ1 → 段階リリース' });
    const theirs = screen.getByRole('button', { name: 'ブロック：メモ2 → 段階リリース' });
    const seen = watch(h.region);
    await peerMoves(h, pinned, { x: 300, y: 900 });
    const records = seen.stop();
    expect(records.some((record) => mine.contains(record.target))).toBe(true);
    expect(records.filter((record) => theirs.contains(record.target))).toEqual([]);
    expect(screen.getByRole('button', { name: '支持：メモ1 → 段階リリース' })).toBe(mine);
  });
});

describe('MapView: a card that is moved sideways or up and down only', () => {
  it.each([
    ['sideways', { x: 500, y: 700 }],
    ['up and down', { x: 40, y: 900 }],
  ])('is put where it was moved (%s)', async (_, to) => {
    const pinned = note(1, { pos: { x: 40, y: 700 } });
    const h = await showMap([...board(), pinned]);
    await peerMoves(h, pinned, to);
    expect(placeOf(boxOf(NOTE(1)))).toEqual({ ...to, k: 1 });
  });
});

describe('MapView: a column that closes up does not glide', () => {
  const still = (name: string): string | null => boxOf(name).getAttribute('data-still');

  it('snaps when a pin moves many cards at once, and glides again when a few move', async () => {
    const h = await showMap([...board(), ...notes(24), note(25, { pos: { x: 3000, y: 0 } })]);
    await peerMoves(h, note(25, { pos: { x: 3000, y: 0 } }), { x: 3040, y: 20 });
    expect(still(NOTE(24))).toBe('false');
    // card 1 leaves the grid: every one after it moves up one place
    await peerMoves(h, note(1), { x: 2000, y: 0 });
        expect(still(NOTE(24))).toBe('true');
    expect(still(NOTE(2))).toBe('true');
    // now only the card itself moves again
    await peerMoves(h, note(1, { pos: { x: 2000, y: 0 } }), { x: 2100, y: 40 });
    expect(still(NOTE(24))).toBe('false');
    expect(still(NOTE(1))).toBe('false');
  });

  it('still glides when exactly as many cards move as a column of twelve', async () => {
    const h = await showMap([...board(), ...notes(12)]);
    await peerMoves(h, note(1), { x: 2000, y: 0 });
    expect(still(NOTE(12))).toBe('false');
  });

  it('snaps for one card more than that', async () => {
    const h = await showMap([...board(), ...notes(13)]);
    await peerMoves(h, note(1), { x: 2000, y: 0 });
    expect(still(NOTE(13))).toBe('true');
  });

  it('keeps gliding for a handful of cards', async () => {
    const h = await showMap([...board(), ...notes(5)]);
    await peerMoves(h, note(1), { x: 2000, y: 0 });
    expect(still(NOTE(5))).toBe('false');
    expect(still(NOTE(2))).toBe('false');
  });
});

describe('MapView: what is far off screen waits until it is near', () => {
  const zoomedIn = async (): Promise<{ h: MapHarness; far: BoardItem }> => {
    const far = note(1, { pos: { x: 6000, y: 0 } });
    const h = await showMap([...board(), far], { meeting: { status: 'ended' } });
    await act(async () => void h.region.focus());
    h.region.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
    await h.tick();
    return { h, far };
  };

  it('does not touch a card the screen is nowhere near when someone moves it, and puts it in place when it is brought into view', async () => {
    const { h, far } = await zoomedIn();
    expect(h.camera().k).toBe(1);
    const box = boxOf(NOTE(1));
    const seen = watch(box);
    await peerMoves(h, far, { x: 6500, y: 300 });
    expect(seen.stop()).toEqual([]);
    await act(async () => h.store.select([far.id]));
    await h.tick();
    expect(placeOf(boxOf(NOTE(1)))).toEqual({ x: 6500, y: 300, k: 1 });
    expect(h.camera()).not.toEqual(near({ x: 0, y: 0, k: 1 }));
  });

  it('still lists every relation by name, drawn or not', async () => {
    const { h } = await zoomedIn();
    expect(h.camera().k).toBe(1);
    expect(screen.getAllByRole('button', { name: /^(対立|支持|ブロック|派生|応答)：/ })).toHaveLength(5);
    expect(card('選択肢：段階リリース')).toBeTruthy();
  });
});

describe('MapView: relations that nobody can see are not drawn', () => {
  const OPPOSES = /^対立：/;
  const leads = () => screen.getByRole('button', { name: /^派生：/ });
  const bolt = () => screen.queryAllByRole('img', { name: '対立の印' });

  it('does not draw a new relation inside a topic when zoomed so far out that nothing else shows, and draws it when zoomed in', async () => {
    const h = await showMap(board(), { meeting: { status: 'ended' } });
    for (let i = 0; i < 2; i++) await h.user.click(screen.getByRole('button', { name: '縮小' }));
    expect(h.region.getAttribute('data-lod')).toBe('plate');
    expect(bolt()).toHaveLength(1);
    h.backend.change([makeItem({ id: 'i960', kind: 'link', linkType: 'opposes', from: 'i601', to: 'i402', order: 300 })], undefined, '田中');
    await h.tick();
    // the relation is there to be asked for by name, but nothing of it is drawn
    expect(screen.getAllByRole('button', { name: OPPOSES })).toHaveLength(2);
    expect(bolt()).toHaveLength(1);
    expect(leads().textContent).toBe('派生');
    await h.user.click(screen.getByRole('button', { name: '拡大' }));
    await h.user.click(screen.getByRole('button', { name: '拡大' }));
    expect(bolt()).toHaveLength(2);
  });

  it('draws a relation between cards far from the screen only once the screen is brought near, or the relation is opened', async () => {
    const a = note(1, { pos: { x: 6000, y: 0 } }), b = note(2, { pos: { x: 6400, y: 0 } });
    const apart = makeItem({ id: 'i970', kind: 'link', linkType: 'opposes', from: a.id, to: b.id, order: 300 });
    const h = await showMap([...board(), a, b, apart], { meeting: { status: 'ended' } });
    await act(async () => void h.region.focus());
    h.region.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
    await h.tick();
    expect(h.camera().k).toBe(1);
    const relation = screen.getByRole('button', { name: '対立：メモ1 ⇄ メモ2' });
    expect(bolt()).toHaveLength(1);
    expect(relation.textContent).toBe('');
    await h.user.click(relation);
    expect(screen.getByRole('button', { name: '対立：メモ1 ⇄ メモ2' }).textContent).toBe('対立');
    expect(screen.getAllByRole('button', { name: OPPOSES })).toHaveLength(2);
    await act(async () => h.store.select([a.id]));
    await h.tick();
    expect(screen.getByRole('button', { name: '対立：メモ1 ⇄ メモ2' }).textContent).toBe('対立');
  });
});
