// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { makeEvent, makeItem, makeSnapshot, renderBoard, T0, type BoardOptions } from '../../harness.test.kit.js';
import { TopicHeader } from './Topic.js';

const show = (items: BoardItem[], options: BoardOptions = {}, onSelect?: (event: MouseEvent) => void) =>
  renderBoard((ctx) => <TopicHeader item={ctx.model.items.find((item) => item.id === 't2') as BoardItem} ctx={ctx} {...(onSelect ? { onSelect } : {})} />, makeSnapshot(items), options);
const topic = (over: Partial<BoardItem> = {}) => makeItem({ id: 't2', kind: 'topic', status: 'done', text: '告知とローンチ施策', ...over });
const first = makeItem({ id: 't1', kind: 'topic' });

describe('TopicHeader', () => {
  it('shows number, title and state', async () => {
    await show([first, topic()]);
    expect(screen.getByRole('heading', { level: 2, name: '告知とローンチ施策' })).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText('済')).toBeTruthy();
  });
  it.each([
    ['pending', 'これから'],
    ['active', '議論中'],
  ] as const)('names the state %s', async (status, label) => {
    await show([topic({ status })]);
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('shows the time used against the time-box', async () => {
    await show([topic({ activeSeconds: 460, plannedMinutes: 8 })]);
    expect(screen.getByText(/7:40/).textContent).toBe('7:40 / 予定 8 分');
  });
  it('shows just the time used when there is no time-box', async () => {
    await show([topic({ activeSeconds: 75 })]);
    expect(screen.getByText(/1:15/).textContent).toBe('1:15');
  });

  it('ticks every second while the topic is active and flags going over', async () => {
    const h = await show([topic({ status: 'active', activeSince: T0, activeSeconds: 58, plannedMinutes: 1 })]);
    expect(screen.getByText(/0:58/)).toBeTruthy();
    expect(screen.queryByText('（超過）')).toBeNull();
    await h.advance(2000);
    expect(screen.getByText(/1:00/)).toBeTruthy();
    expect(screen.queryByText('（超過）')).toBeNull();
    await h.advance(1000);
    expect(screen.getByText(/1:01/)).toBeTruthy();
    expect(screen.getByText('（超過）')).toBeTruthy();
  });

  it('shows the time as of the replayed moment', async () => {
    const past = topic({ status: 'active', activeSince: T0 });
    const h = await show([past], {
      prepare: async (store, backend) => {
        backend.events = [makeEvent(3, [past])];
        await store.loadEvents();
        store.replayTo(3);
      },
    });
    expect(screen.getByText(/3:00/)).toBeTruthy();
    await h.advance(5000);
    expect(screen.getByText(/3:00/)).toBeTruthy();
  });

  it('selects on click or Enter and offers the toolbar; double-click edits', async () => {
    const h = await show([topic()]);
    const header = screen.getByRole('heading', { level: 2 }).parentElement as HTMLElement;
    header.focus();
    await h.user.keyboard('x');
    expect(h.store.getState().selection).toEqual([]);
    await h.user.keyboard('{Enter}');
    expect(h.store.getState().selection).toEqual(['t2']);
    h.store.select([]);
    await h.settle();
    await h.user.click(screen.getByRole('heading', { level: 2 }));
    expect(h.store.getState().selection).toEqual(['t2']);
    expect(within(screen.getByRole('toolbar', { name: 'カードの操作' })).getByRole('button', { name: '編集' })).toBeTruthy();
    await h.user.dblClick(screen.getByRole('heading', { level: 2 }));
    expect(screen.getByRole('form', { name: '議題を編集' })).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
  });

  it('lets the host take over selection', async () => {
    const clicks: string[] = [];
    const h = await show([topic()], {}, (event) => clicks.push(event.type));
    await h.user.click(screen.getByRole('heading', { level: 2 }));
    expect(clicks).toEqual(['click']);
    expect(h.store.getState().selection).toEqual([]);
  });
});
