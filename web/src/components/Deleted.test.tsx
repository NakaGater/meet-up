// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeItem, makePatch, makeSnapshot, renderApp } from '../harness.test.kit.js';

const TOGGLE = /^削除済み/;
const toggle = () => screen.getByRole('button', { name: TOGGLE }) as HTMLButtonElement;
const deleted = () => within(screen.getByRole('region', { name: '削除済み' }));

const BOARD = [
  makeItem({ id: 'i1', kind: 'decision', text: '残っている決定' }),
  makeItem({ id: 'i3', kind: 'open_question', status: 'open', text: '消した質問', deleted: true, version: 4 }),
  makeItem({ id: 'i2', kind: 'decision', text: '取り消された決定', deleted: true, version: 2 }),
];

describe('deleted items', () => {
  it('are not mentioned while nothing is deleted', async () => {
    await renderApp({ snapshot: makeSnapshot([makeItem({ id: 'i1', text: '決定A' })]) });
    expect(screen.queryByRole('region', { name: '削除済み' })).toBeNull();
    expect(screen.queryByRole('button', { name: TOGGLE })).toBeNull();
  });

  it('are counted on a collapsed panel that lists them, with their kind, when opened', async () => {
    const app = await renderApp({ snapshot: makeSnapshot(BOARD) });
    expect(toggle().textContent).toBe('削除済み (2)');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(deleted().queryByRole('listitem')).toBeNull();

    await app.user.click(toggle());

    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(deleted().getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['取り消された決定', '消した質問']);
    expect(within(deleted().getByRole('listitem', { name: '取り消された決定' })).getByText('決定事項')).toBeTruthy();
    expect(within(deleted().getByRole('listitem', { name: '消した質問' })).getByText('未決事項')).toBeTruthy();
    // Deleted items stay out of the board itself.
    expect(within(screen.getByRole('region', { name: '決定事項' })).getAllByRole('listitem')).toHaveLength(1);

    await app.user.click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(deleted().queryByRole('listitem')).toBeNull();
  });

  it('follow deletions made by others', async () => {
    const app = await renderApp({ snapshot: makeSnapshot(BOARD) });
    await app.user.click(toggle());
    await app.push(makePatch(2, [makeItem({ id: 'i1', kind: 'decision', text: '残っている決定', deleted: true, version: 2 })]));
    expect(toggle().textContent).toBe('削除済み (3)');
    expect(deleted().getByRole('listitem', { name: '残っている決定' })).toBeTruthy();
  });

  it('can be restored by an editor: the item returns to its section', async () => {
    const app = await renderApp({ snapshot: makeSnapshot(BOARD) });
    await app.user.click(toggle());
    app.server.onOp = () => ({ status: 200, outcome: { ok: true, item: { ...BOARD[1]!, deleted: false, version: 5 } } });

    await app.user.click(within(deleted().getByRole('listitem', { name: '消した質問' })).getByRole('button', { name: '復元' }));

    expect(app.server.ops).toEqual([{ editor: '田中', op: { op: 'restore', id: 'i3', baseVersion: 4 } }]);
    expect(await screen.findByText('「消した質問」を復元しました')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '未決事項' })).getByRole('listitem', { name: '消した質問' })).toBeTruthy();
    expect(toggle().textContent).toBe('削除済み (1)');
    expect(deleted().queryByRole('listitem', { name: '消した質問' })).toBeNull();
  });

  it('tell the editor when someone else changed the item first, and retry on its latest version', async () => {
    const app = await renderApp({ snapshot: makeSnapshot(BOARD) });
    await app.user.click(toggle());
    const current = { ...BOARD[2]!, text: '取り消された決定（改）', version: 3 };
    app.server.onOp = () => ({ status: 409, outcome: { ok: false, reason: 'conflict', current } });
    const restore = (name: string) => within(deleted().getByRole('listitem', { name })).getByRole('button', { name: '復元' });

    await app.user.click(restore('取り消された決定'));

    expect(await screen.findByText('他の人が先に更新しました。最新の内容を確認して、もう一度お試しください。')).toBeTruthy();
    expect(screen.queryByText(/を復元しました$/)).toBeNull();
    expect(toggle().textContent).toBe('削除済み (2)');

    app.server.onOp = () => ({ status: 200, outcome: { ok: true, item: { ...current, deleted: false, version: 4 } } });
    await app.user.click(restore('取り消された決定（改）'));
    expect(app.server.ops[1]).toEqual({ editor: '田中', op: { op: 'restore', id: 'i2', baseVersion: 3 } });
    expect(await screen.findByText('「取り消された決定（改）」を復元しました')).toBeTruthy();
  });

  it('tell the editor when restoring failed', async () => {
    const app = await renderApp({ snapshot: makeSnapshot(BOARD) });
    await app.user.click(toggle());
    app.server.onOp = () => ({ status: 500 });
    await app.user.click(within(deleted().getByRole('listitem', { name: '消した質問' })).getByRole('button', { name: '復元' }));
    expect(await screen.findByText('保存できませんでした。もう一度お試しください。')).toBeTruthy();
    expect(deleted().getByRole('listitem', { name: '消した質問' })).toBeTruthy();
  });

  it('are listed for a viewer too, but without a way to restore them', async () => {
    const app = await renderApp({ snapshot: makeSnapshot(BOARD, {}, 'view'), editor: null });
    await app.user.click(toggle());
    expect(deleted().getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '復元' })).toBeNull();
  });
});
