// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem, BoardSnapshot } from '../../../../src/core/types.js';
import { fakeUi, makeItem, makeSnapshot, renderBoard, type BoardOptions } from '../../harness.test.kit.js';
import { TEXT } from '../../store.js';
import { MoreMenu } from './MoreMenu.js';

const note = (): BoardItem => makeItem({ id: 'i501', kind: 'note', text: 'メモ', origin: 'human' });
const show = async (snapshot: BoardSnapshot = makeSnapshot([note()]), options: BoardOptions = {}) => {
  const ui = fakeUi();
  const h = await renderBoard(
    (ctx) => (
      <>
        <MoreMenu ctx={ctx} ui={ui} />
        <button>外のボタン</button>
      </>
    ),
    snapshot,
    options,
  );
  const toggle = screen.getByRole('button', { name: 'その他の操作' });
  return { ...h, ui, toggle, open: () => h.user.click(toggle) };
};
const item = (name: string): HTMLButtonElement => screen.getByRole('menuitem', { name }) as HTMLButtonElement;
const isOpen = (): boolean => screen.queryByRole('menu') !== null;
const focused = (): string => (document.activeElement as HTMLElement).textContent ?? '';
/** One hand-made change, so there is something to undo. */
const edited: BoardOptions = { prepare: async (store) => void (await store.execute({ op: 'update', id: 'i501', baseVersion: 1, fields: { text: '書き換え' } })) };

describe('MoreMenu', () => {
  it('is closed at first and says so', async () => {
    const { toggle } = await show();
    expect(isOpen()).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-haspopup')).toBe('menu');
  });
  it('opens a menu with the page-level actions and focuses the first usable one', async () => {
    const { toggle, open } = await show();
    await open();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menu', { name: 'その他の操作' })).toBeTruthy();
    expect(screen.getAllByRole('menuitem').map((entry) => entry.textContent)).toEqual(['元に戻す', 'やり直す', 'Markdown をコピー', '表示名の変更', '会議を終了']);
    expect(item('元に戻す').disabled).toBe(true);
    expect(item('やり直す').disabled).toBe(true);
    expect(focused()).toBe('Markdown をコピー');
  });
  it('moves with the arrow keys, wrapping around, and ignores other keys', async () => {
    const { open, user } = await show();
    await open();
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe('表示名の変更');
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(focused()).toBe('Markdown をコピー');
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe('会議を終了');
    await user.keyboard('{ArrowRight}x');
    expect(focused()).toBe('会議を終了');
    expect(isOpen()).toBe(true);
  });
  it('keeps the page from scrolling on arrow keys only', async () => {
    const { open } = await show();
    await open();
    expect(fireEvent.keyDown(item('表示名の変更'), { key: 'ArrowDown' })).toBe(false);
    expect(fireEvent.keyDown(item('表示名の変更'), { key: 'a' })).toBe(true);
  });
  it('closes with Esc and returns the focus to its button', async () => {
    const { open, user, toggle } = await show();
    await open();
    await user.keyboard('{Escape}');
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });
  it('closes when its button is pressed again', async () => {
    const { open } = await show();
    await open();
    await open();
    expect(isOpen()).toBe(false);
  });
  it('closes on a press outside, not on one inside', async () => {
    const { open, toggle, user } = await show();
    await open();
    fireEvent.mouseDown(item('表示名の変更'));
    expect(isOpen()).toBe(true);
    fireEvent.mouseDown(screen.getByRole('button', { name: '外のボタン' }));
    expect(isOpen()).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await open();
    await user.click(toggle);
    expect(isOpen()).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });
  it('closes when the focus moves elsewhere, not when it stays inside or is merely lost', async () => {
    const { open } = await show();
    await open();
    fireEvent.focusOut(item('表示名の変更'), { relatedTarget: item('会議を終了') });
    fireEvent.focusOut(item('表示名の変更'), { relatedTarget: null });
    expect(isOpen()).toBe(true);
    fireEvent.focusOut(item('表示名の変更'), { relatedTarget: screen.getByRole('button', { name: '外のボタン' }) });
    expect(isOpen()).toBe(false);
  });
  it('stops listening for outside presses once it is gone', async () => {
    const { open, unmount } = await show();
    await open();
    unmount();
    expect(() => fireEvent.mouseDown(document.body)).not.toThrow();
  });
  it('copies the minutes as Markdown', async () => {
    const { open, user, ui, toggle } = await show();
    await open();
    await user.click(item('Markdown をコピー'));
    expect(ui.calls).toEqual(['copyMarkdown:']);
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });
  it('opens the rename dialog', async () => {
    const { open, user, ui } = await show();
    await open();
    await user.click(item('表示名の変更'));
    expect(ui.calls).toEqual(['openDialog:name']);
    expect(isOpen()).toBe(false);
  });
  it('undoes and redoes my last change', async () => {
    const { open, user, store, settle } = await show(makeSnapshot([note()]), edited);
    await open();
    expect(item('元に戻す').disabled).toBe(false);
    expect(item('やり直す').disabled).toBe(true);
    expect(focused()).toBe('元に戻す');
    await user.click(item('元に戻す'));
    await settle();
    expect(isOpen()).toBe(false);
    expect(store.getState().board?.items[0]?.text).toBe('メモ');
    await open();
    expect(item('元に戻す').disabled).toBe(true);
    await user.click(item('やり直す'));
    await settle();
    expect(store.getState().board?.items[0]?.text).toBe('書き換え');
  });
  it('asks before ending the meeting, and can back out', async () => {
    const { open, user, backend, toggle } = await show();
    await open();
    await user.click(item('会議を終了'));
    expect(screen.getByRole('menu', { name: '会議の終了の確認' })).toBeTruthy();
    expect(screen.getByText(/AI による更新が止まります/)).toBeTruthy();
    expect(screen.getAllByRole('menuitem').map((entry) => entry.textContent)).toEqual(['終了する', 'キャンセル']);
    expect(focused()).toBe('終了する');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await user.click(item('キャンセル'));
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
    expect(backend.count('POST /end')).toBe(0);
  });
  it('ends the meeting and says so', async () => {
    const { open, user, backend, store, settle } = await show();
    await open();
    await user.click(item('会議を終了'));
    await user.click(item('終了する'));
    await settle();
    expect(isOpen()).toBe(false);
    expect(backend.count('POST /end')).toBe(1);
    expect(store.getState().notices.map((notice) => [notice.tone, notice.text])).toEqual([['info', '会議を終了しました。まもなく AI の更新が止まります']]);
  });
  it('reports a failure to end instead', async () => {
    const { open, user, store, settle } = await show(makeSnapshot([note()]), { before: (backend) => void (backend.fail.end = 500) });
    await open();
    await user.click(item('会議を終了'));
    await user.click(item('終了する'));
    await settle();
    expect(store.getState().notices.map((notice) => notice.text)).toEqual([TEXT.failed]);
  });
  it('cannot end a meeting that is over', async () => {
    const { open } = await show(makeSnapshot([], { status: 'ended', endedAt: '2026-12-15T01:00:00.000Z' }));
    await open();
    expect(item('会議を終了').disabled).toBe(true);
  });
  it('can end a live one', async () => {
    const { open } = await show();
    await open();
    expect(item('会議を終了').disabled).toBe(false);
  });
});
