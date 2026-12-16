// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import type { Size } from '../../map/layout.js';
import { makeEvent, makeItem, makeSnapshot, renderBoard } from '../../harness.test.kit.js';
import { FOLLOW_QUIET_MS } from '../../map/follow.js';
import { fit } from '../../map/viewport.js';
import { viewOf } from '../../model.js';
import { liveCamera } from './camera.js';
import { CONNECT_TARGET_HINT, TOOL_HINT } from './Chrome.js';
import { MapView, PAN_STEP } from './MapView.js';
import { board, boxOf, card, fakeEnv, inside, near, placeOf, showMap, SIZE, type FakeEnv, type MapHarness } from './map.test.kit.js';

const selected = (h: MapHarness): string[] => h.store.getState().selection;
const tool = (name: string): HTMLElement => within(screen.getByRole('toolbar', { name: 'マップの道具' })).getByRole('button', { name });
const bar = (): HTMLElement => screen.getByRole('group', { name: '選択中のカード' });
const hint = (): string | null => screen.getByRole('status').textContent;
const follow = (): HTMLElement => screen.getByRole('button', { name: 'ライブ追従' });
const key = (h: MapHarness, name: string, init: object = {}): boolean => fireEvent.keyDown(h.region, { key: name, ...init });
const far = { x: -400, y: -400 };
const full = async (items = board()): Promise<MapHarness> => {
  const h = await showMap(items);
  await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
  return h;
};
/** Runs the frames that are due, and nothing else (no re-measuring). */
const frame = (env: FakeEnv): Promise<void> => act(async () => env.runFrames());
/** An env whose canvas reports its size only when asked to, and optionally holds back one card. */
function slowEnv(heldCard = ''): { env: FakeEnv; resize(size: Size): Promise<void>; measureCard(): Promise<void> } {
  const env = fakeEnv();
  const watch = env.watchSize;
  let root: (size: Size) => void = () => undefined;
  let held: () => void = () => undefined;
  env.watchSize = (element, report) => {
    if (element.getAttribute('role') === 'region') {
      root = report;
      return () => undefined;
    }
    if (heldCard !== '' && element.querySelector('article')?.getAttribute('data-id') === heldCard) {
      held = () => report({ w: 224, h: 80 });
      return () => undefined;
    }
    return watch(element, report);
  };
  return { env, resize: (size) => act(async () => root(size)), measureCard: () => act(async () => held()) };
}
const world = (): Element => screen.getByRole('region', { name: 'マップ' }).firstElementChild as Element;

describe('MapView: first look', () => {
  it('draws without a size, then points the camera as soon as the size and every card are known, without gliding', async () => {
    const slow = slowEnv('i305');
    const h = await renderBoard((ctx) => <MapView ctx={ctx} env={slow.env} />, makeSnapshot(board()));
    const region = screen.getByRole('region', { name: 'マップ' });
    const seen = screen.getByRole('group', { name: 'ミニマップ' }).querySelector('[data-part="view"]') as Element;
    expect(seen.getAttribute('width')).toBe('0');
    expect(placeOf(world())).toEqual({ x: 0, y: 0, k: 1 });
    await slow.resize(SIZE);
    expect(seen.getAttribute('width')).toBe(String(SIZE.w));
    expect(placeOf(world())).toEqual({ x: 0, y: 0, k: 1 });
    await slow.measureCard();
    expect(placeOf(world())).not.toEqual({ x: 0, y: 0, k: 1 });
    expect(region.getAttribute('data-glide')).toBe('false');
    expect(region.getAttribute('data-settled')).toBe('false');
    await frame(slow.env);
    expect(region.getAttribute('data-settled')).toBe('true');
    h.unmount();
  });

  it('does not chase a change that arrives before the first look', async () => {
    const slow = slowEnv();
    const h = await renderBoard((ctx) => <MapView ctx={ctx} env={slow.env} />, makeSnapshot(board()));
    await act(async () => void h.backend.change([makeItem({ id: 'i909', kind: 'risk', text: '新しいリスク', parentId: 'i203', order: 30 })]));
    await h.settle();
    expect(placeOf(world())).toEqual({ x: 0, y: 0, k: 1 });
    await slow.resize(SIZE);
    expect(placeOf(world())).not.toEqual({ x: 0, y: 0, k: 1 });
    expect(screen.getByRole('region', { name: 'マップ' }).getAttribute('data-glide')).toBe('false');
    h.unmount();
  });

  it('follows the size of the canvas', async () => {
    const slow = slowEnv();
    const h = await renderBoard((ctx) => <MapView ctx={ctx} env={slow.env} />, makeSnapshot(board(), { status: 'ended' }));
    await slow.resize(SIZE);
    const seen = screen.getByRole('group', { name: 'ミニマップ' }).querySelector('[data-part="view"]') as Element;
    const before = Number(seen.getAttribute('width'));
    await slow.resize({ w: SIZE.w / 2, h: SIZE.h });
    expect(Number(seen.getAttribute('width'))).toBeCloseTo(before / 2, 3);
    h.unmount();
  });
});

describe('MapView: drawing', () => {
  it('draws a wheel move on the next frame by itself', async () => {
    const h = await showMap(board());
    const before = h.camera();
    fireEvent.wheel(h.region, { deltaX: 40, deltaY: 0 });
    expect(h.camera()).toEqual(before);
    await frame(h.env);
    expect(h.camera()).toEqual(near({ ...before, x: before.x - 40 }));
    fireEvent.wheel(h.region, { deltaX: 40, deltaY: 0 });
    await frame(h.env);
    expect(h.camera()).toEqual(near({ ...before, x: before.x - 80 }));
  });

  it('marks a rewritten card at once', async () => {
    const h = await showMap(board());
    const o2 = h.store.getState().board?.items.find((item) => item.id === 'i302');
    await act(async () => void h.backend.change([{ ...o2, text: '段階的に出す', version: 2 } as ReturnType<typeof makeItem>]));
    await h.settle();
    expect(boxOf('選択肢：段階的に出す').getAttribute('data-pulse')).toBe('changed');
  });

  it('starts no timer for changes that are not marked', async () => {
    const h = await showMap(board());
    const mine = async (id: string, by: string): Promise<number> => {
      const before = h.timers.pending;
      await act(async () => void h.backend.change([makeItem({ id, kind: 'risk', text: id, parentId: 'i203', order: 40, updatedBy: by })], undefined, by));
      await h.settle();
      return h.timers.pending - before;
    };
    const quiet = await mine('i931', '田中');
    expect(await mine('i932', 'AI')).toBe(quiet + 1);
  });

  it('drops the confirmation question of a card when it is dismissed', async () => {
    const h = await showMap([...board(), makeItem({ id: 'i912', kind: 'action_item', text: '資料を作る', parentId: 'i101', status: 'todo', confidence: 'low', order: 40 })]);
    const action = screen.getByText('資料を作る').closest('article') as HTMLElement;
    expect(within(action).getByText('この内容で合っていますか？')).toBeTruthy();
    await act(async () => h.store.dismissNudge('low_confidence:i912'));
    expect(within(action).queryByText('この内容で合っていますか？')).toBeNull();
  });

  it('counts only options on an issue’s plate', async () => {
    const h = await showMap([...board(), makeItem({ id: 'i913', kind: 'fact', text: '事実', parentId: 'i203', order: 40 })], { meeting: { status: 'ended' } });
    for (let step = 0; step < 4; step++) await h.user.click(screen.getByRole('button', { name: '縮小' }));
    expect(h.region.getAttribute('data-lod')).toBe('plate');
    expect(screen.getByText('選択肢 1 件を検討中')).toBeTruthy();
  });
});

describe('MapView: camera details', () => {
  it('stays where it is when following is switched off', async () => {
    const h = await showMap(board());
    h.store.select(['i305']);
    await h.tick();
    const there = h.camera();
    expect(follow().getAttribute('aria-pressed')).toBe('true');
    key(h, 'l');
    expect(follow().getAttribute('aria-pressed')).toBe('false');
    await h.tick();
    expect(h.camera()).toEqual(there);
  });

  it('does not follow while following is off, however long ago the canvas was moved', async () => {
    const h = await showMap(board());
    fireEvent.wheel(h.region, { deltaY: 10 });
    await h.tick();
    const before = h.camera();
    await h.advance(FOLLOW_QUIET_MS * 2);
    h.backend.change([makeItem({ id: 'i909', kind: 'risk', text: '新しいリスク', parentId: 'i203', order: 30 })]);
    await h.tick();
    expect(h.camera()).toEqual(before);
  });

  it('glides for keys and jumps for fingers', async () => {
    const h = await showMap(board());
    const glide = (): string | null => h.region.getAttribute('data-glide');
    const nudgeCanvas = async (): Promise<void> => {
      fireEvent.wheel(h.region, { deltaY: 10 });
      await h.tick();
      expect(glide()).toBe('false');
    };
    await nudgeCanvas();
    key(h, '0');
    expect(glide()).toBe('true');
    await nudgeCanvas();
    key(h, '1');
    expect(glide()).toBe('true');
    expect(h.camera()).toEqual(near(fit(h.layout().bounds, SIZE)));
    fireEvent.pointerDown(h.region, { pointerId: 1, button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerDown(h.region, { pointerId: 2, button: 0, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(h.region, { pointerId: 2, clientX: 600, clientY: 300 });
    await h.tick();
    expect(glide()).toBe('false');
  });

  it('pans with shift + arrows too when no card is selected', async () => {
    const h = await full();
    const before = h.camera();
    key(h, 'ArrowRight', { shiftKey: true });
    await h.tick();
    expect(h.camera()).toEqual(near({ ...before, x: before.x - PAN_STEP }));
    h.store.select(['i201']);
    await h.tick();
    const framed = h.camera();
    key(h, 'ArrowDown', { shiftKey: true });
    await h.tick();
    expect(h.ops()).toEqual([]);
    expect(h.camera().y).not.toBeCloseTo(framed.y - PAN_STEP, 1);
  });

  it('does not pan with the right button even while the hand tool is on', async () => {
    const h = await full();
    await h.user.click(tool('手のひら'));
    const before = h.camera();
    await h.drag(h.region, far, { x: far.x + 60, y: far.y + 40 }, { button: 2 });
    expect(h.camera()).toEqual(before);
  });

  it('brings a card into view when it is the first thing to get keyboard focus', async () => {
    const h = await showMap(board());
    const before = h.camera();
    fireEvent.focusIn(card('選択肢：広報'));
    await h.tick();
    expect(h.camera()).not.toEqual(before);
  });

  it('does not let the browser scroll when it moves the focus', async () => {
    const h = await full();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    h.store.select(['i402']);
    await h.tick();
    key(h, 'ArrowLeft');
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    focus.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
    focus.mockClear();
    key(h, 'Escape');
    expect(focus.mock.contexts).toEqual([h.region]);
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
  });
});

describe('MapView: tools in detail', () => {
  it('names each tool with its key, and explains only the tools that need it', async () => {
    const h = await full();
    expect([tool('選択').title, tool('手のひら').title, tool('付箋').title, tool('線').title]).toEqual(['選択（V）', '手のひら（H）', '付箋（N）', '線（C）']);
    expect(TOOL_HINT.select).toBe('');
    key(h, 'h');
    expect(hint()).toBe('');
  });

  it('undoes and redoes from the toolbar', async () => {
    const h = await full();
    expect((tool('元に戻す') as HTMLButtonElement).disabled).toBe(true);
    expect((tool('やり直す') as HTMLButtonElement).disabled).toBe(true);
    const rect = h.rect('i601');
    await h.drag(card('前提・事実：審査は 2 営業日'), inside(rect), inside(rect, 70, 40));
    expect((tool('元に戻す') as HTMLButtonElement).disabled).toBe(false);
    expect((tool('やり直す') as HTMLButtonElement).disabled).toBe(true);
    await h.user.click(tool('元に戻す'));
    await h.tick();
    expect(h.ops()).toHaveLength(2);
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: rect.x, y: rect.y, k: 1 });
    expect((tool('やり直す') as HTMLButtonElement).disabled).toBe(false);
    await h.user.click(tool('やり直す'));
    await h.tick();
    expect(h.ops()).toHaveLength(3);
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: rect.x + 60, y: rect.y + 30, k: 1 });
  });

  it('keeps the note tool’s own hint when a card is selected, and draws no line from it', async () => {
    const h = await full();
    await h.user.click(card('前提・事実：審査は 2 営業日'));
    key(h, 'n');
    expect(hint()).toBe(TOOL_HINT.note);
    expect(boxOf('選択肢：一斉リリース').hasAttribute('data-offered')).toBe(false);
    h.move({ x: 700, y: 90 });
    await h.tick();
    expect(h.region.querySelector('[data-part="rubber"]')).toBeNull();
    key(h, 'c');
    expect(hint()).toBe(CONNECT_TARGET_HINT);
  });

  it('returns to the select tool by name after Esc, after a click on the empty canvas and after a relation was made', async () => {
    const h = await full();
    const active = (): string | null => h.region.getAttribute('data-tool');
    key(h, 'n');
    key(h, 'Escape');
    expect(active()).toBe('select');
    key(h, 'c');
    h.down(h.region, far);
    expect(active()).toBe('select');
    key(h, 'c');
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    await h.user.click(within(screen.getByRole('dialog', { name: '関係の種類' })).getByRole('button', { name: /派生/ }));
    expect(active()).toBe('select');
    expect(document.activeElement).toBe(h.region);
  });

  it('abandons a connection when a replay starts, and offers no editing tool by key afterwards', async () => {
    const items = board();
    const h = await showMap(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items), makeEvent(2, []));
        await store.loadEvents();
      },
    });
    key(h, 'c');
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    expect(screen.getByRole('dialog', { name: '関係の種類' })).toBeTruthy();
    h.store.replayTo(1);
    await h.tick();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(hint()).toBe('');
    expect(boxOf('選択肢：一斉リリース').hasAttribute('data-offered')).toBe(false);
    expect(screen.queryByRole('button', { name: '元に戻す' })).toBeNull();
    key(h, 'v');
    key(h, 'n');
    h.store.replayTo(null);
    await h.tick();
    expect(h.region.getAttribute('data-tool')).toBe('select');
  });
});

describe('MapView: selection in detail', () => {
  it('adds an issue to the selection with a real shift-click on its header', async () => {
    const h = await full();
    await h.user.click(card('賛成の根拠：露出が大きい'));
    const heading = screen.getByRole('heading', { name: 'いつ出すか' });
    const at = inside(h.rect('i201'));
    h.down(heading, at, { shiftKey: true });
    h.up(at, { shiftKey: true }, heading);
    await h.tick();
    fireEvent.click(screen.getByRole('heading', { name: 'いつ出すか' }), { shiftKey: true });
    expect(selected(h)).toEqual(['i401', 'i201']);
  });

  it('shows no time in the bar of a card without evidence', async () => {
    const h = await full([...board(), makeItem({ id: 'i911', kind: 'risk', text: '根拠つき', parentId: 'i101', evidence: ['s1'], order: 40 })]);
    await h.user.click(card('リスク：根拠つき'));
    const withEvidence = bar().textContent?.length ?? 0;
    const stamps = within(bar()).getAllByRole('button').length;
    await h.user.click(card('前提・事実：審査は 2 営業日'));
    expect(within(bar()).getAllByRole('button').length).toBe(stamps - 1);
    expect(bar().textContent?.length).toBeLessThan(withEvidence);
  });

  it('skips ids that are not on the board when unpinning', async () => {
    const h = await full();
    h.store.select(['i701', 'gone', 'i401']);
    await h.tick();
    await h.user.click(within(bar()).getByRole('button', { name: '自動配置に戻す' }));
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'unpin', id: 'i701' }]);
  });

  it('deletes the selected card, not a relation whose details were closed before', async () => {
    const h = await full();
    for (const close of [() => key(h, 'Escape'), () => (h.down(h.region, far), h.up(far))]) {
      fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
      close();
      expect(screen.queryByRole('dialog')).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
    await h.user.click(within(screen.getByRole('dialog', { name: '関係' })).getByRole('button', { name: 'この関係を外す' }));
    await h.tick();
    expect(document.activeElement).toBe(h.region);
    h.store.select(['i501']);
    await h.tick();
    key(h, 'Delete');
    await h.tick();
    expect(h.ops()).toEqual([
      { op: 'delete', id: 'i802', baseVersion: 1 },
      { op: 'delete', id: 'i501', baseVersion: 1 },
    ]);
  });

  it('deletes the selected card after details were closed with Esc or a click', async () => {
    for (const close of ['esc', 'click']) {
      const h = await full();
      fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
      if (close === 'esc') key(h, 'Escape');
      else (h.down(h.region, far), h.up(far));
      h.store.select(['i501']);
      await h.tick();
      key(h, 'Delete');
      await h.tick();
      expect(h.ops()).toEqual([{ op: 'delete', id: 'i501', baseVersion: 1 }]);
      h.unmount();
    }
  });
});
