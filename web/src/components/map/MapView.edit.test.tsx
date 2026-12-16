// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeEvent, makeItem } from '../../harness.test.kit.js';
import { routeEdges } from '../../map/edges.js';
import { centerOf } from '../../map/layout.js';
import { focusOn, screenToWorld } from '../../map/viewport.js';
import { viewOf } from '../../model.js';
import { POP_INSET_X, popAnchor } from './camera.js';
import { board, boxOf, card, inside, near, ORIGIN, placeOf, showMap, SIZE, type MapHarness } from './map.test.kit.js';

const selected = (h: MapHarness): string[] => h.store.getState().selection;
const tool = (name: string): HTMLElement => within(screen.getByRole('toolbar', { name: 'マップの道具' })).getByRole('button', { name });
const bar = (): HTMLElement => screen.getByRole('group', { name: '選択中のカード' });
const hint = (): string | null => screen.getByRole('status').textContent;
const far = { x: -400, y: -400 };
/** Zoom 100%: one screen px is one world px. */
const full = async (): Promise<MapHarness> => {
  const h = await showMap(board());
  await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
  return h;
};
const click = (h: MapHarness, target: Element, world: { x: number; y: number }, init: object = {}): void => {
  h.down(target, world, init);
  h.up(world, init, target);
};

describe('MapView: selecting', () => {
  it('selects the pressed card and shows the bar of actions above it', async () => {
    const h = await full();
    expect(screen.queryByRole('group', { name: '選択中のカード' })).toBeNull();
    await h.user.click(card('賛成の根拠：露出が大きい'));
    expect(selected(h)).toEqual(['i401']);
    expect(card('賛成の根拠：露出が大きい').getAttribute('data-selected')).toBe('true');
    const rect = h.rect('i401');
    const vp = h.camera();
    expect(bar().style.left).toBe(`${vp.x + rect.x + rect.w / 2}px`);
    expect(bar().style.top).toBe(`${vp.y + rect.y - 12}px`);
    expect(within(bar()).getByRole('toolbar', { name: 'カードの操作' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: '同意 0' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: '他のカードとつなぐ' })).toBeTruthy();
    expect(within(bar()).queryByRole('button', { name: /根拠の発話/ })).toBeNull();
  });

  it('offers the evidence of a card that has some', async () => {
    const h = await showMap([...board(), makeItem({ id: 'i911', kind: 'risk', text: '根拠つき', parentId: 'i101', evidence: ['s1'], order: 40 })]);
    await h.user.click(card('リスク：根拠つき'));
    expect(within(bar()).getByRole('button', { name: /根拠の発話を見る/ })).toBeTruthy();
  });

  it('toggles cards in and out of the selection with shift, and collapses to one card on a plain click', async () => {
    const h = await full();
    click(h, card('賛成の根拠：露出が大きい'), inside(h.rect('i401')));
    click(h, card('懸念・反対：テストが間に合わない'), inside(h.rect('i501')), { shiftKey: true });
    click(h, card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')), { shiftKey: true });
    expect(selected(h)).toEqual(['i401', 'i501', 'i601']);
    expect(within(bar()).getByText('3 件選択')).toBeTruthy();
    expect(within(bar()).queryByRole('toolbar')).toBeNull();
    click(h, card('懸念・反対：テストが間に合わない'), inside(h.rect('i501')), { shiftKey: true });
    expect(selected(h)).toEqual(['i401', 'i601']);
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    expect(selected(h)).toEqual(['i401', 'i601']);
    h.up(inside(h.rect('i601')));
    expect(selected(h)).toEqual(['i601']);
  });

  it('selects an issue or a topic by its header, with shift adding to the selection', async () => {
    const h = await full();
    await h.user.click(card('賛成の根拠：露出が大きい'));
    fireEvent.click(screen.getByRole('heading', { name: 'いつ出すか' }), { shiftKey: true });
    expect(selected(h)).toEqual(['i401', 'i201']);
    fireEvent.click(screen.getByRole('heading', { name: 'リリース日' }));
    expect(selected(h)).toEqual(['i101']);
    expect(within(bar()).getByRole('toolbar', { name: 'カードの操作' })).toBeTruthy();
  });

  it('clears the selection on a click on the empty canvas, but not after a drag of the canvas', async () => {
    const h = await full();
    await h.user.click(card('賛成の根拠：露出が大きい'));
    const where = h.client(far);
    fireEvent.pointerDown(h.region, { pointerId: 1, button: 0, ...where });
    fireEvent.pointerMove(h.region, { pointerId: 1, clientX: where.clientX + 30, clientY: where.clientY });
    fireEvent.pointerUp(h.region, { pointerId: 1, clientX: where.clientX + 30, clientY: where.clientY });
    expect(selected(h)).toEqual(['i401']);
    click(h, h.region, far);
    expect(selected(h)).toEqual([]);
    expect(screen.queryByRole('group', { name: '選択中のカード' })).toBeNull();
  });

  it('keeps the selection when a pointer is cancelled on the empty canvas', async () => {
    const h = await full();
    await h.user.click(card('賛成の根拠：露出が大きい'));
    h.down(h.region, far);
    fireEvent.pointerCancel(h.region, { pointerId: 1, ...h.client(far) });
    expect(selected(h)).toEqual(['i401']);
  });

  it('selects the cards a shift-drag on the canvas touches, adding to the selection', async () => {
    const h = await full();
    await h.user.click(card('前提・事実：審査は 2 営業日'));
    const o1 = h.rect('i301');
    const c1 = h.rect('i501');
    const from = { x: o1.x - 10, y: o1.y - 10 };
    const to = { x: o1.x + 50, y: c1.y + 5 };
    h.down(h.region, from, { shiftKey: true });
    h.move(to, { shiftKey: true });
    await h.tick();
    const band = h.region.querySelector('[data-part="marquee"]') as Element;
    expect(['x', 'y', 'width', 'height'].map((name) => Number(band.getAttribute(name)))).toEqual([from.x, from.y, 60, c1.y + 15 - o1.y].map((n) => expect.closeTo(n, 1)));
    h.up(to, { shiftKey: true });
    await h.tick();
    expect(selected(h)).toEqual(['i601', 'i301', 'i401', 'i501']);
    expect(h.region.querySelector('[data-part="marquee"]')).toBeNull();
  });

  it('selects nothing on a shift-press that does not move, and leaves the selection alone', async () => {
    const h = await full();
    await h.user.click(card('前提・事実：審査は 2 営業日'));
    click(h, h.region, inside(h.rect('i301')), { shiftKey: true });
    expect(selected(h)).toEqual(['i601']);
  });

  it('drops a selection rectangle whose pointer is cancelled', async () => {
    const h = await full();
    const o1 = h.rect('i301');
    h.down(h.region, { x: o1.x - 10, y: o1.y - 10 }, { shiftKey: true });
    h.move({ x: o1.x + 50, y: o1.y + 50 }, { shiftKey: true });
    fireEvent.pointerCancel(h.region, { pointerId: 1, ...h.client({ x: o1.x + 50, y: o1.y + 50 }) });
    await h.tick();
    expect(selected(h)).toEqual([]);
    expect(h.region.querySelector('[data-part="marquee"]')).toBeNull();
  });

  it('does not treat a press on a control inside a card as a press on the card', async () => {
    const h = await full();
    const confirm = within(screen.getByRole('group', { name: '論点：告知はいつか' })).getByRole('button', { name: '確定' });
    h.down(confirm, inside(h.rect('i202')));
    h.move(inside(h.rect('i202'), 80, 80));
    await h.tick();
    expect(h.env.captured).toEqual([]);
    expect(selected(h)).toEqual([]);
  });
});

describe('MapView: moving cards', () => {
  it('previews the drag once per frame and pins the card where it is dropped', async () => {
    const h = await full();
    const rect = h.rect('i601');
    const article = card('前提・事実：審査は 2 営業日');
    const frames = h.env.requested;
    h.down(article, inside(rect));
    expect(selected(h)).toEqual(['i601']);
    h.move(inside(rect, 40, 25));
    h.move(inside(rect, 70.4, 45.6));
    expect(h.env.requested).toBe(frames + 1);
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: rect.x, y: rect.y, k: 1 });
    await h.tick();
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日')).x).toBeCloseTo(rect.x + 60.4, 3);
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日')).y).toBeCloseTo(rect.y + 35.6, 3);
    expect(boxOf('前提・事実：審査は 2 営業日').getAttribute('data-dragging')).toBe('true');
    expect(boxOf('選択肢：段階リリース').getAttribute('data-dragging')).toBe('false');
    expect(h.env.captured).toEqual([1]);
    expect(screen.queryByRole('group', { name: '選択中のカード' })).toBeNull();
    expect(h.ops()).toEqual([]);
    h.up(inside(rect, 70.4, 45.6));
    // shown where it was dropped before the server has answered
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: Math.round(rect.x + 60.4), y: Math.round(rect.y + 35.6), k: 1 });
    expect(boxOf('前提・事実：審査は 2 営業日').getAttribute('data-dragging')).toBe('false');
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'move', id: 'i601', pos: { x: Math.round(rect.x + 60.4), y: Math.round(rect.y + 35.6) } }]);
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: Math.round(rect.x + 60.4), y: Math.round(rect.y + 35.6), k: 1 });
    expect(within(card('前提・事実：審査は 2 営業日')).getByText('位置固定')).toBeTruthy();
    expect(selected(h)).toEqual(['i601']);
  });

  it('moves by world distance when zoomed', async () => {
    const h = await showMap(board());
    const k = h.camera().k;
    expect(k).not.toBe(1);
    const rect = h.rect('i601');
    const from = h.client(inside(rect));
    fireEvent.pointerDown(card('前提・事実：審査は 2 営業日'), { pointerId: 1, button: 0, ...from });
    fireEvent.pointerMove(h.region, { pointerId: 1, clientX: from.clientX + 70, clientY: from.clientY + 35 });
    await h.tick();
    fireEvent.pointerUp(h.region, { pointerId: 1, clientX: from.clientX + 70, clientY: from.clientY + 35 });
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'move', id: 'i601', pos: { x: Math.round(rect.x + 70 / k), y: Math.round(rect.y + 35 / k) } }]);
  });

  it('returns the card to auto-layout with 自動配置に戻す', async () => {
    const h = await full();
    const rect = h.rect('i601');
    await h.drag(card('前提・事実：審査は 2 営業日'), inside(rect), inside(rect, 70, 40));
    expect(h.ops().map((op) => (op as { op: string }).op)).toEqual(['move']);
    await h.user.click(within(bar()).getByRole('button', { name: '自動配置に戻す' }));
    await h.tick();
    expect(h.ops().at(-1)).toEqual({ op: 'unpin', id: 'i601' });
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: rect.x, y: rect.y, k: 1 });
    expect(within(card('前提・事実：審査は 2 営業日')).queryByText('位置固定')).toBeNull();
  });

  it('moves the whole selection together', async () => {
    const h = await full();
    const p1 = h.rect('i401');
    const c1 = h.rect('i501');
    click(h, card('賛成の根拠：露出が大きい'), inside(p1));
    click(h, card('懸念・反対：テストが間に合わない'), inside(c1), { shiftKey: true });
    fireEvent.click(screen.getByRole('heading', { name: 'いつ出すか' }), { shiftKey: true });
    const gap = { x: h.rect('i201').x + h.rect('i201').w - 30, y: c1.y + 40 };
    h.down(card('懸念・反対：テストが間に合わない'), inside(c1));
    h.move({ x: gap.x, y: gap.y });
    await h.tick();
    expect(boxOf('賛成の根拠：露出が大きい').getAttribute('data-dragging')).toBe('true');
    h.up(gap);
    await h.tick();
    const dx = gap.x - (c1.x + 10);
    const dy = gap.y - (c1.y + 10);
    expect(h.ops()).toEqual([
      { op: 'move', id: 'i401', pos: { x: p1.x + dx, y: p1.y + dy } },
      { op: 'move', id: 'i501', pos: { x: c1.x + dx, y: c1.y + dy } },
    ]);
    expect(selected(h)).toEqual(['i401', 'i501', 'i201']);
  });

  it('unpins every pinned card of a multi-selection, and offers that only when one is pinned', async () => {
    const h = await full();
    click(h, card('賛成の根拠：露出が大きい'), inside(h.rect('i401')));
    click(h, card('懸念・反対：テストが間に合わない'), inside(h.rect('i501')), { shiftKey: true });
    expect(within(bar()).queryByRole('button', { name: '自動配置に戻す' })).toBeNull();
    click(h, card('メモ：自由なメモ'), inside(h.rect('i701')), { shiftKey: true });
    await h.user.click(within(bar()).getByRole('button', { name: '自動配置に戻す' }));
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'unpin', id: 'i701' }]);
  });

  it('puts the card back when the server refuses the move', async () => {
    const h = await full();
    h.backend.fail.ops = 500;
    const rect = h.rect('i601');
    await h.drag(card('前提・事実：審査は 2 営業日'), inside(rect), inside(rect, 70, 40));
    expect(h.ops()).toHaveLength(1);
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: rect.x, y: rect.y, k: 1 });
  });

  it('keeps a dropped card in place while another one is dragged', async () => {
    const h = await full();
    let answer: () => void = () => undefined;
    const original = h.backend.fetch;
    h.backend.fetch = async (url, init) => {
      if (init.method === 'POST') await new Promise<void>((resolve) => (answer = resolve));
      return original(url, init);
    };
    const f1 = h.rect('i601');
    const p2 = h.rect('i402');
    h.down(card('前提・事実：審査は 2 営業日'), inside(f1));
    h.move(inside(f1, 70, 40));
    h.up(inside(f1, 70, 40));
    await h.tick();
    h.backend.fetch = original;
    h.down(card('賛成の根拠：影響を抑えられる'), inside(p2));
    h.move(inside(p2, 50, 10));
    await h.tick();
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: f1.x + 60, y: f1.y + 30, k: 1 });
    expect(placeOf(boxOf('賛成の根拠：影響を抑えられる'))).toEqual({ x: p2.x + 40, y: p2.y, k: 1 });
    fireEvent.pointerCancel(h.region, { pointerId: 1, ...h.client(inside(p2, 50, 10)) });
    await h.tick();
    expect(placeOf(boxOf('賛成の根拠：影響を抑えられる'))).toEqual({ x: p2.x, y: p2.y, k: 1 });
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: f1.x + 60, y: f1.y + 30, k: 1 });
    answer();
    await h.tick();
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: f1.x + 60, y: f1.y + 30, k: 1 });
    expect(h.ops()).toEqual([{ op: 'move', id: 'i601', pos: { x: f1.x + 60, y: f1.y + 30 } }]);
  });

  it('sends nothing when the drag is cancelled, and drops the selection of nothing', async () => {
    const h = await full();
    const rect = h.rect('i601');
    h.down(card('前提・事実：審査は 2 営業日'), inside(rect));
    h.move(inside(rect, 300, 200));
    await h.tick();
    fireEvent.pointerCancel(h.region, { pointerId: 1, ...h.client(inside(rect, 300, 200)) });
    await h.tick();
    expect(h.ops()).toEqual([]);
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: rect.x, y: rect.y, k: 1 });
    expect(selected(h)).toEqual(['i601']);
  });

  it('does not drag while a card is being edited', async () => {
    const h = await full();
    await h.user.dblClick(card('賛成の根拠：露出が大きい'));
    expect(screen.getByRole('form', { name: '賛成の根拠を編集' })).toBeTruthy();
    const rect = h.rect('i601');
    await h.drag(card('前提・事実：審査は 2 営業日'), inside(rect), inside(rect, 300, 200));
    expect(h.ops()).toEqual([]);
    expect(screen.queryByRole('group', { name: '選択中のカード' })).toBeNull();
    // and a press inside the editor is the editor's business
    h.down(screen.getByLabelText('内容'), inside(h.rect('i401')));
    expect(selected(h)).toEqual(['i601']);
  });

  it('does not drag a card that a shift-click just took out of the selection', async () => {
    const h = await full();
    const rect = h.rect('i601');
    click(h, card('前提・事実：審査は 2 営業日'), inside(rect));
    await h.drag(card('前提・事実：審査は 2 営業日'), inside(rect), inside(rect, 300, 200), { shiftKey: true });
    expect(h.ops()).toEqual([]);
    expect(selected(h)).toEqual([]);
  });
});

describe('MapView: dropping a card on another parent', () => {
  it('attaches an argument to the option it is dropped on, without pinning it', async () => {
    const h = await full();
    const p1 = h.rect('i401');
    const target = inside(h.rect('i302'), 30, 30);
    h.down(card('賛成の根拠：露出が大きい'), inside(p1));
    h.move(target);
    await h.tick();
    expect(boxOf('選択肢：段階リリース').getAttribute('data-drop')).toBe('true');
    expect(boxOf('選択肢：一斉リリース').getAttribute('data-drop')).toBe('false');
    expect(screen.getByRole('group', { name: '論点：いつ出すか' }).getAttribute('data-drop')).toBe('false');
    h.up(target);
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'update', id: 'i401', baseVersion: 1, fields: { parentId: 'i302' } }]);
    expect(boxOf('選択肢：段階リリース').getAttribute('data-drop')).toBe('false');
    expect(placeOf(boxOf('賛成の根拠：露出が大きい'))).toEqual({ x: h.rect('i401').x, y: h.rect('i401').y, k: 1 });
    expect(placeOf(boxOf('賛成の根拠：露出が大きい')).x).toBe(h.rect('i302').x);
  });

  it('also unpins a pinned card that is attached to an option', async () => {
    const items = board().map((item) => (item.id === 'i401' ? { ...item, pos: { x: -300, y: 300 } } : item));
    const h = await showMap(items);
    await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
    await h.drag(card('賛成の根拠：露出が大きい'), { x: -290, y: 310 }, inside(h.rect('i302'), 30, 30));
    expect(h.ops()).toEqual([
      { op: 'update', id: 'i401', baseVersion: 1, fields: { parentId: 'i302' } },
      { op: 'unpin', id: 'i401' },
    ]);
  });

  it('re-parents and pins a card dropped into another issue or topic, marking the frame while over it', async () => {
    const h = await full();
    const f1 = h.rect('i601');
    const q2 = h.rect('i202');
    const target = { x: q2.x + q2.w - 20, y: q2.y + 20 };
    h.down(card('前提・事実：審査は 2 営業日'), inside(f1));
    h.move(target);
    await h.tick();
    expect(screen.getByRole('group', { name: '論点：告知はいつか' }).getAttribute('data-drop')).toBe('true');
    expect(screen.getByRole('group', { name: '議題：告知' }).getAttribute('data-drop')).toBe('false');
    h.move({ x: h.rect('i102').x + 8, y: h.rect('i102').y + 8 });
    await h.tick();
    expect(screen.getByRole('group', { name: '論点：告知はいつか' }).getAttribute('data-drop')).toBe('false');
    expect(screen.getByRole('group', { name: '議題：告知' }).getAttribute('data-drop')).toBe('true');
    h.move(target);
    await h.tick();
    h.up(target);
    await h.tick();
    expect(h.ops()).toEqual([
      { op: 'update', id: 'i601', baseVersion: 1, fields: { parentId: 'i202' } },
      { op: 'move', id: 'i601', pos: { x: f1.x + target.x - f1.x - 10, y: f1.y + target.y - f1.y - 10 } },
    ]);
    expect(screen.getByRole('group', { name: '論点：告知はいつか' }).getAttribute('data-drop')).toBe('false');
  });

  it('only pins a card that stays inside its own frame', async () => {
    const h = await full();
    const p1 = h.rect('i401');
    const q1 = h.rect('i201');
    await h.drag(card('賛成の根拠：露出が大きい'), inside(p1), { x: q1.x + q1.w - 20, y: q1.y + 20 });
    expect(h.ops().map((op) => (op as { op: string }).op)).toEqual(['move']);
  });
});

describe('MapView: sticky notes', () => {
  it('adds a note where the canvas is clicked with the note tool, inside the frame under the pointer, and opens its editor', async () => {
    const h = await full();
    expect(hint()).toBe('');
    await h.user.click(tool('付箋'));
    expect(tool('付箋').getAttribute('aria-pressed')).toBe('true');
    expect(tool('選択').getAttribute('aria-pressed')).toBe('false');
    expect(hint()).toBe('付箋を置く場所をクリックしてください（Esc で中止）');
    const t2 = h.rect('i102');
    const at = { x: t2.x + 8.3, y: t2.y + 8.7 };
    h.down(screen.getByRole('group', { name: '議題：告知' }), at);
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'note', text: 'メモ', parentId: 'i102', pos: { x: Math.round(at.x - 112), y: Math.round(at.y - 28) } }]);
    const added = h.store.getState().board?.items.at(-1);
    expect(selected(h)).toEqual([added?.id]);
    expect(screen.getByRole('form', { name: 'メモを編集' })).toBeTruthy();
    const words = screen.getByRole('textbox', { name: '内容' }) as HTMLTextAreaElement;
    expect(document.activeElement).toBe(words);
    expect([words.selectionStart, words.selectionEnd]).toEqual([0, 2]);
    expect(tool('付箋').getAttribute('aria-pressed')).toBe('false');
    expect(tool('選択').getAttribute('aria-pressed')).toBe('true');
    expect(h.region.getAttribute('data-tool')).toBe('select');
  });

  it('gives the note the issue it is placed in, even over a card’s gap, and no parent on the open canvas', async () => {
    const h = await full();
    await h.user.click(tool('付箋'));
    const q2 = h.rect('i202');
    h.down(screen.getByRole('group', { name: '論点：告知はいつか' }), inside(h.rect('i303'), 5, 5));
    await h.tick();
    expect(h.ops().at(-1)).toMatchObject({ parentId: 'i202' });
    expect(q2.w).toBeGreaterThan(0);
    await h.user.keyboard('{Escape}');
    await h.user.click(tool('付箋'));
    h.down(h.region, far);
    await h.tick();
    expect(h.ops().at(-1)).toEqual({ op: 'add', kind: 'note', text: 'メモ', parentId: '', pos: { x: far.x - 112, y: far.y - 28 } });
  });

  it('does not add a note on top of a card, and keeps the tool', async () => {
    const h = await full();
    await h.user.click(tool('付箋'));
    h.down(card('選択肢：段階リリース'), inside(h.rect('i302')));
    await h.tick();
    expect(h.ops()).toEqual([]);
    expect(selected(h)).toEqual([]);
    expect(tool('付箋').getAttribute('aria-pressed')).toBe('true');
  });

  it('adds a note on a double click on the empty canvas only', async () => {
    const h = await full();
    fireEvent.dblClick(screen.getByRole('group', { name: '議題：告知' }), h.client(inside(h.rect('i102'))));
    await h.tick();
    expect(h.ops()).toEqual([]);
    fireEvent.dblClick(h.region, h.client(far));
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'note', text: 'メモ', parentId: '', pos: { x: far.x - 112, y: far.y - 28 } }]);
  });

  it('leaves selection and editor alone when the note could not be added', async () => {
    const h = await full();
    h.backend.fail.ops = 500;
    fireEvent.dblClick(h.region, h.client(far));
    await h.tick();
    expect(h.ops()).toHaveLength(1);
    expect(selected(h)).toEqual([]);
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('does not start the editor when the server accepts without returning the note', async () => {
    const h = await full();
    h.backend.onOp = () => ({ status: 200, outcome: { ok: true } as never });
    fireEvent.dblClick(h.region, h.client(far));
    await h.tick();
    expect(selected(h)).toEqual([]);
  });
});

describe('MapView: connecting cards', () => {
  const connect = async (h: MapHarness): Promise<void> => {
    await h.user.click(tool('線'));
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    await h.tick();
  };

  it('connects two cards: pick the source, pick the target, choose the relation', async () => {
    const h = await full();
    await h.user.click(tool('線'));
    expect(tool('線').getAttribute('aria-pressed')).toBe('true');
    expect(hint()).toBe('つなぐ元のカードをクリックしてください（Esc で中止）');
    expect(boxOf('選択肢：段階リリース').hasAttribute('data-offered')).toBe(false);
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    await h.tick();
    expect(hint()).toBe('つなぐ先のカードをクリックしてください（Esc で中止）');
    expect(selected(h)).toEqual([]);
    expect(boxOf('選択肢：一斉リリース').getAttribute('data-offered')).toBe('true');
    expect(boxOf('前提・事実：審査は 2 営業日').getAttribute('data-offered')).toBe('true');
    const press = h.client(inside(h.rect('i301')));
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    const dialog = screen.getByRole('dialog', { name: '関係の種類' });
    const anchor = popAnchor({ x: press.clientX - ORIGIN.x, y: press.clientY - ORIGIN.y }, SIZE);
    expect(dialog.style.left).toBe(`${anchor.at.x}px`);
    expect(dialog.style.top).toBe(`${anchor.at.y}px`);
    expect(dialog.getAttribute('data-up')).toBe(String(anchor.up));
    expect(within(dialog).getByText('どういう関係ですか？')).toBeTruthy();
    const choices = within(dialog).getAllByRole('button');
    expect(choices.map((choice) => choice.querySelector('b')?.textContent)).toEqual(['対立', '支持', 'ブロック', '派生', '応答']);
    expect(choices.map((choice) => choice.querySelector('[data-type]')?.getAttribute('data-type'))).toEqual(['opposes', 'supports', 'blocks', 'leads', 'answers']);
    expect(within(dialog).getByText('根拠として支えている')).toBeTruthy();
    expect(document.activeElement).toBe(choices[0]);
    expect(screen.queryByRole('group', { name: '選択中のカード' })).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: /ブロック/ }));
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'link', from: 'i601', to: 'i301', linkType: 'blocks' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(tool('線').getAttribute('aria-pressed')).toBe('false');
    expect(hint()).toBe('');
    expect(screen.getByRole('button', { name: 'ブロック：審査は 2 営業日 → 一斉リリース' })).toBeTruthy();
  });

  it('does not offer relation types that already join the two cards, nor targets with none left', async () => {
    const all = (['opposes', 'blocks', 'leads', 'answers'] as const).map((linkType, index) => makeItem({ id: `i92${index}`, kind: 'link', text: '', linkType, from: 'i601', to: 'i302', order: 50 + index }));
    const h = await showMap([...board(), ...all, makeItem({ id: 'i929', kind: 'link', text: '', linkType: 'supports', from: 'i601', to: 'i301', order: 60 })]);
    await connect(h);
    expect(boxOf('選択肢：段階リリース').getAttribute('data-offered')).toBe('false');
    expect(boxOf('選択肢：一斉リリース').getAttribute('data-offered')).toBe('true');
    h.down(card('選択肢：段階リリース'), inside(h.rect('i302')));
    await h.tick();
    expect(screen.queryByRole('dialog')).toBeNull();
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    await h.tick();
    expect(screen.queryByRole('dialog')).toBeNull();
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    expect(within(screen.getByRole('dialog', { name: '関係の種類' })).getAllByRole('button').map((choice) => choice.querySelector('b')?.textContent)).toEqual(['対立', 'ブロック', '派生', '応答']);
  });

  it('draws a line from the source to the pointer until the target is chosen', async () => {
    const h = await full();
    h.move(far);
    await h.tick();
    const rubber = (): Element | undefined => h.region.querySelector('[data-part="rubber"]') ?? undefined;
    expect(rubber()).toBeUndefined();
    await connect(h);
    expect(rubber()).toBeUndefined();
    const frames = h.env.requested;
    h.move({ x: 700, y: 90 });
    h.move({ x: 720.5, y: 95 });
    expect(h.env.requested).toBe(frames + 1);
    await h.tick();
    const centre = centerOf(h.rect('i601'));
    expect(rubber()?.getAttribute('d')).toBe(`M${centre.x},${centre.y} L720.5,95`);
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    expect(rubber()).toBeUndefined();
  });

  it('links issues and topics too', async () => {
    const h = await full();
    await h.user.click(tool('線'));
    h.down(screen.getByRole('heading', { name: '誰が書くか' }), inside(h.rect('i203')));
    h.down(screen.getByRole('heading', { name: 'リリース日' }), inside(h.rect('i101'), 10, -30));
    await h.tick();
    await h.user.click(within(screen.getByRole('dialog', { name: '関係の種類' })).getByRole('button', { name: /派生/ }));
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'link', from: 'i203', to: 'i101', linkType: 'leads' }]);
  });

  it('starts from the selected card, also from the selection bar', async () => {
    const h = await full();
    await h.user.click(card('前提・事実：審査は 2 営業日'));
    await h.user.click(within(bar()).getByRole('button', { name: '他のカードとつなぐ' }));
    expect(tool('線').getAttribute('aria-pressed')).toBe('true');
    expect(hint()).toBe('つなぐ先のカードをクリックしてください（Esc で中止）');
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    expect(screen.getByRole('dialog', { name: '関係の種類' })).toBeTruthy();
  });

  it('closes the dialog with Esc, then leaves the tool with Esc; a click on the empty canvas or on the tool leaves it too', async () => {
    const h = await full();
    await connect(h);
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    await h.user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(tool('線').getAttribute('aria-pressed')).toBe('true');
    expect(hint()).toBe('つなぐ先のカードをクリックしてください（Esc で中止）');
    await h.user.keyboard('{Escape}');
    expect(tool('線').getAttribute('aria-pressed')).toBe('false');
    expect(boxOf('選択肢：一斉リリース').hasAttribute('data-offered')).toBe(false);
    expect(h.ops()).toEqual([]);

    await connect(h);
    h.down(h.region, far);
    await h.tick();
    expect(tool('線').getAttribute('aria-pressed')).toBe('false');
    await h.user.click(tool('線'));
    expect(hint()).toBe('つなぐ元のカードをクリックしてください（Esc で中止）');
    await h.user.click(tool('線'));
    expect(tool('線').getAttribute('aria-pressed')).toBe('false');
    expect(tool('選択').getAttribute('aria-pressed')).toBe('true');
  });

  it('forgets a half-made connection when the tool is left', async () => {
    const h = await full();
    await connect(h);
    h.move({ x: 700, y: 90 });
    await h.tick();
    h.down(card('選択肢：一斉リリース'), inside(h.rect('i301')));
    await h.tick();
    await h.user.click(tool('選択'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await h.user.click(tool('線'));
    h.move({ x: 700, y: 90 });
    await h.tick();
    expect(hint()).toBe('つなぐ元のカードをクリックしてください（Esc で中止）');
    expect(h.region.querySelector('[data-part="rubber"]')).toBeNull();
  });
});

describe('MapView: relations', () => {
  it('opens a relation’s details at its middle, emphasises it, and removes it on request', async () => {
    const h = await full();
    const routes = routeEdges(viewOf(h.store.getState().board?.items ?? []), h.layout());
    const edge = screen.getByRole('button', { name: /^対立/ });
    await h.user.click(card('前提・事実：審査は 2 営業日'));
    fireEvent.click(edge);
    expect(edge.getAttribute('aria-pressed')).toBe('true');
    expect(edge.getAttribute('data-emphasis')).toBe('true');
    expect(within(edge).getByText('対立')).toBeTruthy();
    expect(edge.querySelector('circle')).toBeNull();
    expect(screen.getByRole('button', { name: /^ブロック/ }).getAttribute('aria-pressed')).toBe('false');
    expect(selected(h)).toEqual([]);
    const dialog = screen.getByRole('dialog', { name: '関係' });
    const vp = h.camera();
    const anchor = popAnchor({ x: (routes[0]?.labelPoint.x ?? 0) + vp.x, y: (routes[0]?.labelPoint.y ?? 0) + vp.y }, SIZE);
    expect(dialog.style.left).toBe(`${anchor.at.x}px`);
    expect(dialog.style.top).toBe(`${anchor.at.y}px`);
    expect(dialog.getAttribute('data-up')).toBe(String(anchor.up));
    expect(within(dialog).getByText('対立')).toBeTruthy();
    expect(dialog.querySelector('[data-type]')?.getAttribute('data-type')).toBe('opposes');
    expect(within(dialog).getByText('露出が大きい ⇄ 影響を抑えられる')).toBeTruthy();
    expect(within(dialog).getByText('AI が抽出した関係')).toBeTruthy();
    const remove = within(dialog).getByRole('button', { name: 'この関係を外す' });
    expect(document.activeElement).toBe(remove);
    await h.user.click(remove);
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'delete', id: 'i801', baseVersion: 1 }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /^対立/ })).toBeNull();
  });

  it.each(['Enter', ' '])('opens the details with the keyboard (%s) and says who made the relation', async (key) => {
    const h = await full();
    expect(fireEvent.keyDown(screen.getByRole('button', { name: /^応答/ }), { key })).toBe(false);
    expect(within(screen.getByRole('dialog', { name: '関係' })).getByText('人が追加した関係')).toBeTruthy();
    expect(screen.queryByRole('form')).toBeNull();
    expect(h.region.getAttribute('data-grab')).toBe('false');
  });

  it('ignores other keys on a relation', async () => {
    const h = await full();
    expect(fireEvent.keyDown(screen.getByRole('button', { name: /^応答/ }), { key: 'x' })).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('emphasises the relations of the selected cards and names them', async () => {
    const h = await full();
    await h.user.click(card('賛成の根拠：影響を抑えられる'));
    expect(screen.getByRole('button', { name: /^対立/ }).getAttribute('data-emphasis')).toBe('true');
    expect(screen.getByRole('button', { name: /^応答/ }).getAttribute('data-emphasis')).toBe('true');
    expect(within(screen.getByRole('button', { name: /^応答/ })).getByText('応答')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^支持/ }).getAttribute('data-emphasis')).toBe('false');
    await h.user.click(card('前提・事実：審査は 2 営業日'));
    expect(screen.getByRole('button', { name: /^支持/ }).getAttribute('data-emphasis')).toBe('true');
    expect(screen.getByRole('button', { name: /^対立/ }).getAttribute('data-emphasis')).toBe('false');
  });

  it('closes the details on Esc or a click on the empty canvas, and removes the relation with Delete', async () => {
    const h = await full();
    fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
    await h.user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
    click(h, h.region, far);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
    h.region.focus();
    await h.user.keyboard('{Delete}');
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'delete', id: 'i802', baseVersion: 1 }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('follows the relation while it reroutes during a drag', async () => {
    const h = await full();
    const f1 = h.rect('i601');
    const before = screen.getByRole('button', { name: /^支持/ }).querySelector('path')?.getAttribute('d');
    h.down(card('前提・事実：審査は 2 営業日'), inside(f1));
    h.move(inside(f1, 300, 100));
    await h.tick();
    const during = screen.getByRole('button', { name: /^支持/ }).querySelector('path')?.getAttribute('d');
    expect(during).not.toBe(before);
    const minimapCard = [...screen.getByRole('group', { name: 'ミニマップ' }).querySelectorAll('[data-kind="fact"]')][0];
    expect(minimapCard?.getAttribute('x')).toBe(String(f1.x + 290));
  });
});

describe('MapView: replay is read-only', () => {
  const replaying = async (): Promise<MapHarness> => {
    const items = board();
    const h = await showMap(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items), makeEvent(2, []));
        await store.loadEvents();
        store.replayTo(1);
      },
    });
    await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
    return h;
  };

  it('selects but does not move, add, connect or delete', async () => {
    const h = await replaying();
    const rect = h.rect('i601');
    await h.drag(card('前提・事実：審査は 2 営業日'), inside(rect), inside(rect, 300, 200));
    expect(placeOf(boxOf('前提・事実：審査は 2 営業日'))).toEqual({ x: rect.x, y: rect.y, k: 1 });
    expect(h.env.captured).toEqual([]);
    expect(selected(h)).toEqual(['i601']);
    expect(within(bar()).queryByRole('button', { name: '他のカードとつなぐ' })).toBeNull();
    expect(within(bar()).queryByRole('toolbar')).toBeNull();
    click(h, card('賛成の根拠：露出が大きい'), inside(h.rect('i401')), { shiftKey: true });
    expect(within(bar()).getByText('2 件選択')).toBeTruthy();
    expect(within(bar()).queryByRole('button')).toBeNull();
    fireEvent.dblClick(h.region, h.client(far));
    h.region.focus();
    await h.user.keyboard('n');
    expect(h.region.getAttribute('data-tool')).toBe('select');
    await h.user.keyboard('c');
    expect(h.region.getAttribute('data-tool')).toBe('select');
    await h.user.keyboard('{Delete}');
    await h.user.keyboard('h');
    expect(h.region.getAttribute('data-tool')).toBe('hand');
    await h.user.keyboard('v');
    expect(h.region.getAttribute('data-tool')).toBe('select');
    await h.tick();
    expect(h.backend.ops).toEqual([]);
    expect(selected(h)).toEqual(['i601', 'i401']);
  });

  it('shows a relation’s details without the way to remove it', async () => {
    await replaying();
    fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
    const dialog = screen.getByRole('dialog', { name: '関係' });
    expect(within(dialog).queryByRole('button')).toBeNull();
  });

  it('falls back to the select tool when a replay starts while an editing tool is active', async () => {
    const items = board();
    const h = await showMap(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items), makeEvent(2, []));
        await store.loadEvents();
      },
    });
    await h.user.click(tool('付箋'));
    h.store.replayTo(1);
    await h.tick();
    expect(h.region.getAttribute('data-tool')).toBe('select');
    expect(hint()).toBe('');
    h.down(h.region, far);
    await h.tick();
    expect(h.backend.ops).toEqual([]);
    h.store.replayTo(null);
    await h.tick();
    await h.user.click(tool('手のひら'));
    h.store.replayTo(1);
    await h.tick();
    expect(h.region.getAttribute('data-tool')).toBe('hand');
  });
});

describe('MapView: popovers near the edges', () => {
  it('opens a relation’s details above it near the bottom edge and keeps it inside the canvas sideways', async () => {
    const h = await full();
    const routes = routeEdges(viewOf(h.store.getState().board?.items ?? []), h.layout());
    const at = routes.find((route) => route.id === 'i802')?.labelPoint ?? { x: 0, y: 0 };
    // bring the relation's middle to the bottom-left corner
    const vp = h.camera();
    fireEvent.wheel(h.region, { deltaX: at.x + vp.x - 20, deltaY: at.y + vp.y - (SIZE.h - 30) });
    await h.tick();
    fireEvent.click(screen.getByRole('button', { name: /^支持/ }));
    const dialog = screen.getByRole('dialog', { name: '関係' });
    expect(dialog.getAttribute('data-up')).toBe('true');
    expect(parseFloat(dialog.style.left)).toBeCloseTo(POP_INSET_X, 3);
    expect(parseFloat(dialog.style.top)).toBeCloseTo(SIZE.h - 30, 3);
  });

  it('opens the relation picker above the pointer near the bottom edge', async () => {
    const h = await full();
    const o1 = h.rect('i301');
    const vp = h.camera();
    fireEvent.wheel(h.region, { deltaX: 0, deltaY: o1.y + vp.y - (SIZE.h - 60) });
    await h.tick();
    await h.user.click(tool('線'));
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    h.down(card('選択肢：一斉リリース'), inside(o1));
    await h.tick();
    expect(screen.getByRole('dialog', { name: '関係の種類' }).getAttribute('data-up')).toBe('true');
  });
});

describe('MapView: editing in view', () => {
  it('keeps the card being edited in view when its editor makes it taller', async () => {
    const h = await full();
    const p1 = h.rect('i401');
    const vp = h.camera();
    // the card sits just above the bottom edge
    fireEvent.wheel(h.region, { deltaX: 0, deltaY: p1.y + p1.h + vp.y - (SIZE.h - 5) });
    await h.tick();
    const before = h.camera();
    await h.user.dblClick(card('賛成の根拠：露出が大きい'));
    await h.tick();
    expect(h.camera()).toEqual(before);
    h.env.heights.set('i401', 260);
    await h.tick();
    const grown = { ...p1, h: 260 };
    expect(h.camera()).toEqual(near(focusOn(before, grown, SIZE)));
    expect(h.camera()).not.toEqual(near(before));
    // moving away while editing is respected until the editor changes size again
    fireEvent.wheel(h.region, { deltaX: 0, deltaY: -300 });
    await h.tick();
    const away = h.camera();
    await h.tick();
    expect(h.camera()).toEqual(away);
    h.env.heights.set('i401', 300);
    await h.tick();
    expect(h.camera()).not.toEqual(away);
  });

  it('does the same for the next card that is edited', async () => {
    const h = await full();
    h.store.startEdit('i305');
    await h.tick();
    const there = h.camera();
    h.store.startEdit('i701');
    await h.tick();
    expect(h.camera()).not.toEqual(there);
    h.store.stopEdit();
    await h.tick();
    const after = h.camera();
    h.store.startEdit('i701');
    await h.tick();
    expect(h.camera()).toEqual(after);
  });
});

describe('MapView: world coordinates', () => {
  it('converts pointer positions with the canvas offset and the camera', async () => {
    const h = await showMap(board());
    const vp = h.camera();
    expect(screenToWorld(vp, { x: 0, y: 0 }).x).not.toBe(0);
  });
});
