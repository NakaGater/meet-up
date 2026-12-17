// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { MAX_TEXT } from '../../../../src/core/board.js';
import type { BoardItem } from '../../../../src/core/types.js';
import { fakeUi, makeEvent, makeItem, makeSnapshot, renderBoard, revealed, T0, type BoardOptions } from '../../harness.test.kit.js';
import { TEXT } from '../../store.js';
import { formatDate } from '../../time.js';
import { OutlineView } from './OutlineView.js';

const board: BoardItem[] = [
  makeItem({ id: 'i1001', kind: 'topic', text: '料金', status: 'active' }),
  makeItem({ id: 'i2', kind: 'issue', parentId: 'i1001', text: '上限をどうするか', status: 'decided', chosen: ['i603'], optionMode: 'xor' }),
  makeItem({ id: 'i603', kind: 'option', parentId: 'i2', text: '月 3 回まで', status: 'open' }),
  makeItem({ id: 'i704', kind: 'pro', parentId: 'i603', text: '説明しやすい' }),
  makeItem({ id: 'i705', kind: 'con', parentId: 'i603', text: '足りない部署がある' }),
  makeItem({ id: 'i6', kind: 'issue', parentId: 'i1001', text: '年額割引を付けるか', status: 'diverging' }),
  makeItem({ id: 'i607', kind: 'option', parentId: 'i6', text: '2 か月分無料', status: 'open' }),
  makeItem({ id: 'i808', kind: 'open_question', parentId: 'i1001', text: '手数料は同じか', status: 'open' }),
  makeItem({ id: 'i109', kind: 'action_item', parentId: 'i1001', text: '料金表をまとめる', status: 'todo', owner: '高橋', due: '11/9' }),
  makeItem({ id: 'i310', kind: 'fact', parentId: 'i1001', text: '転換率は 4%' }),
  makeItem({ id: 'i911', kind: 'risk', parentId: 'i1001', text: '解約が増える' }),
  makeItem({ id: 'i1012', kind: 'topic', text: '体制', status: 'pending' }),
  makeItem({ id: 'i13', kind: 'issue', parentId: 'i1012', text: '誰が担当するか', status: 'tentative', chosen: [] }),
];
const show = async (items: BoardItem[] = board, options: BoardOptions = {}, meeting = {}) => {
  const ui = fakeUi();
  const h = await renderBoard((ctx) => <OutlineView ctx={ctx} ui={ui} />, makeSnapshot(items, { title: '週次定例', ...meeting }), options);
  return { ...h, ui };
};
const names = (elements: HTMLElement[]): Array<string | null> => elements.map((element) => element.getAttribute('aria-label'));
const region = (name: string): HTMLElement => screen.getByRole('region', { name });

describe('OutlineView', () => {
  it('heads the page with the title, the date, the tallies and the summary', async () => {
    await show(board, {}, { summary: '料金の上限が決まった。' });
    const title = screen.getByRole('heading', { level: 1, name: '週次定例' });
    expect(screen.getByText(`${formatDate(T0)} ・ 決定 1 / 仮決定 1 / 未決 2 / アクション 1`)).toBeTruthy();
    expect(title).toBeTruthy();
    expect(screen.getByText('料金の上限が決まった。')).toBeTruthy();
  });
  it('copies the minutes as Markdown', async () => {
    const h = await show();
    await h.user.click(screen.getByRole('button', { name: 'Markdown をコピー' }));
    expect(h.ui.calls).toEqual(['copyMarkdown:']);
  });
  it('says so while the board is empty', async () => {
    await show([]);
    expect(screen.getByText('まだ内容がありません。会議が始まると、ここに論点や決定が並びます。')).toBeTruthy();
    expect(screen.queryByRole('region')).toBeNull();
  });
  it('does not say so once there is a topic, or only a loose card', async () => {
    await show();
    expect(screen.queryByText(/まだ内容がありません/)).toBeNull();
    screen.getByRole('button', { name: '議題やカードを追加' });
  });
  it('does not say so with only a loose card', async () => {
    await show([makeItem({ id: 'i501', kind: 'note', text: 'メモ' })]);
    expect(screen.queryByText(/まだ内容がありません/)).toBeNull();
  });

  it('lays out each topic: decisions first, then open issues, questions, actions, premises and risks', async () => {
    await show();
    const topic = region('議題 1：料金');
    expect(within(topic).getByRole('heading', { level: 2, name: '料金' })).toBeTruthy();
    const groups = ['決定', '論点', '未決', 'アクション', '前提・リスク'].map((name) => within(topic).getByRole('group', { name }));
    expect(groups.map((group) => within(group).getAllByRole('heading', { level: 3 })[0]?.textContent)).toEqual(['決定1', '論点1', '未決1', 'アクション1', '前提・リスク2']);
    expect(names(within(groups[4] as HTMLElement).getAllByRole('article'))).toEqual(['前提・事実：転換率は 4%', 'リスク：解約が増える']);
    expect(within(region('議題 2：体制')).getByRole('group', { name: '決定' })).toBeTruthy();
  });
  it('shows an issue with its decision, its options and their reasons nested below', async () => {
    await show();
    const issue = region('論点 1：上限をどうするか');
    expect(within(issue).getByRole('heading', { level: 3, name: '上限をどうするか' })).toBeTruthy();
    expect(within(issue).getAllByText('月 3 回まで').length).toBeGreaterThan(1);
    expect(within(issue).getByText('選択肢と根拠（1）')).toBeTruthy();
    expect(names(within(issue).getAllByRole('article'))).toEqual(['選択肢：月 3 回まで', '賛成の根拠：説明しやすい', '懸念・反対：足りない部署がある']);
    const option = within(issue).getByRole('article', { name: '選択肢：月 3 回まで' });
    // the reasons stand under their option: the innermost list item that holds the option holds exactly its two arguments besides
    const holder = within(issue).getAllByRole('listitem').filter((entry) => entry.contains(option)).at(-1) as HTMLElement;
    expect(names(within(holder).getAllByRole('article'))).toEqual(['選択肢：月 3 回まで', '賛成の根拠：説明しやすい', '懸念・反対：足りない部署がある']);
  });
  it('folds the options of a settled issue away, and leaves the others open', async () => {
    await show();
    const folded = (name: string): boolean => !(within(region(name)).getByText(/^選択肢と根拠/).closest('details') as HTMLDetailsElement).open;
    expect(folded('論点 1：上限をどうするか')).toBe(true);
    expect(folded('論点 2：年額割引を付けるか')).toBe(false);
    expect(folded('論点 3：誰が担当するか')).toBe(false);
  });
  it('lets a tentative decision be confirmed right here', async () => {
    const h = await show();
    await h.user.click(within(region('論点 3：誰が担当するか')).getByRole('button', { name: '確定' }));
    expect(h.ops()).toEqual([{ op: 'confirm', id: 'i13', baseVersion: 1 }]);
  });
  it('collects what belongs to no topic in a section of its own, only when there is something', async () => {
    await show([...board, makeItem({ id: 'k20', kind: 'parking', text: 'デザイン刷新' }), makeItem({ id: 'i521', kind: 'note', text: '学割' })]);
    const loose = region('議題に属さない項目');
    expect(within(loose).getByRole('heading', { level: 2, name: '議題に属さない項目' })).toBeTruthy();
    expect(names(within(loose).getAllByRole('group'))).toEqual(['パーキングロット', 'メモ']);
    expect(within(loose).getByRole('article', { name: 'パーキングロット：デザイン刷新' })).toBeTruthy();
    expect(screen.queryByText(/まだ内容がありません/)).toBeNull();
  });
  it('has no such section otherwise', async () => {
    await show();
    expect(screen.queryByRole('region', { name: '議題に属さない項目' })).toBeNull();
  });

  describe('adding', () => {
    const open = async (label: string, options: BoardOptions = {}) => {
      const h = await show(board, options);
      await h.user.click(screen.getByRole('button', { name: label }));
      const form = screen.getByRole('form', { name: label });
      return { ...h, form, text: within(form).getByLabelText('内容') as HTMLInputElement, kind: within(form).getByLabelText('種類') as HTMLSelectElement, submit: within(form).getByRole('button', { name: '追加' }) as HTMLButtonElement };
    };
    const offered = (select: HTMLSelectElement): Array<string | null> => within(select).getAllByRole('option').map((option) => option.textContent);

    it('offers what fits under a topic, an issue, an option and at the top level', async () => {
      const h = await show();
      for (const [label, kinds] of [
        ['「料金」に追加', ['論点', '未決', 'アクション', '前提・事実', 'リスク', 'パーキングロット', 'メモ']],
        ['「年額割引を付けるか」に追加', ['選択肢', '未決', 'アクション', '前提・事実', 'リスク', 'パーキングロット', 'メモ']],
        ['「2 か月分無料」に追加', ['賛成の根拠', '懸念・反対']],
        ['議題やカードを追加', ['議題', '論点', '未決', 'アクション', 'パーキングロット', 'メモ']],
      ] as const) {
        await h.user.click(screen.getByRole('button', { name: label }));
        const form = screen.getByRole('form', { name: label });
        expect(offered(within(form).getByLabelText('種類') as HTMLSelectElement)).toEqual(kinds);
        await h.user.click(within(form).getByRole('button', { name: 'キャンセル' }));
        expect(screen.queryByRole('form', { name: label })).toBeNull();
      }
      expect(screen.queryByRole('button', { name: '「転換率は 4%」に追加' })).toBeNull();
      expect(h.ops()).toEqual([]);
    });
    it('puts the cursor in the text field, which is bounded and must not be blank', async () => {
      const { text, submit, user, form, settle } = await open('「料金」に追加');
      expect(document.activeElement).toBe(text);
      expect(text.maxLength).toBe(MAX_TEXT);
      expect(submit.disabled).toBe(true);
      await user.type(text, '   ');
      expect(submit.disabled).toBe(true);
      await user.type(text, 'x');
      expect(submit.disabled).toBe(false);
      expect(fireEvent.submit(form)).toBe(false);
      await settle();
    });
    it('adds the card under its parent, closes and selects it', async () => {
      const { text, kind, user, ops, settle, store } = await open('「料金」に追加');
      await user.selectOptions(kind, 'リスク');
      await user.type(text, '  競合が値下げする {Enter}');
      await settle();
      expect(ops()).toEqual([{ op: 'add', kind: 'risk', text: '競合が値下げする', parentId: 'i1001' }]);
      expect(screen.queryByRole('form', { name: '「料金」に追加' })).toBeNull();
      const added = within(region('議題 1：料金')).getByRole('article', { name: 'リスク：競合が値下げする' });
      expect(store.getState().selection).toEqual([added.getAttribute('data-id')]);
      await user.click(screen.getByRole('button', { name: '「料金」に追加' }));
      expect((screen.getByLabelText('内容') as HTMLInputElement).value).toBe('');
    });
    it('adds the first kind offered by default, at the top level without a parent', async () => {
      const { text, submit, user, ops, settle } = await open('議題やカードを追加');
      await user.type(text, '次回の予定');
      await user.click(submit);
      await settle();
      expect(ops()).toEqual([{ op: 'add', kind: 'topic', text: '次回の予定', parentId: '' }]);
      expect(region('議題 3：次回の予定')).toBeTruthy();
    });
    it('keeps the form and the text when saving fails', async () => {
      const { text, submit, user, settle, store, backend } = await open('「料金」に追加');
      backend.fail.ops = 500;
      await user.type(text, '残る文');
      await user.click(submit);
      await settle();
      expect((screen.getByLabelText('内容') as HTMLInputElement).value).toBe('残る文');
      expect(store.getState().notices.map((notice) => notice.text)).toEqual([TEXT.failed]);
      expect(store.getState().selection).toEqual([]);
    });
    it('closes with Esc, not with other keys', async () => {
      const { text, user } = await open('「料金」に追加');
      await user.type(text, 'a');
      expect(screen.getByRole('form', { name: '「料金」に追加' })).toBeTruthy();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('form', { name: '「料金」に追加' })).toBeNull();
    });
  });

  describe('deleted cards', () => {
    const withDeleted = [
      ...board,
      makeItem({ id: 'i330', kind: 'fact', parentId: 'i1001', text: '誤りのカード', deleted: true, version: 4 }),
      makeItem({ id: 'i431', kind: 'link', from: 'i310', to: 'i911', linkType: 'supports', deleted: true }),
    ];
    it('are listed (links aside) and can be restored', async () => {
      const h = await show(withDeleted);
      const list = within(screen.getByText('削除済み（1）').closest('details') as HTMLElement).getAllByRole('listitem');
      expect(list.map((entry) => entry.textContent)).toEqual(['前提・事実誤りのカード復元']);
      await h.user.click(screen.getByRole('button', { name: '復元' }));
      expect(h.ops()).toEqual([{ op: 'restore', id: 'i330', baseVersion: 4 }]);
      await h.settle();
      expect(screen.queryByText(/削除済み/)).toBeNull();
      expect(screen.getByRole('article', { name: '前提・事実：誤りのカード' })).toBeTruthy();
    });
    it('are not mentioned when there are none', async () => {
      await show();
      expect(screen.queryByText(/削除済み/)).toBeNull();
    });
    it('are listed right after one is deleted', async () => {
      const h = await show(board, { prepare: (store) => store.select(['i310']) });
      await h.user.click(screen.getByRole('button', { name: '削除' }));
      await h.settle();
      expect(screen.getByText('削除済み（1）')).toBeTruthy();
    });
  });

  describe('while the past is shown', () => {
    const past: BoardOptions = {
      before: (backend) => void (backend.events = [makeEvent(1, [...board, makeItem({ id: 'i330', kind: 'fact', text: '消えた', deleted: true })]), makeEvent(2, [])]),
      prepare: async (store) => {
        await store.loadEvents();
        store.replayTo(1);
      },
    };
    it('nothing can be added or restored', async () => {
      await show(board, past);
      expect(screen.queryByRole('button', { name: /に追加$/ })).toBeNull();
      expect(screen.queryByRole('button', { name: '議題やカードを追加' })).toBeNull();
      expect((screen.getByRole('button', { name: '復元' }) as HTMLButtonElement).disabled).toBe(true);
    });
    it('and on the live board it can', async () => {
      await show([...board, makeItem({ id: 'i330', kind: 'fact', text: '消えた', deleted: true })]);
      expect((screen.getByRole('button', { name: '復元' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('scrolls a card into view when it is selected from elsewhere (inbox, transcript)', async () => {
    const h = await show();
    expect(revealed).toEqual([]);
    h.store.select(['i109', 'i310']);
    await h.settle();
    expect(revealed.map((entry) => entry.element.getAttribute('aria-label'))).toEqual(['アクション：料金表をまとめる']);
    h.store.select(['i6']);
    await h.settle();
    expect(revealed.at(-1)?.element.getAttribute('aria-label')).toBe('論点 2：年額割引を付けるか');
    h.store.select(['i1012']);
    await h.settle();
    expect(revealed.at(-1)?.element.getAttribute('aria-label')).toBe('議題 2：体制');
    fireEvent.scroll(window);
    expect(revealed).toHaveLength(3);
  });
});
