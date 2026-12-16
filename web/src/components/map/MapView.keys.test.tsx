// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { navigate } from '../../map/selection.js';
import { fit, focusOn, zoomStep, zoomTo } from '../../map/viewport.js';
import { board, boxOf, card, inside, near, placeOf, showMap, SIZE, type MapHarness } from './map.test.kit.js';
import { NUDGE, PAN_STEP } from './MapView.js';

const selected = (h: MapHarness): string[] => h.store.getState().selection;
const full = async (): Promise<MapHarness> => {
  const h = await showMap(board());
  await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
  h.region.focus();
  return h;
};
/** Fires a keydown on the canvas (or `target`); true when the map let the browser act on it too. */
const key = (h: MapHarness, name: string, init: object = {}, target: Element = h.region): boolean => fireEvent.keyDown(target, { key: name, ...init });
const follow = (): string | null => screen.getByRole('button', { name: 'ライブ追従' }).getAttribute('aria-pressed');

describe('MapView: keyboard', () => {
  it.each([
    ['ArrowRight', 'right'],
    ['ArrowLeft', 'left'],
    ['ArrowUp', 'up'],
    ['ArrowDown', 'down'],
  ] as const)('moves the selection and the focus to the nearest card with %s', async (name, direction) => {
    const h = await full();
    h.store.select(['i402']);
    await h.tick();
    const next = navigate(h.layout(), 'i402', direction);
    expect(key(h, name)).toBe(false);
    await h.tick();
    expect(next).not.toBeUndefined();
    expect(selected(h)).toEqual([next]);
    expect((document.activeElement as HTMLElement).dataset.id).toBe(next);
    expect(screen.getAllByRole('article')).toContain(document.activeElement);
    expect(h.ops()).toEqual([]);
  });

  it('stays on the last card in a direction', async () => {
    const h = await full();
    h.store.select(['i701']);
    await h.tick();
    expect(navigate(h.layout(), 'i701', 'up')).toBeUndefined();
    key(h, 'ArrowUp');
    expect(selected(h)).toEqual(['i701']);
    expect(document.activeElement).toBe(h.region);
  });

  it('brings a card the arrows reach off screen into view', async () => {
    const h = await full();
    h.store.select(['i302']);
    await h.tick();
    let last = 'i302';
    for (let step = 0; step < 6; step++) {
      key(h, 'ArrowRight');
      await h.tick();
      last = selected(h)[0] as string;
    }
    const rect = h.rect(last);
    const vp = h.camera();
    expect(rect.x * vp.k + vp.x).toBeGreaterThanOrEqual(0);
    expect((rect.x + rect.w) * vp.k + vp.x).toBeLessThanOrEqual(SIZE.w);
    expect(h.region.getAttribute('data-glide')).toBe('true');
  });

  it.each([
    ['ArrowRight', -PAN_STEP, 0],
    ['ArrowLeft', PAN_STEP, 0],
    ['ArrowUp', 0, PAN_STEP],
    ['ArrowDown', 0, -PAN_STEP],
  ] as const)('pans the canvas with %s when nothing is selected', async (name, dx, dy) => {
    const h = await full();
    const before = h.camera();
    expect(key(h, name)).toBe(false);
    await h.tick();
    expect(h.camera()).toEqual(near({ x: before.x + dx, y: before.y + dy, k: 1 }));
    expect(h.region.getAttribute('data-glide')).toBe('true');
  });

  it('nudges the selected cards with shift + arrows and pins them there', async () => {
    const h = await full();
    h.store.select(['i401', 'i201', 'i501']);
    await h.tick();
    const p1 = h.rect('i401');
    const c1 = h.rect('i501');
    key(h, 'ArrowRight', { shiftKey: true });
    expect(placeOf(boxOf('賛成の根拠：露出が大きい'))).toEqual({ x: p1.x + NUDGE, y: p1.y, k: 1 });
    await h.tick();
    expect(h.ops()).toEqual([
      { op: 'move', id: 'i401', pos: { x: p1.x + NUDGE, y: p1.y } },
      { op: 'move', id: 'i501', pos: { x: c1.x + NUDGE, y: c1.y } },
    ]);
    key(h, 'ArrowUp', { shiftKey: true });
    await h.tick();
    expect(h.ops().slice(2)).toEqual([
      { op: 'move', id: 'i401', pos: { x: p1.x + NUDGE, y: p1.y - NUDGE } },
      { op: 'move', id: 'i501', pos: { x: c1.x + NUDGE, y: c1.y - NUDGE } },
    ]);
    expect(selected(h)).toEqual(['i401', 'i201', 'i501']);
  });

  it('does not nudge frames', async () => {
    const h = await full();
    h.store.select(['i201']);
    await h.tick();
    key(h, 'ArrowRight', { shiftKey: true });
    await h.tick();
    expect(h.ops()).toEqual([]);
  });

  it.each([
    ['+', 1],
    ['=', 1],
    [';', 1],
    ['-', -1],
  ] as const)('zooms with %s around the middle', async (name, direction) => {
    const h = await full();
    const before = h.camera();
    key(h, name);
    await h.tick();
    expect(h.camera()).toEqual(near(zoomStep(before, SIZE, direction)));
    expect(h.region.getAttribute('data-glide')).toBe('true');
  });

  it('goes to 100% with 0 and shows everything with 1', async () => {
    const h = await showMap(board());
    const before = h.camera();
    key(h, '0');
    await h.tick();
    expect(h.camera()).toEqual(near(zoomTo(before, { x: SIZE.w / 2, y: SIZE.h / 2 }, 1)));
    expect(follow()).toBe('false');
    key(h, '1');
    await h.tick();
    expect(h.camera()).toEqual(near(fit(h.layout().bounds, SIZE)));
  });

  it('switches live follow with L', async () => {
    const h = await showMap(board());
    key(h, 'L', { shiftKey: true });
    expect(follow()).toBe('false');
    key(h, 'l');
    expect(follow()).toBe('true');
  });

  it('picks tools with V, H, N and C, and the same key again returns to the select tool', async () => {
    const h = await full();
    const pressed = (name: string): string | null => within(screen.getByRole('toolbar', { name: 'マップの道具' })).getByRole('button', { name }).getAttribute('aria-pressed');
    key(h, 'h');
    expect(pressed('手のひら')).toBe('true');
    expect(h.region.getAttribute('data-grab')).toBe('true');
    key(h, 'N');
    expect(pressed('付箋')).toBe('true');
    expect(h.region.getAttribute('data-grab')).toBe('false');
    key(h, 'c');
    expect(pressed('線')).toBe('true');
    key(h, 'c');
    expect(pressed('選択')).toBe('true');
    key(h, 'h');
    key(h, 'v');
    expect(pressed('選択')).toBe('true');
    expect(h.region.getAttribute('data-tool')).toBe('select');
  });

  it('holds the canvas while Space is down', async () => {
    const h = await full();
    expect(h.region.getAttribute('data-grab')).toBe('false');
    expect(key(h, ' ')).toBe(false);
    expect(h.region.getAttribute('data-grab')).toBe('true');
    const rect = h.rect('i601');
    const before = h.camera();
    await h.drag(card('前提・事実：審査は 2 営業日'), inside(rect), inside(rect, 60, 40));
    expect(h.camera()).toEqual(near({ x: before.x + 50, y: before.y + 30, k: 1 }));
    expect(h.ops()).toEqual([]);
    expect(selected(h)).toEqual([]);
    fireEvent.keyUp(h.region, { key: 'a' });
    expect(h.region.getAttribute('data-grab')).toBe('true');
    fireEvent.keyUp(h.region, { key: ' ' });
    expect(h.region.getAttribute('data-grab')).toBe('false');
  });

  it.each(['Enter', 'F2'])('opens the editor of the selected card with %s', async (name) => {
    const h = await full();
    expect(key(h, name)).toBe(true);
    expect(screen.queryByRole('form')).toBeNull();
    h.store.select(['i401', 'i501']);
    await h.tick();
    expect(key(h, name)).toBe(false);
    await h.tick();
    expect(screen.getByRole('form', { name: '賛成の根拠を編集' })).toBeTruthy();
  });

  it.each(['Delete', 'Backspace'])('deletes the selected cards with %s', async (name) => {
    const h = await full();
    h.store.select(['i401', 'i501', 'gone']);
    await h.tick();
    expect(key(h, name)).toBe(false);
    await h.tick();
    expect(h.ops()).toEqual([
      { op: 'delete', id: 'i401', baseVersion: 1 },
      { op: 'delete', id: 'i501', baseVersion: 1 },
    ]);
    expect(selected(h)).toEqual([]);
  });

  it('deletes the selection from the bar of a multi-selection', async () => {
    const h = await full();
    h.store.select(['i401', 'i501']);
    await h.tick();
    await h.user.click(within(screen.getByRole('group', { name: '選択中のカード' })).getByRole('button', { name: '削除' }));
    await h.tick();
    expect(h.ops()).toHaveLength(2);
    expect(selected(h)).toEqual([]);
  });

  it('clears the selection with Esc', async () => {
    const h = await full();
    h.store.select(['i401']);
    await h.tick();
    key(h, 'Escape');
    expect(selected(h)).toEqual([]);
  });

  it('selects every card with Ctrl+A or ⌘+A', async () => {
    const h = await full();
    expect(key(h, 'a', { ctrlKey: true })).toBe(false);
    expect(selected(h)).toHaveLength(10);
    expect(selected(h)).toContain('i701');
    expect(selected(h)).not.toContain('i201');
    h.store.select([]);
    key(h, 'A', { metaKey: true });
    expect(selected(h)).toHaveLength(10);
    h.store.select([]);
    expect(key(h, 'a')).toBe(true);
    expect(key(h, 'b', { ctrlKey: true })).toBe(true);
    expect(selected(h)).toEqual([]);
  });

  it('leaves keys with a modifier to the browser', async () => {
    const h = await full();
    const before = h.camera();
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
      key(h, 'h', { [modifier]: true });
      key(h, '-', { [modifier]: true });
      expect(key(h, 'ArrowRight', { [modifier]: true })).toBe(true);
    }
    await h.tick();
    expect(h.region.getAttribute('data-tool')).toBe('select');
    expect(h.camera()).toEqual(before);
  });

  it('leaves typing alone', async () => {
    const h = await full();
    await h.user.dblClick(card('賛成の根拠：露出が大きい'));
    const field = screen.getByLabelText('内容');
    const before = h.camera();
    for (const name of ['h', '-', 'ArrowLeft', 'Delete', 'Escape', ' ']) expect(key(h, name, {}, field)).toBe(true);
    expect(key(h, 'a', { ctrlKey: true }, field)).toBe(true);
    await h.tick();
    expect(h.region.getAttribute('data-tool')).toBe('select');
    expect(h.region.getAttribute('data-grab')).toBe('false');
    expect(h.camera()).toEqual(before);
    expect(selected(h)).toEqual(['i401']);
    expect(h.ops()).toEqual([]);
  });

  it('leaves Space, Enter and Delete to a focused control, but still zooms and picks tools from there', async () => {
    const h = await full();
    h.store.select(['i401']);
    await h.tick();
    for (const control of [screen.getByRole('button', { name: '拡大' }), screen.getByRole('button', { name: '全体を表示' })]) {
      expect(key(h, ' ', {}, control)).toBe(true);
      expect(key(h, 'Enter', {}, control)).toBe(true);
      expect(key(h, 'Delete', {}, control)).toBe(true);
    }
    await h.tick();
    expect(h.region.getAttribute('data-grab')).toBe('false');
    expect(screen.queryByRole('form')).toBeNull();
    expect(h.ops()).toEqual([]);
    const before = h.camera();
    key(h, '-', {}, screen.getByRole('button', { name: '拡大' }));
    key(h, 'h', {}, screen.getByRole('button', { name: '拡大' }));
    await h.tick();
    expect(h.camera()).toEqual(near(zoomStep(before, SIZE, -1)));
    expect(h.region.getAttribute('data-tool')).toBe('hand');
  });

  it('ignores other keys', async () => {
    const h = await full();
    h.store.select(['i401']);
    await h.tick();
    const before = h.camera();
    expect(key(h, 'x')).toBe(true);
    expect(key(h, 'Tab')).toBe(true);
    await h.tick();
    expect(h.camera()).toEqual(before);
    expect(selected(h)).toEqual(['i401']);
    expect(h.ops()).toEqual([]);
  });

  it('in a replay: arrows with shift navigate instead of nudging, and Delete does nothing', async () => {
    const { makeEvent } = await import('../../harness.test.kit.js');
    const items = board();
    const h = await showMap(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items), makeEvent(2, []));
        await store.loadEvents();
        store.replayTo(1);
      },
    });
    h.store.select(['i402']);
    await h.tick();
    key(h, 'ArrowLeft', { shiftKey: true });
    expect(selected(h)).toEqual([navigate(h.layout(), 'i402', 'left')]);
    expect(key(h, 'Delete')).toBe(true);
    await h.tick();
    expect(h.backend.ops).toEqual([]);
  });
});

describe('MapView: keyboard focus', () => {
  it('brings a card that receives keyboard focus off screen into view, without the browser scrolling', async () => {
    const h = await full();
    const before = h.camera();
    key(h, 'Tab');
    fireEvent.focusIn(card('選択肢：広報'));
    await h.tick();
    expect(h.camera()).toEqual(near(focusOn(before, h.rect('i305'), SIZE)));
    expect(h.camera()).not.toEqual(near(before));
    expect(h.region.getAttribute('data-glide')).toBe('true');
    expect(follow()).toBe('false');
  });

  it('stays put when the focused card is visible, or when focus follows the pointer', async () => {
    const h = await full();
    key(h, 'Tab');
    fireEvent.focusIn(card('選択肢：広報'));
    await h.tick();
    const there = h.camera();
    fireEvent.focusIn(card('選択肢：広報'));
    fireEvent.focusIn(screen.getByRole('button', { name: '拡大' }));
    await h.tick();
    expect(h.camera()).toEqual(there);
    fireEvent.pointerDown(screen.getByRole('button', { name: '拡大' }), { pointerId: 1, button: 0 });
    fireEvent.focusIn(card('メモ：自由なメモ'));
    await h.tick();
    expect(h.camera()).toEqual(there);
    key(h, 'Tab');
    fireEvent.focusIn(card('メモ：自由なメモ'));
    await h.tick();
    expect(h.camera()).not.toEqual(there);
  });
});
