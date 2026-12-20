// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem, BoardSnapshot } from '../../../src/core/types.js';
import { toMarkdown } from '../../../src/core/view.js';
import { makeEvent, makeItem, makeSnapshot, renderApp, revealed, type AppOptions } from '../harness.test.kit.js';
import { viewOf } from '../model.js';

const items: BoardItem[] = [
  makeItem({ id: 'i1001', kind: 'topic', text: '料金', status: 'active' }),
  makeItem({ id: 'i2', kind: 'issue', parentId: 'i1001', text: '上限をどうするか', status: 'diverging' }),
  makeItem({ id: 'i603', kind: 'option', parentId: 'i2', text: '月 3 回まで', status: 'open' }),
  makeItem({ id: 'i704', kind: 'pro', parentId: 'i603', text: '説明しやすい', confidence: 'low' }),
  makeItem({ id: 'i5', kind: 'issue', parentId: 'i1001', text: '年額割引', status: 'diverging', updatedAt: '2026-12-15T00:30:00.000Z' }),
  makeItem({ id: 'i506', kind: 'note', text: '学割は来期', origin: 'human', confidence: 'low' }),
  makeItem({ id: 'i307', kind: 'fact', text: '転換率は 4%', confidence: 'low' }),
];
const snapshot = (): BoardSnapshot => makeSnapshot(structuredClone(items), { title: '週次定例' });
const app = (options: AppOptions = {}, board: BoardSnapshot = snapshot()) => renderApp(board, options);
const main = (): HTMLElement => screen.getByRole('main');
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const key = (name: string, init: KeyboardEventInit = {}): boolean => fireEvent.keyDown(document.body, { key: name, ...init });
const theme = (): string | undefined => document.documentElement.dataset.theme;

describe('App: getting in', () => {
  it('explains a broken link and asks the server nothing', async () => {
    const h = await app({ hash: '#/nowhere' });
    expect(screen.getByRole('heading', { level: 1, name: '会議のリンクが正しくありません' })).toBeTruthy();
    expect(screen.getByText('主催者から受け取ったリンクを、もう一度そのまま開いてください。')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'サービスの紹介を見る' }).getAttribute('href')).toBe('./welcome.html');
    expect(h.backend.requests).toEqual([]);
  });
  it('asks a newcomer for a display name before anything is loaded, then joins under it', async () => {
    const h = await app({ name: '', dark: true });
    expect(screen.getByRole('heading', { level: 1, name: 'ライブ議事ボードに参加' })).toBeTruthy();
    expect(theme()).toBe('dark');
    expect((screen.getByLabelText('表示名') as HTMLInputElement).value).toBe('');
    expect(h.backend.requests).toEqual([]);
    await h.user.type(screen.getByLabelText('表示名'), ' 山田 ');
    await h.user.click(button('参加する'));
    await h.settle();
    expect(h.storage.get('meetup.name')).toBe('山田');
    expect(screen.getByRole('heading', { level: 1, name: '週次定例' })).toBeTruthy();
    expect(h.backend.socket().sent[0]).toEqual({ type: 'auth', meetingId: 'm1', key: 'k1', name: '山田' });
    expect(h.backend.socket().url).toBe('wss://board.example/ws');
  });
  it('shows that it is loading', async () => {
    let release = (): void => undefined;
    const h = await app({
      prepare: (backend) => {
        const real = backend.fetch;
        backend.fetch = async (url, init) => {
          await new Promise<void>((resolve) => (release = resolve));
          return real(url, init);
        };
      },
    });
    expect(screen.getByRole('heading', { level: 1, name: '読み込み中…' })).toBeTruthy();
    expect(main().textContent).toBe('読み込み中…');
    expect(screen.queryByRole('button')).toBeNull();
    release();
    await h.settle();
    expect(screen.getByRole('heading', { level: 1, name: '週次定例' })).toBeTruthy();
  });
  it('says when the meeting does not exist (or the key is wrong), with no retry', async () => {
    await app({ stored: { 'meetup.theme': 'dark' }, prepare: (backend) => void (backend.fail.snapshot = 404) });
    expect(screen.getByRole('heading', { level: 1, name: '会議が見つかりません' })).toBeTruthy();
    expect(theme()).toBe('dark');
    expect(screen.getByText(/リンクが正しいか確認してください/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('says when loading failed and tries again on request', async () => {
    const h = await app({ prepare: (backend) => void (backend.fail.snapshot = 500) });
    expect(screen.getByRole('heading', { level: 1, name: '読み込めませんでした' })).toBeTruthy();
    expect(screen.getByText('通信状況を確認して、もう一度お試しください。')).toBeTruthy();
    delete h.backend.fail.snapshot;
    await h.user.click(button('もう一度試す'));
    await h.settle();
    expect(screen.getByRole('heading', { level: 1, name: '週次定例' })).toBeTruthy();
  });
  it('talks to the configured API with the key from the link', async () => {
    const h = await app();
    expect(h.backend.requests[0]).toBe('GET ');
    expect(h.backend.authHeaders[0]).toBe('Bearer k1');
  });
  it('leads from a notice of the plan limit to the plans by way of the configured API', async () => {
    await app({ apiBaseUrl: 'https://api.example' }, makeSnapshot([], { aiPaused: 'plan' }));
    expect(screen.getByRole('link', { name: 'プランを見る' }).getAttribute('href')).toBe('https://api.example/api/go/plans?from=board');
  });
  it('restores what this device dismissed, and remembers new dismissals', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline', stored: { 'meetup.dismissed.m1': JSON.stringify(['low_confidence:i307']) } });
    expect(button('要確認 1 件')).toBeTruthy();
    key('i');
    await h.settle();
    await h.user.click(button('このお知らせを閉じる'));
    expect(JSON.parse(h.storage.get('meetup.dismissed.m1') as string)).toEqual(['low_confidence:i307', 'low_confidence:i704']);
  });
  it('stops everything when it is closed', async () => {
    const h = await app();
    const socket = h.backend.socket();
    h.unmount();
    expect(socket.closed).toBe(true);
    expect(h.timers.pending).toBe(0);
    expect(() => (h.env.location.hash = '#/m/m1/k1/focus')).not.toThrow();
    expect(() => key('m')).not.toThrow();
  });
});

describe('App: views', () => {
  it('opens the map on a wide screen and the outline on a phone', async () => {
    const wide = await app();
    expect(main().getAttribute('aria-label')).toBe('マップ');
    expect(within(main()).getByText('map of 週次定例')).toBeTruthy();
    wide.unmount();
    await app({ phone: true });
    expect(main().getAttribute('aria-label')).toBe('アウトライン');
    expect(within(main()).getByRole('region', { name: '議題 1：料金' })).toBeTruthy();
  });
  it('prefers the view in the link, then the one last used on this device', async () => {
    const saved = await app({ stored: { 'meetup.view': 'focus' } });
    expect(main().getAttribute('aria-label')).toBe('フォーカス');
    expect(within(main()).getByRole('navigation', { name: '論点の切り替え' })).toBeTruthy();
    saved.unmount();
    await app({ hash: '#/m/m1/k1/outline', stored: { 'meetup.view': 'focus' } });
    expect(main().getAttribute('aria-label')).toBe('アウトライン');
  });
  it('switches views from the top bar: the address and the device remember', async () => {
    const h = await app();
    const loads = h.backend.count('GET ');
    await h.user.click(button('フォーカス'));
    expect(h.env.location.hash).toBe('#/m/m1/k1/focus');
    expect(h.storage.get('meetup.view')).toBe('focus');
    expect(main().getAttribute('aria-label')).toBe('フォーカス');
    expect(h.backend.count('GET ')).toBe(loads);
  });
  it('follows the address when it changes (back / forward)', async () => {
    const h = await app();
    h.env.location.hash = '#/m/m1/k1/outline';
    expect(main().getAttribute('aria-label')).toBe('アウトライン');
    expect(h.backend.sockets).toHaveLength(1);
  });
  it('starts a clean session when the link changes to another meeting', async () => {
    const h = await app();
    const first = h.backend.socket();
    h.env.location.hash = '#/m/m2/k1';
    await h.settle();
    expect(first.closed).toBe(true);
    expect(screen.getByRole('heading', { level: 1, name: '会議が見つかりません' })).toBeTruthy();
  });
  it('lets the keyboard reach the board directly', async () => {
    await app();
    const skip = button('ボードの内容へ移動');
    await skip.click();
    expect(document.activeElement).toBe(main());
    expect(main().tabIndex).toBe(-1);
  });
});

describe('App: keyboard shortcuts', () => {
  it('M / F / O switch views', async () => {
    const h = await app();
    key('f');
    expect(h.env.location.hash).toBe('#/m/m1/k1/focus');
    key('O');
    expect(h.env.location.hash).toBe('#/m/m1/k1/outline');
    key('m');
    expect(h.env.location.hash).toBe('#/m/m1/k1/map');
  });
  it('I / T toggle the panels', async () => {
    const h = await app();
    key('i');
    await h.settle();
    expect(screen.getByRole('tabpanel', { name: '要確認' })).toBeTruthy();
    key('t');
    await h.settle();
    expect(screen.getByRole('tabpanel', { name: '文字起こし' })).toBeTruthy();
    key('t');
    await h.settle();
    expect(screen.queryByRole('complementary', { name: 'サイドパネル' })).toBeNull();
  });
  it('G toggles the catch-up panel, also from the header button, and the digest is there for a late joiner', async () => {
    const h = await app();
    key('g');
    await h.settle();
    const panel = screen.getByRole('tabpanel', { name: 'ここまでの要点' });
    expect(within(panel).getByRole('region', { name: 'いまの議題' }).textContent).toContain('料金');
    key('g');
    await h.settle();
    expect(screen.queryByRole('complementary', { name: 'サイドパネル' })).toBeNull();
    await h.user.click(button('ここまでの要点'));
    expect(screen.getByRole('tabpanel', { name: 'ここまでの要点' })).toBeTruthy();
    key('g', { ctrlKey: true });
    await h.settle();
    expect(screen.getByRole('tabpanel', { name: 'ここまでの要点' })).toBeTruthy();
  });
  it('D cycles the colour scheme and remembers it', async () => {
    const h = await app({ dark: true });
    expect(theme()).toBe('dark');
    expect(button('配色：システムに合わせる')).toBeTruthy();
    key('d');
    await h.settle();
    expect(theme()).toBe('light');
    expect(h.storage.get('meetup.theme')).toBe('light');
    key('d');
    await h.settle();
    expect(theme()).toBe('dark');
    await h.user.click(button('配色：ダーク'));
    expect(h.storage.get('meetup.theme')).toBe('system');
    expect(theme()).toBe('dark');
  });
  it('starts in the scheme this device chose, or the system one', async () => {
    const light = await app({ dark: true, stored: { 'meetup.theme': 'light' } });
    expect(theme()).toBe('light');
    light.unmount();
    await app();
    expect(theme()).toBe('light');
  });
  it('? opens the cheat sheet; shortcuts rest while a dialog is open', async () => {
    const h = await app();
    key('?');
    await h.settle();
    expect(screen.getByRole('dialog', { name: 'キーボードショートカット' })).toBeTruthy();
    key('f');
    key('i');
    await h.settle();
    expect(h.env.location.hash).toBe('#/m/m1/k1');
    expect(screen.queryByRole('complementary', { name: 'サイドパネル' })).toBeNull();
    await h.user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    key('f');
    expect(h.env.location.hash).toBe('#/m/m1/k1/focus');
  });
  it('are ignored while typing and when a modifier is held', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    await h.user.click(button('議題やカードを追加'));
    await h.user.type(screen.getByLabelText('内容'), 'fmi?');
    expect(h.env.location.hash).toBe('#/m/m1/k1/outline');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.keyDown(screen.getByLabelText('内容'), { key: 'z', ctrlKey: true });
    await h.user.keyboard('{Escape}');
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) key('f', modifier);
    expect(h.env.location.hash).toBe('#/m/m1/k1/outline');
    expect(key('x')).toBe(true);
    expect(key('a', { ctrlKey: true })).toBe(true);
    expect(key('z')).toBe(true);
  });
  it('Ctrl/⌘+Z undoes my last change and Shift redoes it', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    const text = (): string | undefined => h.backend.snapshot.items.find((item) => item.id === 'i506')?.text;
    await h.user.dblClick(screen.getByRole('article', { name: 'メモ：学割は来期' }));
    await h.user.clear(screen.getByLabelText('内容'));
    await h.user.type(screen.getByLabelText('内容'), '書き換え');
    await h.user.click(button('保存'));
    await h.settle();
    expect(text()).toBe('書き換え');
    expect(key('z', { ctrlKey: true })).toBe(false);
    await h.settle();
    expect(text()).toBe('学割は来期');
    expect(screen.getByText('元に戻しました')).toBeTruthy();
    key('Z', { metaKey: true, shiftKey: true });
    await h.settle();
    expect(text()).toBe('書き換え');
    key('z', { shiftKey: true });
    key('z', { altKey: true });
    await h.settle();
    expect(text()).toBe('書き換え');
  });
});

describe('App: sharing and meeting actions', () => {
  it('shows and copies the meeting link without the view', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    await h.user.click(button('共有'));
    expect((screen.getByLabelText('会議のリンク') as HTMLInputElement).value).toBe('https://board.example/app/#/m/m1/k1');
    await h.user.click(button('リンクをコピー'));
    await h.settle();
    expect(h.copied).toEqual(['https://board.example/app/#/m/m1/k1']);
    expect(screen.getByText('リンクをコピーしました')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('');
  });
  it('says when the clipboard refuses', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    h.clipboardFails = true;
    await h.user.click(button('Markdown をコピー'));
    await h.settle();
    expect(screen.getByRole('alert').textContent).toBe('コピーできませんでした。お使いのブラウザーの設定を確認してください');
  });
  it('copies the minutes as Markdown', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    await h.user.click(button('Markdown をコピー'));
    await h.settle();
    const board = snapshot();
    expect(h.copied).toEqual([toMarkdown(board.meeting, viewOf(board.items))]);
    expect(h.copied[0]).toContain('# 週次定例');
    expect(screen.getByText('Markdown をコピーしました')).toBeTruthy();
  });
  it('re-issues the link and carries on under the new one', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    await h.user.click(button('共有'));
    await h.user.click(button('リンクを再発行'));
    await h.user.click(button('再発行する'));
    await h.settle();
    expect(h.env.location.hash).toBe('#/m/m1/k2');
    expect(h.backend.authHeaders.at(-1)).toBe('Bearer k2');
    expect(h.backend.socket().sent[0]).toMatchObject({ type: 'auth', key: 'k2' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await h.advance(60000);
    expect(screen.getByRole('heading', { level: 1, name: '週次定例' })).toBeTruthy();
  });
  it('deletes the meeting for good', async () => {
    const h = await app();
    await h.user.click(button('共有'));
    await h.user.type(screen.getByLabelText(/確認のため/), '週次定例');
    await h.user.click(button('完全に削除する'));
    await h.settle();
    expect(screen.getByRole('heading', { level: 1, name: '会議データを削除しました' })).toBeTruthy();
    expect(screen.getByText(/すべて消去されました/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('changes the display name: stored, shown, and announced to the others', async () => {
    const h = await app();
    await h.user.click(button('その他の操作'));
    await h.user.click(screen.getByRole('menuitem', { name: '表示名の変更' }));
    const input = screen.getByLabelText('表示名');
    await h.user.clear(input);
    await h.user.type(input, '田中（営業）{Enter}');
    await h.settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.storage.get('meetup.name')).toBe('田中（営業）');
    expect(h.backend.socket().sent[0]).toMatchObject({ type: 'auth', name: '田中（営業）' });
    expect(within(screen.getByRole('list', { name: '参加者' })).getByTitle('田中（営業）')).toBeTruthy();
    key('f');
    expect(h.env.location.hash).toBe('#/m/m1/k1/focus');
  });
});

describe('App: panels, timeline, notices', () => {
  it('opens the side panel next to the view and closes it again', async () => {
    const h = await app();
    expect(screen.queryByRole('complementary', { name: 'サイドパネル' })).toBeNull();
    await h.user.click(button(/^要確認/));
    expect(screen.getByRole('complementary', { name: 'サイドパネル' })).toBeTruthy();
    await h.user.click(button('パネルを閉じる'));
    expect(screen.queryByRole('complementary', { name: 'サイドパネル' })).toBeNull();
  });
  it('jumps from the inbox to the card: selected and scrolled to in the outline', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    key('i');
    await h.settle();
    await h.user.click(within(screen.getByRole('complementary', { name: 'サイドパネル' })).getByRole('button', { name: '説明しやすい' }));
    expect(screen.getByRole('toolbar', { name: 'カードの操作' })).toBeTruthy();
    expect(revealed.at(-1)?.element.getAttribute('aria-label')).toBe('賛成の根拠：説明しやすい');
    expect(within(main()).getByRole('region', { name: '議題 1：料金' })).toBeTruthy();
  });
  it('jumps from the inbox to the card in the focus view by showing its issue', async () => {
    const h = await app({ hash: '#/m/m1/k1/focus' });
    expect(within(main()).getByRole('region', { name: '論点 2' })).toBeTruthy();
    key('i');
    await h.settle();
    await h.user.click(within(screen.getByRole('complementary', { name: 'サイドパネル' })).getByRole('button', { name: '転換率は 4%' }));
    expect(within(main()).getByRole('region', { name: '論点 2' })).toBeTruthy();
    await h.user.click(within(screen.getByRole('complementary', { name: 'サイドパネル' })).getByRole('button', { name: '説明しやすい' }));
    expect(within(main()).getByRole('region', { name: '論点 1' })).toBeTruthy();
    expect(within(main()).getByRole('toolbar', { name: 'カードの操作' })).toBeTruthy();
  });
  it('does not re-aim the focus view from other views', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    key('i');
    await h.settle();
    await h.user.click(within(screen.getByRole('complementary', { name: 'サイドパネル' })).getByRole('button', { name: '説明しやすい' }));
    key('f');
    await h.settle();
    expect(within(main()).getByRole('region', { name: '論点 2' })).toBeTruthy();
  });
  it('keeps the timeline folded until asked, and remembers the choice', async () => {
    const h = await app({ prepare: (backend) => void (backend.events = [makeEvent(1, []), makeEvent(2, [])]) });
    const toggle = button('タイムライン');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await h.user.click(toggle);
    await h.settle();
    expect(h.storage.get('meetup.timeline')).toBe('true');
    expect(screen.getByRole('slider')).toBeTruthy();
    await h.user.click(toggle);
    expect(h.storage.get('meetup.timeline')).toBe('false');
    expect(screen.queryByRole('slider')).toBeNull();
    h.unmount();
    const again = await app({ stored: { 'meetup.timeline': 'true' }, prepare: (backend) => void (backend.events = [makeEvent(1, []), makeEvent(2, [])]) });
    await again.settle();
    expect(screen.getByRole('slider')).toBeTruthy();
  });
  it('shows the past read-only with a banner that leads back', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline', stored: { 'meetup.timeline': 'true' }, prepare: (backend) => void (backend.events = [makeEvent(1, structuredClone(items)), makeEvent(2, [])]) });
    await h.settle();
    screen.getByRole('slider').focus();
    await h.user.keyboard('{Home}');
    expect(screen.getByText('過去の時点を表示中')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '議題やカードを追加' })).toBeNull();
    await h.user.click(screen.getAllByRole('button', { name: 'ライブに戻る' })[0] as HTMLElement);
    expect(screen.queryByText('過去の時点を表示中')).toBeNull();
    expect(button('議題やカードを追加')).toBeTruthy();
  });
  it('reports a conflict as an alert', async () => {
    const h = await app({ hash: '#/m/m1/k1/outline' });
    h.backend.changeSilently([{ ...(items[5] as BoardItem), text: '先に変えた', version: 2 }]);
    await h.user.click(screen.getByRole('article', { name: 'メモ：学割は来期' }));
    await h.user.click(button('削除'));
    await h.settle();
    expect(screen.getByRole('alert').textContent).toContain('他の参加者が先に更新しました');
  });
});
