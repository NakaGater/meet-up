// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import type { Ui } from '../ctx.js';
import { fakeUi, makeItem, makeSnapshot, renderBoard, T0_MS, type BoardOptions } from '../../harness.test.kit.js';
import { TopBar } from './TopBar.js';

const show = async (snapshot: BoardSnapshot = makeSnapshot([], { title: '週次定例' }), options: BoardOptions = {}, over: Partial<Ui> = {}) => {
  const ui = fakeUi(over);
  const h = await renderBoard((ctx) => <TopBar ctx={ctx} ui={ui} />, snapshot, options);
  return { ...h, ui };
};
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const iso = (minutes: number): string => new Date(T0_MS + minutes * 60000).toISOString();

describe('TopBar', () => {
  it('shows the title, that the meeting is live, and how long it has been running', async () => {
    const h = await show();
    expect(screen.getByRole('heading', { level: 1, name: '週次定例' })).toBeTruthy();
    expect(screen.getByText('LIVE')).toBeTruthy();
    expect(screen.getByTitle('会議の経過時間').textContent).toBe('0:00');
    await h.advance(120000);
    expect(screen.getByTitle('会議の経過時間').textContent).toBe('2:00');
  });
  it('shows an ended meeting as 終了 with its final length', async () => {
    const h = await show(makeSnapshot([], { status: 'ended', endedAt: iso(42) }));
    expect(screen.getByText('終了')).toBeTruthy();
    expect(screen.queryByText('LIVE')).toBeNull();
    await h.advance(600000);
    expect(screen.getByTitle('会議の経過時間').textContent).toBe('42:00');
  });
  it('says when the live connection is down, and stops saying it once it is back', async () => {
    const h = await show();
    const status = screen.getAllByRole('status')[0] as HTMLElement;
    expect(status.textContent).toBe('');
    h.backend.socket().emit('close');
    await h.settle();
    expect(status.textContent).toBe('再接続中…');
    await h.advance(1000);
    expect(status.textContent).toBe('');
  });
  it('does not claim to reconnect when the meeting is full (the page polls instead)', async () => {
    await show(makeSnapshot(), { before: (backend) => void (backend.auth = 'full') });
    expect((screen.getAllByRole('status')[0] as HTMLElement).textContent).toBe('');
  });
  it('switches between the three views and marks the current one', async () => {
    const { user, ui } = await show(makeSnapshot(), {}, { view: 'focus' });
    const nav = screen.getByRole('navigation', { name: '表示の切り替え' });
    const buttons = within(nav).getAllByRole('button');
    expect(buttons.map((entry) => [entry.textContent, entry.getAttribute('aria-current'), entry.title])).toEqual([
      ['マップ', 'false', 'マップ：議論の全体像（M）'],
      ['フォーカス', 'page', 'フォーカス：いま決めること（F）'],
      ['アウトライン', 'false', 'アウトライン：決定と宿題の一覧（O）'],
    ]);
    await user.click(buttons[2] as HTMLElement);
    await user.click(buttons[0] as HTMLElement);
    expect(ui.calls).toEqual(['setView:outline', 'setView:map']);
  });
  it('shows who is here: me first, then the others', async () => {
    const h = await show(makeSnapshot(), { name: '田中' });
    const people = screen.getByRole('list', { name: '参加者' });
    expect(within(people).getAllByRole('listitem').map((entry) => entry.textContent)).toEqual(['田']);
    h.backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '' });
    h.backend.push({ type: 'presence', peer: 'p3', name: '鈴木', cursor: null, selection: '' });
    await h.settle();
    expect(within(people).getAllByRole('listitem').map((entry) => entry.textContent)).toEqual(['田', '佐', '鈴']);
    expect(within(people).getByTitle('佐藤')).toBeTruthy();
  });
  it('shows a hostile name as text only', async () => {
    const h = await show(makeSnapshot(), { name: '田中' });
    const name = '<img src=x onerror=alert(1)>';
    h.backend.push({ type: 'presence', peer: '__proto__', name, cursor: null, selection: '__proto__' });
    await h.settle();
    const people = screen.getByRole('list', { name: '参加者' });
    expect(within(people).getAllByRole('listitem').map((entry) => entry.textContent)).toEqual(['田', '<']);
    expect(within(people).getByTitle(name)).toBeTruthy();
    expect(document.body.querySelector('img')).toBeNull();
  });
  it('opens the share and help dialogs', async () => {
    const { user, ui } = await show();
    await user.click(button('共有'));
    await user.click(button('キーボードショートカット'));
    expect(ui.calls).toEqual(['openDialog:share', 'openDialog:help']);
  });
  it('toggles the inbox, showing how many things wait', async () => {
    const { user, store } = await show(makeSnapshot([makeItem({ id: 'f1', kind: 'fact', confidence: 'low' }), makeItem({ id: 'f2', kind: 'fact', confidence: 'low' })]));
    const inbox = button('要確認 2 件');
    expect(within(inbox).getByText('2')).toBeTruthy();
    expect(inbox.getAttribute('aria-pressed')).toBe('false');
    await user.click(inbox);
    expect(store.getState().panel).toBe('inbox');
    expect(inbox.getAttribute('aria-pressed')).toBe('true');
    expect(button('文字起こし').getAttribute('aria-pressed')).toBe('false');
    await user.click(inbox);
    expect(store.getState().panel).toBe('');
  });
  it('shows no count when nothing waits', async () => {
    await show();
    expect(button('要確認 0 件').textContent).toBe('要確認');
  });
  it('toggles the catch-up panel', async () => {
    const { user, store } = await show();
    const catchup = button('ここまでの要点');
    expect(catchup.getAttribute('aria-pressed')).toBe('false');
    await user.click(catchup);
    expect(store.getState().panel).toBe('catchup');
    expect(catchup.getAttribute('aria-pressed')).toBe('true');
    expect(button(/要確認/).getAttribute('aria-pressed')).toBe('false');
    await user.click(catchup);
    expect(store.getState().panel).toBe('');
  });
  it('toggles the transcript', async () => {
    const { user, store } = await show();
    await user.click(button('文字起こし'));
    expect(store.getState().panel).toBe('transcript');
    expect(button('文字起こし').getAttribute('aria-pressed')).toBe('true');
    expect(button(/要確認/).getAttribute('aria-pressed')).toBe('false');
  });
  it.each([
    ['system', '配色：システムに合わせる'],
    ['light', '配色：ライト'],
    ['dark', '配色：ダーク'],
  ] as const)('names the %s colour scheme and cycles on click', async (theme, name) => {
    const { user, ui } = await show(makeSnapshot(), {}, { theme });
    await user.click(button(name));
    expect(ui.calls).toEqual(['cycleTheme:']);
  });
  it('carries the ⋯ menu', async () => {
    await show();
    expect(button('その他の操作')).toBeTruthy();
  });
});
