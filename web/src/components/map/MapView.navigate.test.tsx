// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { minimapModel, minimapPointToWorld } from '../../map/minimap.js';
import { applyWheel, centerOn, fit, panBy, pinchMove, pinchStart, visibleRect, zoomStep, zoomTo, type Viewport } from '../../map/viewport.js';
import { wheelInput } from './camera.js';
import { board, card, inside, near, ORIGIN, showMap, SIZE, type MapHarness } from './map.test.kit.js';
import { MINI } from './Minimap.js';

const follow = (): string | null => screen.getByRole('button', { name: 'ライブ追従' }).getAttribute('aria-pressed');
const at = (x: number, y: number, extra: object = {}) => ({ pointerId: 1, button: 0, clientX: x + ORIGIN.x, clientY: y + ORIGIN.y, ...extra });
/** A spot of open canvas (above the first topic's title). */
const open = (h: MapHarness) => h.client({ x: -300, y: -300 });

describe('MapView: moving around', () => {
  it('pans when the empty canvas is dragged, drawing once per frame and capturing the pointer', async () => {
    const h = await showMap(board());
    const start = h.camera();
    const frames = h.env.requested;
    fireEvent.pointerDown(h.region, at(500, 300));
    expect(h.region.getAttribute('data-panning')).toBe('false');
    fireEvent.pointerMove(h.region, at(530, 340));
    fireEvent.pointerMove(h.region, at(560, 380));
    expect(h.env.requested).toBe(frames + 1);
    expect(h.camera()).toEqual(near(start));
    await h.tick();
    expect(h.camera()).toEqual(near(panBy(start, 60, 80)));
    expect(h.region.getAttribute('data-panning')).toBe('true');
    expect(h.region.getAttribute('data-glide')).toBe('false');
    expect(h.env.captured).toEqual([1]);
    expect(follow()).toBe('false');
    fireEvent.pointerMove(h.region, at(400, 300));
    await h.tick();
    expect(h.env.captured).toEqual([1]);
    fireEvent.pointerUp(h.region, at(400, 300));
    expect(h.region.getAttribute('data-panning')).toBe('false');
    expect(h.camera()).toEqual(near(panBy(start, -100, 0)));
    fireEvent.pointerMove(h.region, at(100, 100));
    await h.tick();
    expect(h.camera()).toEqual(near(panBy(start, -100, 0)));
  });

  it.each([
    [3.9, 0, false],
    [0, 3.9, false],
    [4, 0, true],
    [0, -4, true],
    [3, 3, true],
  ])('treats a press that moved by (%d, %d) px as a drag: %s', async (dx, dy, moved) => {
    const h = await showMap(board());
    const start = h.camera();
    fireEvent.pointerDown(h.region, at(500, 300));
    fireEvent.pointerMove(h.region, at(500 + dx, 300 + dy));
    await h.tick();
    expect(h.env.captured).toEqual(moved ? [1] : []);
    expect(h.camera()).toEqual(near(moved ? panBy(start, dx, dy) : start));
    expect(follow()).toBe(String(!moved));
  });

  it('pans on a plain wheel and zooms around the pointer with ctrl or ⌘, once per frame', async () => {
    const h = await showMap(board());
    let vp: Viewport = h.camera();
    const frames = h.env.requested;
    const wheel = (init: { deltaX?: number; deltaY?: number; deltaMode?: number; ctrlKey?: boolean; metaKey?: boolean }): boolean => {
      const input = { deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false, ...init };
      vp = applyWheel(vp, wheelInput(input, { x: 420, y: 260 }));
      return fireEvent.wheel(h.region, { ...input, clientX: 420 + ORIGIN.x, clientY: 260 + ORIGIN.y });
    };
    expect(wheel({ deltaX: 30, deltaY: 50 })).toBe(false);
    wheel({ deltaY: -120, ctrlKey: true });
    wheel({ deltaY: 3, deltaMode: 1 });
    wheel({ deltaY: 40, metaKey: true });
    expect(h.env.requested).toBe(frames + 1);
    await h.tick();
    expect(h.camera()).toEqual(near(vp));
    expect(follow()).toBe('false');
    expect(h.region.getAttribute('data-glide')).toBe('false');
  });

  it('leaves the wheel alone over the controls that float above the canvas', async () => {
    const h = await showMap(board());
    const start = h.camera();
    expect(fireEvent.wheel(screen.getByRole('toolbar', { name: 'マップの道具' }), { deltaY: 100 })).toBe(true);
    await h.tick();
    expect(h.camera()).toEqual(near(start));
    expect(follow()).toBe('true');
  });

  it('zooms and pans with two fingers', async () => {
    const h = await showMap(board());
    const start = h.camera();
    fireEvent.pointerDown(h.region, at(300, 300, { pointerId: 1 }));
    fireEvent.pointerDown(h.region, at(500, 300, { pointerId: 2 }));
    fireEvent.pointerMove(h.region, at(250, 320, { pointerId: 1 }));
    fireEvent.pointerMove(h.region, at(650, 340, { pointerId: 2 }));
    await h.tick();
    const pinch = pinchStart(start, { x: 300, y: 300 }, { x: 500, y: 300 });
    const pinched = pinchMove(pinch, { x: 250, y: 320 }, { x: 650, y: 340 });
    expect(h.camera()).toEqual(near(pinched));
    expect(follow()).toBe('false');
    // a pointer that was never pressed changes nothing
    fireEvent.pointerMove(h.region, at(10, 10, { pointerId: 9 }));
    await h.tick();
    expect(h.camera()).toEqual(near(pinched));
    // one finger lifted: the other one neither zooms nor pans
    fireEvent.pointerUp(h.region, at(650, 340, { pointerId: 2 }));
    fireEvent.pointerMove(h.region, at(100, 100, { pointerId: 1 }));
    await h.tick();
    expect(h.camera()).toEqual(near(pinched));
    // and a new second finger starts a fresh pinch from where the fingers are now
    fireEvent.pointerDown(h.region, at(300, 100, { pointerId: 3 }));
    fireEvent.pointerMove(h.region, at(500, 100, { pointerId: 3 }));
    await h.tick();
    expect(h.camera()).toEqual(near(pinchMove(pinchStart(pinched, { x: 100, y: 100 }, { x: 300, y: 100 }), { x: 100, y: 100 }, { x: 500, y: 100 })));
  });

  it('three fingers are not a second pinch', async () => {
    const h = await showMap(board());
    const start = h.camera();
    fireEvent.pointerDown(h.region, at(300, 300, { pointerId: 1 }));
    fireEvent.pointerDown(h.region, at(500, 300, { pointerId: 2 }));
    fireEvent.pointerDown(h.region, at(900, 500, { pointerId: 3 }));
    fireEvent.pointerUp(h.region, at(900, 500, { pointerId: 3 }));
    fireEvent.pointerMove(h.region, at(600, 300, { pointerId: 2 }));
    await h.tick();
    expect(h.camera()).toEqual(near(pinchMove(pinchStart(start, { x: 300, y: 300 }, { x: 500, y: 300 }), { x: 300, y: 300 }, { x: 600, y: 300 })));
  });

  it('zooms with the zoom controls around the middle of the canvas, gliding', async () => {
    const h = await showMap(board());
    const zoom = screen.getByRole('group', { name: 'ズーム' });
    let vp = h.camera();
    expect(within(zoom).getByRole('button', { name: `表示倍率 ${Math.round(vp.k * 100)}%（押すと 100%）` }).textContent).toBe(`${Math.round(vp.k * 100)}%`);
    await h.user.click(within(zoom).getByRole('button', { name: '拡大' }));
    vp = zoomStep(vp, SIZE, 1);
    expect(h.camera()).toEqual(near(vp));
    expect(h.region.getAttribute('data-glide')).toBe('true');
    expect(follow()).toBe('false');
    await h.user.click(within(zoom).getByRole('button', { name: '縮小' }));
    await h.user.click(within(zoom).getByRole('button', { name: '縮小' }));
    vp = zoomStep(zoomStep(vp, SIZE, -1), SIZE, -1);
    expect(h.camera()).toEqual(near(vp));
    await h.user.click(within(zoom).getByRole('button', { name: /表示倍率/ }));
    expect(h.camera()).toEqual(near(zoomTo(vp, { x: SIZE.w / 2, y: SIZE.h / 2 }, 1)));
    expect(within(zoom).getByRole('button', { name: '表示倍率 100%（押すと 100%）' })).toBeTruthy();
    await h.user.click(within(zoom).getByRole('button', { name: '全体を表示' }));
    expect(h.camera()).toEqual(near(fit(h.layout().bounds, SIZE)));
  });

  it('shows the board and the visible part in the minimap and moves the view where it is pressed or dragged', async () => {
    const h = await showMap(board());
    const start = h.camera();
    const mini = within(screen.getByRole('group', { name: 'ミニマップ' }));
    const svg = screen.getByRole('group', { name: 'ミニマップ' }).querySelector('svg') as SVGElement;
    const layout = h.layout();
    const model = minimapModel(layout, start, SIZE, MINI);
    expect(svg.getAttribute('viewBox')?.split(' ').map(Number)).toEqual([model.origin.x, model.origin.y, MINI.w / model.scale, MINI.h / model.scale].map((n) => expect.closeTo(n, 3)));
    expect(svg.getAttribute('width')).toBe('196');
    expect(svg.getAttribute('height')).toBe('100');
    const parts = (part: string): Element[] => [...svg.querySelectorAll(`[data-part="${part}"]`)];
    expect(parts('topic').map((rect) => [rect.getAttribute('x'), rect.getAttribute('width'), rect.getAttribute('data-status')])).toEqual(layout.frames.map((frame, index) => [String(frame.x), String(frame.w), ['active', 'pending'][index]]));
    expect(parts('topic').map((rect) => [rect.getAttribute('y'), rect.getAttribute('height')])).toEqual(layout.frames.map((frame) => [String(frame.y), String(frame.h)]));
    expect(parts('card')).toHaveLength(layout.cards.size);
    const note = layout.cards.get('i701');
    expect(parts('card').some((rect) => rect.getAttribute('data-kind') === 'note' && rect.getAttribute('x') === String(note?.x) && rect.getAttribute('y') === String(note?.y) && rect.getAttribute('width') === '224' && rect.getAttribute('height') === '80')).toBe(true);
    const seen = visibleRect(start, SIZE);
    const view = parts('view')[0] as Element;
    expect(['x', 'y', 'width', 'height'].map((name) => Number(view.getAttribute(name)))).toEqual([seen.x, seen.y, seen.w, seen.h].map((n) => expect.closeTo(n, 1)));
    expect(mini).toBeTruthy();

    const press = (x: number, y: number) => ({ pointerId: 4, clientX: 700 + x, clientY: 400 + y });
    const centredOn = (x: number, y: number): Viewport => centerOn(start, { ...minimapPointToWorld(model, { x, y }), w: 0, h: 0 }, SIZE);
    fireEvent.pointerMove(svg, press(10, 10));
    await h.tick();
    expect(h.camera()).toEqual(near(start));
    fireEvent.pointerDown(svg, press(40, 30));
    await h.tick();
    expect(h.camera()).toEqual(near(centredOn(40, 30)));
    expect(h.env.captured).toEqual([4]);
    expect(follow()).toBe('false');
    expect(h.region.getAttribute('data-glide')).toBe('false');
    fireEvent.pointerMove(svg, press(120, 60));
    await h.tick();
    expect(h.camera()).toEqual(near(centredOn(120, 60)));
    fireEvent.pointerUp(svg, press(120, 60));
    fireEvent.pointerMove(svg, press(20, 20));
    await h.tick();
    expect(h.camera()).toEqual(near(centredOn(120, 60)));
    fireEvent.pointerDown(svg, press(50, 50));
    fireEvent.pointerCancel(svg, press(50, 50));
    fireEvent.pointerMove(svg, press(20, 20));
    await h.tick();
    expect(h.camera()).toEqual(near(centredOn(50, 50)));
  });

  it('pans with the hand tool even when the press starts on a card', async () => {
    const h = await showMap(board());
    await h.user.click(within(screen.getByRole('toolbar', { name: 'マップの道具' })).getByRole('button', { name: '手のひら' }));
    expect(h.region.getAttribute('data-tool')).toBe('hand');
    expect(h.region.getAttribute('data-grab')).toBe('true');
    const start = h.camera();
    await h.drag(card('選択肢：段階リリース'), inside(h.rect('i302')), inside(h.rect('i302'), 110, 60));
    expect(h.ops()).toEqual([]);
    expect(h.camera().x).not.toBeCloseTo(start.x, 0);
    expect(card('選択肢：段階リリース').getAttribute('data-selected')).toBe('false');
  });

  it('pans with the middle button, and ignores the right button', async () => {
    const h = await showMap(board());
    const start = h.camera();
    const where = open(h);
    fireEvent.pointerDown(card('選択肢：段階リリース'), { pointerId: 1, button: 2, ...where });
    fireEvent.pointerMove(h.region, { pointerId: 1, clientX: where.clientX + 50, clientY: where.clientY });
    await h.tick();
    expect(h.camera()).toEqual(near(start));
    expect(card('選択肢：段階リリース').getAttribute('data-selected')).toBe('false');
    fireEvent.pointerUp(h.region, { pointerId: 1, ...where });
    fireEvent.pointerDown(card('選択肢：段階リリース'), { pointerId: 1, button: 1, ...where });
    fireEvent.pointerMove(h.region, { pointerId: 1, clientX: where.clientX + 50, clientY: where.clientY });
    await h.tick();
    expect(h.camera()).toEqual(near(panBy(start, 50, 0)));
    expect(h.region.getAttribute('data-grab')).toBe('false');
  });

  it('does not let the browser scroll the canvas', async () => {
    const h = await showMap(board());
    h.region.scrollTop = 40;
    h.region.scrollLeft = 30;
    fireEvent.scroll(h.region);
    expect([h.region.scrollTop, h.region.scrollLeft]).toEqual([0, 0]);
  });

  it('stops watching sizes and cancels a pending frame when it goes away', async () => {
    const h = await showMap(board());
    const watching = h.env.watching();
    expect(watching).toBeGreaterThan(10);
    fireEvent.wheel(h.region, { deltaY: 10 });
    expect(h.env.frames).toHaveLength(1);
    h.unmount();
    expect(h.env.watching()).toBe(0);
    expect(h.env.stopped).toBe(watching);
    expect(h.env.frames).toHaveLength(0);
    expect(h.env.cancelled).toBe(1);
  });

  it('goes away quietly when no frame is pending', async () => {
    const h = await showMap(board());
    h.unmount();
    expect(h.env.cancelled).toBe(0);
  });
});
