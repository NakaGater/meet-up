// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeItem } from '../../harness.test.kit.js';
import { FOLLOW_QUIET_MS } from '../../map/follow.js';
import { fit, focusOn } from '../../map/viewport.js';
import { hueOf, viewOf } from '../../model.js';
import { followCamera, FRAME_MARGIN, liveCamera } from './camera.js';
import { board, boxOf, card, inside, near, placeOf, showMap, SIZE, type MapHarness } from './map.test.kit.js';
import { PULSE_MS } from './MapView.js';

const follow = (): HTMLElement => screen.getByRole('button', { name: 'ライブ追従' });
const added = (over: object = {}): ReturnType<typeof makeItem> => makeItem({ id: 'i909', kind: 'risk', text: '新しいリスク', parentId: 'i203', order: 30, ...over });
const change = async (h: MapHarness, items: Array<ReturnType<typeof makeItem>>, by = 'AI'): Promise<void> => {
  h.backend.change(items, undefined, by);
  await h.tick();
};
/** The positioned element around some words of the peers' layer (outline of a selection, pointer with a name). */
const placed = (words: string): HTMLElement => screen.getByText(words).closest('[style]') as HTMLElement;

describe('MapView: what others change', () => {
  it('marks a card the AI just added, for a while', async () => {
    const h = await showMap(board());
    expect(boxOf('選択肢：広報').hasAttribute('data-pulse')).toBe(false);
    await change(h, [added()]);
    expect(boxOf('リスク：新しいリスク').getAttribute('data-pulse')).toBe('new');
    expect(boxOf('選択肢：広報').hasAttribute('data-pulse')).toBe(false);
    await h.advance(PULSE_MS - 1);
    expect(boxOf('リスク：新しいリスク').getAttribute('data-pulse')).toBe('new');
    await h.advance(1);
    expect(boxOf('リスク：新しいリスク').hasAttribute('data-pulse')).toBe(false);
  });

  it('marks a rewritten card as changed, and keeps earlier marks until their own time is up', async () => {
    const h = await showMap(board());
    await change(h, [added()]);
    await h.advance(1000);
    const o5 = h.store.getState().board?.items.find((item) => item.id === 'i305');
    await change(h, [{ ...o5, text: '広報チーム', version: 2 } as ReturnType<typeof makeItem>]);
    expect(boxOf('選択肢：広報チーム').getAttribute('data-pulse')).toBe('changed');
    expect(boxOf('リスク：新しいリスク').getAttribute('data-pulse')).toBe('new');
    await h.advance(PULSE_MS - 1000);
    expect(boxOf('リスク：新しいリスク').hasAttribute('data-pulse')).toBe(false);
    expect(boxOf('選択肢：広報チーム').getAttribute('data-pulse')).toBe('changed');
    await h.advance(1000);
    expect(boxOf('選択肢：広報チーム').hasAttribute('data-pulse')).toBe(false);
  });

  it('does not mark what I changed myself', async () => {
    const h = await showMap(board());
    await change(h, [added({ updatedBy: '田中' })], '田中');
    expect(boxOf('リスク：新しいリスク').hasAttribute('data-pulse')).toBe(false);
    const before = h.env.requested;
    await h.advance(PULSE_MS);
    expect(h.env.requested).toBe(before);
  });

  it('marks nothing in a replay, nor when it ends', async () => {
    const { makeEvent } = await import('../../harness.test.kit.js');
    const items = board();
    const h = await showMap(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items.slice(0, 8)), makeEvent(2, items));
        await store.loadEvents();
      },
    });
    h.store.replayTo(1);
    await h.tick();
    h.store.replayTo(2);
    await h.tick();
    expect(h.region.querySelector('[data-pulse]')).toBeNull();
    h.store.replayTo(null);
    await h.tick();
    expect(h.region.querySelector('[data-pulse]')).toBeNull();
  });
});

describe('MapView: live follow', () => {
  it('pans to what was just added while following, gliding, and keeps following', async () => {
    const h = await showMap(board());
    const before = h.camera();
    await change(h, [added()]);
    const expected = followCamera(h.layout(), ['i909'], { vp: before, size: SIZE, busy: false, lastManualAt: undefined, now: 0 });
    expect(expected).not.toBeUndefined();
    expect(h.camera()).toEqual(near(expected as typeof before));
    expect(h.region.getAttribute('data-glide')).toBe('true');
    expect(follow().getAttribute('aria-pressed')).toBe('true');
  });

  it('stays put when the change is already in view', async () => {
    const h = await showMap(board());
    const before = h.camera();
    const p2 = h.store.getState().board?.items.find((item) => item.id === 'i402');
    await change(h, [{ ...p2, text: '影響が小さい', version: 2 } as ReturnType<typeof makeItem>]);
    expect(h.camera()).toEqual(before);
  });

  it('stops following when the user moves the canvas, and does not come back by itself', async () => {
    const h = await showMap(board());
    fireEvent.wheel(h.region, { deltaY: 10, clientX: 300, clientY: 300 });
    await h.tick();
    expect(follow().getAttribute('aria-pressed')).toBe('false');
    const before = h.camera();
    await change(h, [added()]);
    await h.advance(FOLLOW_QUIET_MS * 2);
    expect(h.camera()).toEqual(before);
    // what was missed then is not followed later either
    await h.user.click(follow());
    const live = h.camera();
    await h.advance(FOLLOW_QUIET_MS);
    await h.tick();
    expect(h.camera()).toEqual(live);
  });

  it('returns to where the meeting is when following is switched on again', async () => {
    const h = await showMap(board());
    const home = h.camera();
    await h.user.click(screen.getByRole('button', { name: '全体を表示' }));
    expect(h.camera()).not.toEqual(near(home));
    await h.user.click(follow());
    expect(follow().getAttribute('aria-pressed')).toBe('true');
    expect(h.camera()).toEqual(near(liveCamera(viewOf(h.store.getState().board?.items ?? []), h.layout(), SIZE)));
    expect(h.region.getAttribute('data-glide')).toBe('true');
    await h.user.click(follow());
    expect(follow().getAttribute('aria-pressed')).toBe('false');
    expect(h.camera()).toEqual(near(home));
  });

  it('leaves the canvas alone for a few seconds after the user moved it, even when following again', async () => {
    const h = await showMap(board());
    await h.user.click(screen.getByRole('button', { name: '全体を表示' }));
    await h.user.click(follow());
    const before = h.camera();
    await h.advance(FOLLOW_QUIET_MS - 1);
    await change(h, [added()]);
    expect(h.camera()).toEqual(before);
    await h.advance(1);
    await change(h, [added({ id: 'i910', text: 'もう一つ', order: 31 })]);
    expect(h.camera()).not.toEqual(before);
  });

  it('does not move the canvas under a drag or an open editor', async () => {
    const h = await showMap(board());
    const before = h.camera();
    h.down(card('前提・事実：審査は 2 営業日'), inside(h.rect('i601')));
    await change(h, [added()]);
    expect(h.camera()).toEqual(before);
    h.up(inside(h.rect('i601')));
    await h.tick();
    expect(h.camera()).toEqual(before);

    await h.user.dblClick(card('賛成の根拠：露出が大きい'));
    await change(h, [added({ id: 'i910', text: 'もう一つ', order: 31 })]);
    expect(h.camera()).toEqual(before);
  });

  it('waits for a new card to be measured before looking at it', async () => {
    const h = await showMap(board());
    const before = h.camera();
    const watch = h.env.watchSize;
    let report: (() => void) | undefined;
    h.env.watchSize = (element, callback) => {
      if (!element.querySelector('[data-id="i909"]')) return watch(element, callback);
      report = () => callback({ w: 224, h: 200 });
      return () => undefined;
    };
    h.backend.change([added()]);
    await h.settle();
    expect(h.camera()).toEqual(before);
    const { act } = await import('@testing-library/preact');
    await act(() => report?.());
    expect(h.camera()).not.toEqual(before);
  });

  it('does not follow once the meeting has ended, until asked', async () => {
    const h = await showMap(board(), { meeting: { status: 'ended' } });
    const before = h.camera();
    await change(h, [added()]);
    expect(h.camera()).toEqual(near(before));
  });
});

describe('MapView: a selection made elsewhere', () => {
  it('brings the selected card into view', async () => {
    const h = await showMap(board());
    const before = h.camera();
    h.store.select(['i305']);
    await h.tick();
    expect(h.camera()).toEqual(near(focusOn(before, h.rect('i305'), SIZE)));
    expect(h.camera()).not.toEqual(near(before));
    expect(follow().getAttribute('aria-pressed')).toBe('true');
    expect(h.region.getAttribute('data-glide')).toBe('true');
  });

  it('shows a selected topic whole', async () => {
    const h = await showMap(board());
    h.store.select(['i102']);
    await h.tick();
    const t2 = h.rect('i102');
    expect(h.camera()).toEqual(near(fit({ x: t2.x - FRAME_MARGIN, y: t2.y - FRAME_MARGIN, w: t2.w + 2 * FRAME_MARGIN, h: t2.h + 2 * FRAME_MARGIN }, SIZE)));
  });

  it('stays put for a visible card, an unknown id, a cleared selection, and for what was selected on the map itself', async () => {
    const h = await showMap(board());
    const before = h.camera();
    h.store.select(['i402']);
    await h.tick();
    h.store.select(['nowhere']);
    await h.tick();
    h.store.select([]);
    await h.tick();
    expect(h.camera()).toEqual(before);
    // a card half out of view, clicked: it is not pulled under the pointer
    await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
    const p1 = h.rect('i401');
    const vp = h.camera();
    fireEvent.wheel(h.region, { deltaX: p1.x + vp.x + 100, deltaY: 0, clientX: 300, clientY: 300 });
    await h.tick();
    const there = h.camera();
    expect(p1.x + there.x).toBeLessThan(0);
    expect(p1.x + p1.w + there.x).toBeGreaterThan(0);
    await h.user.click(card('賛成の根拠：露出が大きい'));
    await h.tick();
    expect(h.store.getState().selection).toEqual(['i401']);
    expect(h.camera()).toEqual(there);
    // …but the same card selected from elsewhere later is revealed
    h.store.select([]);
    await h.tick();
    h.store.select(['i401']);
    await h.tick();
    expect(h.camera()).not.toEqual(there);
  });

  it('reveals a card selected elsewhere right after one was selected on the map', async () => {
    const h = await showMap(board());
    await h.user.click(card('賛成の根拠：影響を抑えられる'));
    const before = h.camera();
    h.store.select(['i305']);
    await h.tick();
    expect(h.camera()).not.toEqual(before);
  });
});

describe('MapView: presence', () => {
  it('tells the others where my pointer is on the board, and when it leaves', async () => {
    const h = await showMap(board());
    const sent = (): unknown => h.backend.socket().presence().at(-1);
    h.move({ x: 120.4, y: 80.6 });
    await h.advance(1000);
    expect(sent()).toEqual({ type: 'presence', cursor: { x: 120, y: 81 }, selection: '' });
    fireEvent.pointerLeave(h.region);
    await h.advance(1000);
    expect(sent()).toEqual({ type: 'presence', cursor: null, selection: '' });
  });

  it('shows the others’ pointers at constant size, and what they have selected, in their colour', async () => {
    const h = await showMap(board());
    h.backend.push({ type: 'presence', peer: 'x1', name: '佐藤', cursor: { x: 300, y: 200 }, selection: 'i302' });
    h.backend.push({ type: 'presence', peer: 'x2', name: '高橋', cursor: null, selection: 'i203' });
    h.backend.push({ type: 'presence', peer: 'x3', name: '伊藤', cursor: { x: 1, y: 2 }, selection: 'gone' });
    await h.tick();
    expect(screen.getByText('佐藤').closest('[aria-hidden="true"]')).not.toBeNull();
    const k = h.camera().k;
    expect(['佐藤が選択中', '佐藤', '高橋が選択中', '伊藤'].map((words) => screen.getAllByText(words).length)).toEqual([1, 1, 1, 1]);
    expect(screen.queryByText('伊藤が選択中')).toBeNull();
    const [outline, cursor, issue] = [placed('佐藤が選択中'), placed('佐藤'), placed('高橋が選択中')];
    const o2 = h.rect('i302');
    expect(placeOf(outline as HTMLElement)).toEqual({ x: o2.x, y: o2.y, k: 1 });
    expect([outline?.style.width, outline?.style.height]).toEqual([`${o2.w}px`, `${o2.h}px`]);
    expect(outline?.style.getPropertyValue('--h')).toBe(String(hueOf('佐藤')));
    expect(placeOf(cursor as HTMLElement)).toEqual(near({ x: 300, y: 200, k: 1 / k }));
    expect(cursor?.style.getPropertyValue('--h')).toBe(String(hueOf('佐藤')));
    expect(issue?.style.width).toBe(`${h.rect('i203').w}px`);
    expect(issue?.style.getPropertyValue('--h')).toBe(String(hueOf('高橋')));
  });
});
