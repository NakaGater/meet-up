// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { fakeUi, makeItem, makeSnapshot, renderBoard } from '../../harness.test.kit.js';
import { CatchUp } from './CatchUp.js';

const items: BoardItem[] = [
  makeItem({ id: 'i1', kind: 'topic', status: 'active', text: '料金', order: 1 }),
  makeItem({ id: 'i2', kind: 'issue', status: 'decided', text: '上限', parentId: 'i1', chosen: ['i3'], order: 2 }),
  makeItem({ id: 'i3', kind: 'option', status: 'open', text: '月 3 回まで', parentId: 'i2', order: 3 }),
  makeItem({ id: 'i4', kind: 'issue', status: 'tentative', text: '年額', parentId: 'i1', detail: '一括払いのみ', order: 4 }),
  makeItem({ id: 'i5', kind: 'open_question', status: 'open', text: '学割は？', owner: '田中', parentId: 'i1', order: 5 }),
  makeItem({ id: 'i6', kind: 'action_item', status: 'todo', text: '見積を送る', owner: '佐藤', due: '金曜', order: 6 }),
];
const show = async (list: BoardItem[] = items, meeting = { summary: '料金体系を詰めている', nextUp: '学割の扱い' }, ui = fakeUi()) => {
  const h = await renderBoard((ctx) => <CatchUp ctx={ctx} ui={ui} />, makeSnapshot(list, meeting));
  return { ...h, ui };
};
const section = (name: string): HTMLElement => screen.getByRole('region', { name });

describe('CatchUp', () => {
  it('is a compact digest of the board, in the order a newcomer needs it', async () => {
    await show();
    const names = screen.getAllByRole('region').map((entry) => entry.getAttribute('aria-label'));
    expect(names).toEqual(['いまの議題', '全体の要約', '決定したこと', '仮決定', '未決の問い', 'アクション', '次に決めるべきこと']);
    expect(within(section('いまの議題')).getByText('料金')).toBeTruthy();
    expect(within(section('全体の要約')).getByText('料金体系を詰めている')).toBeTruthy();
    expect(within(section('次に決めるべきこと')).getByText('学割の扱い')).toBeTruthy();
  });
  it('lists each entry with its answer or owner, and counts them', async () => {
    await show();
    const text = (name: string): Array<string | null> => within(section(name)).getAllByRole('button').map((entry) => entry.textContent);
    expect(text('決定したこと')).toEqual(['上限月 3 回まで']);
    expect(text('仮決定')).toEqual(['年額一括払いのみ']);
    expect(text('未決の問い')).toEqual(['学割は？担当：田中']);
    expect(text('アクション')).toEqual(['見積を送る担当：佐藤 ・ 期限：金曜']);
    expect(within(section('アクション')).getByRole('heading').textContent).toBe('アクション1');
  });
  it('leaves out what there is nothing of', async () => {
    await show([items[0] as BoardItem], { summary: '', nextUp: '' });
    expect(screen.getAllByRole('region').map((entry) => entry.getAttribute('aria-label'))).toEqual(['いまの議題']);
  });
  it('takes you to the card behind an entry', async () => {
    const { user, ui } = await show();
    await user.click(within(section('決定したこと')).getByRole('button'));
    await user.click(within(section('アクション')).getByRole('button'));
    expect(ui.calls).toEqual(['jump:i2', 'jump:i6']);
  });
  it('says there is nothing yet on an empty board', async () => {
    await show([], { summary: '', nextUp: '' });
    expect(screen.getByText('まだ要点はありません')).toBeTruthy();
    expect(screen.queryByRole('region')).toBeNull();
  });
  it('shows only text, whatever the cards say', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    await show([makeItem({ id: 'i1', kind: 'action_item', status: 'todo', text: hostile, owner: '<u>x</u>' })], { summary: '<script>1</script>', nextUp: hostile });
    const container = document.body;
    expect(container.querySelector('img, script, u')).toBeNull();
    expect(container.textContent).toContain(hostile);
    expect(container.textContent).toContain('<script>1</script>');
  });
  it('follows the board as it changes', async () => {
    const h = await show();
    h.backend.change([makeItem({ id: 'i6', kind: 'action_item', status: 'done', text: '見積を送る', version: 2 })]);
    await h.settle();
    expect(screen.queryByRole('region', { name: 'アクション' })).toBeNull();
  });
});
