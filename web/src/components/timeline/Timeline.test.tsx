// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/preact';
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { describe, expect, it } from 'vitest';
import type { BoardEvent } from '../../../../src/core/types.js';
import type { Ctx } from '../ctx.js';
import { fakeUi, makeEvent, makeItem, makeSnapshot, renderBoard, T0_MS, type BoardOptions } from '../../harness.test.kit.js';
import { Timeline } from './Timeline.js';

const topic = (id: string, status: 'active' | 'done', text: string) => makeItem({ id, kind: 'topic', status, text });
const issue = (status: 'diverging' | 'tentative' | 'decided' | 'converging') => makeItem({ id: 'i9', kind: 'issue', status, text: '上限' });
/** makeEvent(n) happens at minute n; the axis runs from 0:00 to 8:00. */
const history: BoardEvent[] = [
  makeEvent(1, [topic('t1', 'active', '予算')]),
  makeEvent(2, [issue('diverging')]),
  makeEvent(4, [issue('tentative')]),
  makeEvent(5, [topic('t1', 'done', '予算'), topic('t2', 'active', '体制')]),
  makeEvent(7, [issue('decided')]),
  makeEvent(8, [issue('converging')]),
];
const withHistory = (events: BoardEvent[] = history): BoardOptions => ({ before: (backend) => void (backend.events = events) });
const show = async (open: boolean, options: BoardOptions = withHistory(), meeting = {}) => {
  const ui = fakeUi({ timelineOpen: open });
  const h = await renderBoard((ctx) => <Timeline ctx={ctx} ui={ui} />, makeSnapshot([], { revision: 8, ...meeting }), options);
  return { ...h, ui };
};
const slider = (): HTMLElement => screen.getByRole('slider');
const value = (): Array<string | null> => ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map((name) => slider().getAttribute(name));
/** jsdom has no active pointers to capture: the track gets a recording stand-in. */
const capturing = (): number[] => {
  const captured: number[] = [];
  slider().setPointerCapture = (id: number) => void captured.push(id);
  slider().getBoundingClientRect = () => ({ left: 100, width: 800, top: 0, height: 50, right: 900, bottom: 50, x: 100, y: 0, toJSON: () => ({}) });
  return captured;
};
const toggle = (): HTMLElement => screen.getByRole('button', { name: 'タイムライン' });

describe('Timeline', () => {
  it('is folded away by default: no history is fetched', async () => {
    const h = await show(false);
    expect(screen.getByRole('contentinfo', { name: 'タイムライン' })).toBeTruthy();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('slider')).toBeNull();
    expect(h.backend.requests.filter((request) => request.includes('/events'))).toEqual([]);
    await h.user.click(toggle());
    expect(h.ui.calls).toEqual(['toggleTimeline:']);
  });
  it('loads the history when it is opened', async () => {
    function Host({ ctx }: { ctx: Ctx }): JSX.Element {
      const [open, setOpen] = useState(false);
      return <Timeline ctx={ctx} ui={fakeUi({ timelineOpen: open, toggleTimeline: () => setOpen(!open) })} />;
    }
    const h = await renderBoard((ctx) => <Host ctx={ctx} />, makeSnapshot([], { revision: 8 }), withHistory());
    await h.user.click(toggle());
    await h.settle();
    expect(h.backend.count('GET /events?after=0')).toBe(1);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(value()).toEqual(['0', '5', '5', '8:00（ライブ）']);
  });
  it('is a slider over the changes, resting on "live"', async () => {
    await show(true);
    expect(slider().getAttribute('aria-label')).toBe('会議の時間。動かすと、その時点のボードを表示します');
    expect(slider().tabIndex).toBe(0);
    expect(value()).toEqual(['0', '5', '5', '8:00（ライブ）']);
    expect(screen.queryByRole('button', { name: 'ライブに戻る' })).toBeNull();
    expect(screen.getAllByText('8:00')).toHaveLength(2);
    expect(screen.getByText('0:00')).toBeTruthy();
  });
  it('draws which topic was discussed when', async () => {
    await show(true);
    const first = screen.getByTitle('予算（1:00〜5:00）');
    const second = screen.getByTitle('体制（5:00〜8:00）');
    expect([first.textContent, first.style.left, first.style.width]).toEqual(['予算', '12.5%', '50%']);
    expect([second.textContent, second.style.left, second.style.width]).toEqual(['体制', '62.5%', '37.5%']);
  });
  it('marks tentative decisions, decisions and reversals where they happened', async () => {
    await show(true);
    const marks = screen.getAllByRole('button', { name: /：上限$/ });
    expect(marks.map((mark) => [mark.getAttribute('aria-label'), mark.title, mark.style.left])).toEqual([
      ['4:00 仮決定：上限', '4:00 仮決定：上限', '50%'],
      ['7:00 決定：上限', '7:00 決定：上限', '87.5%'],
      ['8:00 撤回：上限', '8:00 撤回：上限', '100%'],
    ]);
  });
  it('steps through the changes with the keyboard', async () => {
    const h = await show(true);
    slider().focus();
    const press = async (keys: string): Promise<Array<number | string | null>> => {
      await h.user.keyboard(keys);
      return [h.store.getState().replayAt, slider().getAttribute('aria-valuenow'), slider().getAttribute('aria-valuetext')];
    };
    expect(await press('{ArrowLeft}')).toEqual([7, '4', '7:00']);
    expect(await press('{ArrowDown}')).toEqual([5, '3', '5:00']);
    expect(await press('{ArrowUp}')).toEqual([7, '4', '7:00']);
    expect(await press('{Home}')).toEqual([1, '0', '1:00']);
    expect(await press('{ArrowRight}')).toEqual([2, '1', '2:00']);
    expect(await press('{PageUp}')).toEqual([null, '5', '8:00（ライブ）']);
    expect(await press('{PageDown}')).toEqual([1, '0', '1:00']);
    expect(await press('{End}')).toEqual([null, '5', '8:00（ライブ）']);
    expect(await press('{ArrowLeft}{ArrowRight}')).toEqual([null, '5', '8:00（ライブ）']);
  });
  it('moves ten changes at a time with PageUp / PageDown', async () => {
    const many = Array.from({ length: 30 }, (_, index) => makeEvent(index + 1, []));
    const h = await show(true, withHistory(many), { revision: 30 });
    slider().focus();
    await h.user.keyboard('{PageDown}');
    expect(h.store.getState().replayAt).toBe(20);
    await h.user.keyboard('{PageDown}{PageUp}');
    expect(h.store.getState().replayAt).toBe(20);
  });
  it('takes over the keys it uses, and no others', async () => {
    await show(true);
    expect(fireEvent.keyDown(slider(), { key: 'ArrowLeft' })).toBe(false);
    expect(fireEvent.keyDown(slider(), { key: 'End' })).toBe(false);
    const before = slider().getAttribute('aria-valuenow');
    expect(fireEvent.keyDown(slider(), { key: 'a' })).toBe(true);
    expect(slider().getAttribute('aria-valuenow')).toBe(before);
  });
  it('seeks to the change at the pointer, also while dragging', async () => {
    const h = await show(true);
    capturing();
    fireEvent.pointerDown(slider(), { clientX: 500, button: 0 });
    expect(h.store.getState().replayAt).toBe(4);
    fireEvent.pointerMove(slider(), { clientX: 310, buttons: 1 });
    expect(h.store.getState().replayAt).toBe(2);
    fireEvent.pointerMove(slider(), { clientX: 700, buttons: 0 });
    expect(h.store.getState().replayAt).toBe(2);
    fireEvent.pointerDown(slider(), { clientX: 900, button: 0 });
    expect(h.store.getState().replayAt).toBeNull();
  });
  it('is a touch scrubber too: the pointer is captured, so a drag may leave the track', async () => {
    const h = await show(true);
    const captured = capturing();
    fireEvent.pointerDown(slider(), { clientX: 500, button: 0, pointerId: 7, pointerType: 'touch' });
    expect(captured).toEqual([7]);
    expect(h.store.getState().replayAt).toBe(4);
    fireEvent.pointerMove(slider(), { clientX: 310, buttons: 1, pointerId: 7, pointerType: 'touch' });
    expect(h.store.getState().replayAt).toBe(2);
  });
  it('ignores other mouse buttons', async () => {
    const h = await show(true);
    const captured = capturing();
    fireEvent.pointerDown(slider(), { clientX: 500, button: 2, pointerId: 3 });
    expect(h.store.getState().replayAt).toBeNull();
    expect(captured).toEqual([]);
    fireEvent.pointerDown(slider(), { clientX: 500, button: 0 });
    expect(h.store.getState().replayAt).toBe(4);
  });
  it('jumps to a mark, without the press also seeking by position', async () => {
    const h = await show(true);
    slider().getBoundingClientRect = () => ({ left: 100, width: 800, top: 0, height: 50, right: 900, bottom: 50, x: 100, y: 0, toJSON: () => ({}) });
    const mark = screen.getByRole('button', { name: '4:00 仮決定：上限' });
    fireEvent.pointerDown(mark, { clientX: 200, button: 0 });
    expect(h.store.getState().replayAt).toBeNull();
    await h.user.click(screen.getByRole('button', { name: '7:00 決定：上限' }));
    expect(h.store.getState().replayAt).toBe(7);
    await h.user.click(screen.getByRole('button', { name: '8:00 撤回：上限' }));
    expect(h.store.getState().replayAt).toBeNull();
  });
  it('shows where the replay stands and leads back to live', async () => {
    const h = await show(true);
    h.store.replayTo(4);
    await h.settle();
    expect(value()).toEqual(['0', '5', '2', '4:00']);
    const head = screen.getByText('4:00');
    expect((head.closest('[style]') as HTMLElement).style.left).toBe('50%');
    await h.user.click(screen.getByRole('button', { name: 'ライブに戻る' }));
    expect(h.store.getState().replayAt).toBeNull();
    expect((screen.getAllByText('8:00')[0]?.closest('[style]') as HTMLElement).style.left).toBe('100%');
  });
  it('offers the way back to live even when folded', async () => {
    const h = await show(false, {
      ...withHistory(),
      prepare: async (store) => {
        await store.loadEvents();
        store.replayTo(2);
      },
    });
    await h.user.click(screen.getByRole('button', { name: 'ライブに戻る' }));
    expect(h.store.getState().replayAt).toBeNull();
  });
  it('runs to "now" while the meeting is live and to its end once it is over', async () => {
    const h = await show(true);
    await h.advance(16 * 60000);
    expect(value()[3]).toBe('16:00（ライブ）');
    expect(screen.getByTitle('予算（1:00〜5:00）').style.left).toBe('6.25%');
    h.unmount();
    await show(true, withHistory(), { status: 'ended', endedAt: new Date(T0_MS + 10 * 60000).toISOString() });
    expect(value()[3]).toBe('10:00（ライブ）');
  });
  it('says when there is no history yet, or when it could not be loaded', async () => {
    await show(true, {});
    expect(screen.getByText('まだ記録がありません。')).toBeTruthy();
    expect(screen.queryByRole('slider')).toBeNull();
  });
  it('says when the history could not be loaded', async () => {
    await show(true, { before: (backend) => void (backend.fail.events = 500) });
    expect(screen.getByText('履歴を読み込めませんでした。')).toBeTruthy();
  });
  it('says when the history is loading', async () => {
    let release = (): void => undefined;
    const h = await show(true, {
      before: (backend) => {
        const real = backend.fetch;
        backend.fetch = async (url, init) => {
          if (url.includes('/events')) await new Promise<void>((resolve) => (release = resolve));
          return real(url, init);
        };
      },
    });
    expect(screen.getByText('履歴を読み込み中…')).toBeTruthy();
    release();
    await h.settle();
    expect(screen.getByText('まだ記録がありません。')).toBeTruthy();
  });
  describe('notes on what the history does not cover', () => {
    const notes = (): string[] => screen.queryAllByRole('listitem').map((entry) => entry.textContent as string);
    it('says nothing while the history is complete', async () => {
      await show(true);
      expect(screen.queryByRole('list', { name: '履歴についての注記' })).toBeNull();
    });
    it('says that recording stopped at the cap', async () => {
      await show(true, withHistory(), { historyTruncated: true });
      expect(notes()).toEqual(['履歴は上限に達したため以降は記録されていません']);
    });
    it('says when the history was cleared, also while no event has been recorded since', async () => {
      await show(true, withHistory([]), { historyClearedAt: '2026-12-15T09:05:00.000Z' });
      expect(notes()).toHaveLength(1);
      expect(notes()[0]).toMatch(/^履歴は .+ に消去されました$/);
      expect(screen.getByText('まだ記録がありません。')).toBeTruthy();
    });
    it('shows nothing while the timeline is folded away', async () => {
      await show(false, withHistory(), { historyTruncated: true });
      expect(notes()).toEqual([]);
    });
  });
});
