// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { fakeUi, makeEvent, makeSnapshot, renderBoard, type BoardOptions } from '../../harness.test.kit.js';
import { TEXT } from '../../store.js';
import { HelpDialog, NameDialog, ShareDialog } from './dialogs.js';

const share = async (options: BoardOptions = {}) => {
  const ui = fakeUi();
  const h = await renderBoard((ctx) => <ShareDialog ctx={ctx} ui={ui} />, makeSnapshot([], { title: '週次定例' }), options);
  return { ...h, ui, dialog: screen.getByRole('dialog', { name: '共有' }) };
};
const button = (name: string): HTMLButtonElement => screen.getByRole('button', { name }) as HTMLButtonElement;

describe('ShareDialog', () => {
  it('shows the meeting link, read-only, and says what it grants', async () => {
    const { ui } = await share();
    const field = screen.getByLabelText('会議のリンク') as HTMLInputElement;
    expect(field.value).toBe(ui.link);
    expect(field.readOnly).toBe(true);
    expect(screen.getByText(/誰でもこのボードを見て編集できます/)).toBeTruthy();
  });
  it('copies the link', async () => {
    const { ui, user } = await share();
    await user.click(button('リンクをコピー'));
    expect(ui.calls).toEqual(['copyLink:']);
  });
  it('asks before re-issuing the link, and can back out', async () => {
    const { user, backend, ui } = await share();
    expect(screen.queryByRole('group', { name: 'リンクの再発行の確認' })).toBeNull();
    await user.click(button('リンクを再発行'));
    const confirm = screen.getByRole('group', { name: 'リンクの再発行の確認' });
    expect(within(confirm).getByText(/いまのリンクは全員使えなくなります/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'リンクを再発行' })).toBeNull();
    await user.click(button('やめる'));
    expect(screen.queryByRole('group', { name: 'リンクの再発行の確認' })).toBeNull();
    expect(button('リンクを再発行')).toBeTruthy();
    expect(backend.count('POST /rotate-keys')).toBe(0);
    expect(ui.calls).toEqual([]);
  });
  it('re-issues the link and goes to the new one', async () => {
    const { user, backend, ui, settle } = await share();
    await user.click(button('リンクを再発行'));
    await user.click(button('再発行する'));
    await settle();
    expect(backend.count('POST /rotate-keys')).toBe(1);
    expect(ui.calls).toEqual(['navigate:#/m/m1/k2']);
    expect(screen.queryByRole('group', { name: 'リンクの再発行の確認' })).toBeNull();
  });
  it('stays put and reports when re-issuing fails', async () => {
    const { user, ui, store, settle } = await share({ before: (backend) => void (backend.fail.rotate = 500) });
    await user.click(button('リンクを再発行'));
    await user.click(button('再発行する'));
    await settle();
    expect(ui.calls).toEqual([]);
    expect(store.getState().notices.map((notice) => notice.text)).toEqual([TEXT.failed]);
    expect(button('リンクを再発行')).toBeTruthy();
  });
  it('deletes the meeting only after its title was typed exactly', async () => {
    const { user, backend, store, settle } = await share();
    const danger = screen.getByRole('region', { name: '危険な操作' });
    expect(within(danger).getByRole('heading', { name: '会議データを完全に削除' })).toBeTruthy();
    const confirm = within(danger).getByLabelText('確認のため、会議名「週次定例」を入力');
    expect(button('完全に削除する').disabled).toBe(true);
    await user.type(confirm, '週次定');
    expect(button('完全に削除する').disabled).toBe(true);
    await user.type(confirm, '例');
    expect(button('完全に削除する').disabled).toBe(false);
    expect(backend.count('DELETE ')).toBe(0);
    await user.click(button('完全に削除する'));
    await settle();
    expect(backend.count('DELETE ')).toBe(1);
    expect(store.getState().phase).toBe('deleted');
  });
  describe('clearing the history', () => {
    const danger = (): HTMLElement => screen.getByRole('region', { name: '危険な操作' });
    it('sits in the danger zone, before the deletion of the whole meeting', async () => {
      await share();
      const headings = within(danger()).getAllByRole('heading').map((heading) => heading.textContent);
      expect(headings).toEqual(['履歴を消去', '会議データを完全に削除']);
      expect(within(danger()).getByText(/ボードと文字起こしはそのまま残ります/)).toBeTruthy();
    });
    it('asks first, and can be backed out of', async () => {
      const { user, backend } = await share();
      expect(screen.queryByRole('group', { name: '履歴の消去の確認' })).toBeNull();
      await user.click(within(danger()).getByRole('button', { name: '履歴を消去' }));
      const confirm = screen.getByRole('group', { name: '履歴の消去の確認' });
      expect(within(confirm).getByText(/さかのぼれなくなります/)).toBeTruthy();
      expect(within(danger()).queryByRole('button', { name: '履歴を消去' })).toBeNull();
      await user.click(within(confirm).getByRole('button', { name: 'やめる' }));
      expect(screen.queryByRole('group', { name: '履歴の消去の確認' })).toBeNull();
      expect(within(danger()).getByRole('button', { name: '履歴を消去' })).toBeTruthy();
      expect(backend.count('DELETE /events')).toBe(0);
    });
    it('clears it on confirmation, says so, and the board stays', async () => {
      const { user, backend, store, settle } = await share({ before: (fake) => void (fake.events = [makeEvent(1, [])]) });
      await store.loadEvents();
      await user.click(within(danger()).getByRole('button', { name: '履歴を消去' }));
      await user.click(button('消去する'));
      await settle();
      expect(backend.count('DELETE /events')).toBe(1);
      expect(backend.count('DELETE ')).toBe(0);
      expect(store.getState().events).toEqual([]);
      expect(store.getState().phase).toBe('ready');
      expect(store.getState().notices.map((notice) => notice.text)).toEqual(['履歴を消去しました']);
      expect(screen.queryByRole('group', { name: '履歴の消去の確認' })).toBeNull();
    });
    it('reports a failure and stays quiet about success', async () => {
      const { user, store, settle } = await share({ before: (fake) => void (fake.fail.clear = 500) });
      await user.click(within(danger()).getByRole('button', { name: '履歴を消去' }));
      await user.click(button('消去する'));
      await settle();
      expect(store.getState().notices.map((notice) => notice.text)).toEqual([TEXT.failed]);
      expect(screen.queryByRole('group', { name: '履歴の消去の確認' })).toBeNull();
    });
  });
  it('closes', async () => {
    const { user, ui } = await share();
    await user.click(button('閉じる'));
    expect(ui.calls).toEqual(['openDialog:']);
  });
});

describe('NameDialog', () => {
  it('renames from the current name', async () => {
    const ui = fakeUi();
    const { user } = await renderBoard((ctx) => <NameDialog ctx={ctx} ui={ui} />, makeSnapshot(), { name: '田中' });
    const dialog = screen.getByRole('dialog', { name: '表示名の変更' });
    const input = within(dialog).getByLabelText('表示名') as HTMLInputElement;
    expect(within(dialog).getByRole('form', { name: '表示名の変更' })).toBeTruthy();
    expect(input.value).toBe('田中');
    await user.clear(input);
    await user.type(input, '田中（営業）');
    await user.click(button('変更する'));
    expect(ui.calls).toEqual(['rename:田中（営業）']);
    await user.click(button('閉じる'));
    expect(ui.calls.at(-1)).toBe('openDialog:');
  });
});

describe('HelpDialog', () => {
  it('lists the keyboard shortcuts and closes', async () => {
    const ui = fakeUi();
    const { user } = await renderBoard((ctx) => <HelpDialog ctx={ctx} ui={ui} />);
    const dialog = screen.getByRole('dialog', { name: 'キーボードショートカット' });
    expect(within(dialog).getByText('マップ / フォーカス / アウトライン')).toBeTruthy();
    expect(within(dialog).getByText('元に戻す / やり直す')).toBeTruthy();
    expect(within(dialog).getByText('ここまでの要点パネル')).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(ui.calls).toEqual(['openDialog:']);
  });
});
