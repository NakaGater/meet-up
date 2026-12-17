// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { fakeUi, makeEvent, makeItem, makeSnapshot, renderBoard } from '../../harness.test.kit.js';
import { FocusView } from './FocusView.js';

const board = (): BoardItem[] => [
  makeItem({ id: 'i1', kind: 'topic', text: '料金', status: 'active' }),
  makeItem({ id: 'i2', kind: 'issue', parentId: 'i1', text: '上限をどうするか', status: 'diverging' }),
  makeItem({ id: 'i3', kind: 'option', parentId: 'i2', text: '月 3 回まで', status: 'open' }),
  makeItem({ id: 'i4', kind: 'option', parentId: 'i2', text: '時間無制限', status: 'open' }),
  makeItem({ id: 'i5', kind: 'pro', parentId: 'i3', text: '説明しやすい' }),
];
const show = async (items = board(), options: Parameters<typeof renderBoard>[2] = {}) => {
  const ui = fakeUi({ view: 'focus' });
  return renderBoard((ctx) => <FocusView ctx={ctx} ui={ui} />, makeSnapshot(items), options);
};
const offered = (form: HTMLElement): Array<string | null> => within(within(form).getByLabelText('種類')).getAllByRole('option').map((option) => option.textContent);
const main = (): HTMLElement => screen.getByRole('navigation', { name: '論点の切り替え' }).parentElement as HTMLElement;

describe('FocusView: adding', () => {
  it('adds under the shown issue, offering option first and every kind that fits', async () => {
    const h = await show();
    await h.user.click(screen.getByRole('button', { name: '「上限をどうするか」に追加' }));
    const form = screen.getByRole('form', { name: '「上限をどうするか」に追加' });
    expect(offered(form)).toEqual(['選択肢', '未決', 'アクション', '前提・事実', 'リスク', 'パーキングロット', 'メモ']);
    expect(document.activeElement).toBe(within(form).getByLabelText('内容'));
    await h.user.selectOptions(within(form).getByLabelText('種類'), 'パーキングロット');
    await h.user.type(within(form).getByLabelText('内容'), ' 年額は後で{Enter}');
    await h.settle();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'parking', text: '年額は後で', parentId: 'i2' }]);
    expect(screen.queryByRole('form')).toBeNull();
    expect(document.activeElement).toBe(main());
    expect(screen.getByRole('article', { name: 'パーキングロット：年額は後で' }).getAttribute('data-selected')).toBe('true');
  });

  it('gives the keyboard back without scrolling the screen, to an area that is focusable by script only', async () => {
    const h = await show();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    await h.user.click(screen.getByRole('button', { name: '「月 3 回まで」に追加' }));
    focus.mockClear();
    await h.user.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(main().tabIndex).toBe(-1);
    focus.mockRestore();
  });

  it('adds a reason under each option, for or against', async () => {
    const h = await show();
    await h.user.click(screen.getByRole('button', { name: '「時間無制限」に追加' }));
    const form = screen.getByRole('form', { name: '「時間無制限」に追加' });
    expect(offered(form)).toEqual(['賛成の根拠', '懸念・反対']);
    await h.user.selectOptions(within(form).getByLabelText('種類'), '懸念・反対');
    await h.user.type(within(form).getByLabelText('内容'), '費用がかさむ{Enter}');
    await h.settle();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'con', text: '費用がかさむ', parentId: 'i4' }]);
    expect(within(screen.getByRole('region', { name: '選択肢 B' })).getByRole('article', { name: '懸念・反対：費用がかさむ' })).toBeTruthy();
    expect(document.activeElement).toBe(main());
  });

  it('cancels with Escape or the button without sending anything, giving the keyboard back', async () => {
    const h = await show();
    await h.user.click(screen.getByRole('button', { name: '「月 3 回まで」に追加' }));
    await h.user.type(screen.getByLabelText('内容'), '途中');
    await h.user.keyboard('{Escape}');
    expect(screen.queryByRole('form')).toBeNull();
    expect(document.activeElement).toBe(main());
    await h.user.click(screen.getByRole('button', { name: '「上限をどうするか」に追加' }));
    await h.user.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(screen.queryByRole('form')).toBeNull();
    expect(h.ops()).toEqual([]);
  });

  it('is not offered while replaying the past', async () => {
    const items = board();
    const h = await show(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items), makeEvent(2, []));
        await store.loadEvents();
        store.replayTo(1);
      },
    });
    expect(screen.getByRole('region', { name: '論点 1' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /に追加/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /を編集/ })).toBeNull();
    expect(h.ops()).toEqual([]);
  });
});

describe('FocusView: editing hint', () => {
  it('has an edit button on every card that opens the same editor, without selecting', async () => {
    const h = await show();
    const card = screen.getByRole('article', { name: '賛成の根拠：説明しやすい' });
    await h.user.click(within(card).getByRole('button', { name: '「説明しやすい」を編集' }));
    expect(h.store.getState().editing).toBe('i5');
    expect(h.store.getState().selection).toEqual([]);
    expect(within(card).getByRole('textbox', { name: /内容|本文|テキスト/ })).toBeTruthy();
  });

  it('is not shown on a selected card (its toolbar has 編集) nor on one being edited', async () => {
    const h = await show();
    await h.user.click(screen.getByRole('article', { name: '賛成の根拠：説明しやすい' }));
    const card = screen.getByRole('article', { name: '賛成の根拠：説明しやすい' });
    expect(within(card).queryByRole('button', { name: /を編集/ })).toBeNull();
    await h.user.click(within(card).getByRole('button', { name: '編集' }));
    expect(within(card).queryByRole('button', { name: /を編集/ })).toBeNull();
  });
});
