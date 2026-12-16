// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem, ItemKind } from '../../../../src/core/types.js';
import { makeEvent, makeItem, makeSnapshot, renderBoard, type BoardOptions } from '../../harness.test.kit.js';
import { Card } from './Card.js';

const show = (items: BoardItem[], id: string, options: BoardOptions = {}, extra: { onSelect?: (event: MouseEvent) => void; layout?: 'row' } = {}) =>
  renderBoard((ctx) => <Card item={ctx.model.items.find((item) => item.id === id) as BoardItem} ctx={ctx} {...extra} />, makeSnapshot(items), options);
const card = (name: string): HTMLElement => screen.getByRole('article', { name });

describe('Card', () => {
  it.each([
    ['pro', '賛成の根拠'],
    ['con', '懸念・反対'],
    ['fact', '前提・事実'],
    ['risk', 'リスク'],
    ['open_question', '未決'],
    ['action_item', 'アクション'],
    ['parking', 'パーキングロット'],
    ['note', 'メモ'],
    ['option', '選択肢'],
  ] as Array<[ItemKind, string]>)('shows a %s card with its kind in words and its text', async (kind, label) => {
    await show([makeItem({ id: 'i201', kind, text: 'カードの文言', detail: '補足の説明' })], 'i201');
    const article = card(`${label}：カードの文言`);
    expect(within(article).getByText(label)).toBeTruthy();
    expect(within(article).getByText('カードの文言')).toBeTruthy();
    expect(within(article).getByText('補足の説明')).toBeTruthy();
  });

  it('shows who said it, only when known', async () => {
    await show([makeItem({ id: 'i201', kind: 'pro', speaker: '佐藤' })], 'i201');
    expect(screen.getByText('佐藤')).toBeTruthy();
    expect(screen.getByTitle('佐藤').textContent).toBe('佐');
  });
  it('shows no speaker when unknown', async () => {
    await show([makeItem({ id: 'i201', kind: 'pro' })], 'i201');
    expect(screen.queryByTitle('話者不明')).toBeNull();
  });

  it('marks low-confidence AI cards 要確認 and asks whether the content is right', async () => {
    const h = await show([makeItem({ id: 'i201', kind: 'fact', confidence: 'low', version: 3 })], 'i201');
    expect(screen.getByText('要確認')).toBeTruthy();
    const chip = screen.getByRole('group', { name: '内容の確認' });
    expect(within(chip).getByText('この内容で合っていますか？')).toBeTruthy();
    await h.user.click(within(chip).getByRole('button', { name: '合っている' }));
    expect(h.ops()).toEqual([{ op: 'confirm', id: 'i201', baseVersion: 3 }]);
    await h.settle();
    expect(screen.queryByText('要確認')).toBeNull();
    expect(screen.queryByRole('group', { name: '内容の確認' })).toBeNull();
    expect(screen.getByText('確認済み')).toBeTruthy();
    expect(screen.getByTitle('田中が確認')).toBeTruthy();
  });

  it('withdraws a low-confidence card with 違う', async () => {
    const h = await show([makeItem({ id: 'i201', kind: 'fact', confidence: 'low' })], 'i201');
    await h.user.click(screen.getByRole('button', { name: '違う' }));
    expect(h.ops()).toEqual([{ op: 'reject', id: 'i201', baseVersion: 1 }]);
  });

  it('has no check on confident cards, nor once the hint was dismissed, nor a confirmed badge by default', async () => {
    await show([makeItem({ id: 'i201', kind: 'fact' }), makeItem({ id: 'i202', kind: 'fact', confidence: 'low' })], 'i201');
    expect(screen.queryByText('要確認')).toBeNull();
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByText('確認済み')).toBeNull();
  });
  it('keeps the 要確認 mark but drops the question once this user dismissed the hint', async () => {
    await show([makeItem({ id: 'i201', kind: 'fact', confidence: 'low' })], 'i201', { dismissed: ['low_confidence:i201'] });
    expect(screen.getByText('要確認')).toBeTruthy();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('does not ask about the content for other kinds of hints on the card', async () => {
    await show([makeItem({ id: 'i101', kind: 'action_item', status: 'todo' })], 'i101');
    expect(screen.getByText('担当未定')).toBeTruthy();
    expect(screen.queryByRole('group', { name: '内容の確認' })).toBeNull();
  });

  it('marks an unanswered concern', async () => {
    const items = [makeItem({ id: 'i1', kind: 'issue', status: 'diverging' }), makeItem({ id: 'i202', kind: 'con', parentId: 'i1' }), makeItem({ id: 'i203', kind: 'pro', parentId: 'i1' })];
    const h = await show(items, 'i202');
    expect(screen.queryByText('未回答')).toBeNull();
    await h.advance(6 * 60 * 1000);
    expect(screen.getByText('未回答')).toBeTruthy();
  });

  it('shows the lock and pin marks for hand-edited and pinned cards only', async () => {
    await show([makeItem({ id: 'i201', kind: 'fact', lockedFields: ['text'], pos: { x: 1, y: 2 } })], 'i201');
    expect(screen.getByText('編集済み')).toBeTruthy();
    expect(screen.getByText('位置固定')).toBeTruthy();
  });
  it('shows neither mark on an untouched card', async () => {
    await show([makeItem({ id: 'i201', kind: 'fact' })], 'i201');
    expect(screen.queryByText('編集済み')).toBeNull();
    expect(screen.queryByText('位置固定')).toBeNull();
  });

  describe('options', () => {
    const items = (issue: Partial<BoardItem>, option: Partial<BoardItem> = {}) => [
      makeItem({ id: 'i1', kind: 'issue', ...issue }),
      makeItem({ id: 'i602', kind: 'option', parentId: 'i1', text: '案A' }),
      makeItem({ id: 'i603', kind: 'option', parentId: 'i1', text: '案B', ...option }),
    ];
    it('carries its letter', async () => {
      await show(items({}), 'i603');
      expect(within(card('選択肢：案B')).getByText('B')).toBeTruthy();
    });
    it.each([
      [{ status: 'decided', chosen: ['i603'] }, {}, '決定'],
      [{ status: 'tentative', chosen: ['i603'] }, {}, '仮決定'],
      [{ status: 'converging' }, { status: 'rejected' }, '不採用'],
      [{ status: 'converging' }, { status: 'withdrawn' }, '撤回'],
    ] as Array<[Partial<BoardItem>, Partial<BoardItem>, string]>)('shows how it stands: %j %j → %s', async (issue, option, seal) => {
      await show(items(issue, option), 'i603');
      expect(within(card('選択肢：案B')).getByText(seal)).toBeTruthy();
    });
    it('shows no seal while open', async () => {
      await show(items({ status: 'diverging' }), 'i603');
      for (const seal of ['決定', '仮決定', '不採用', '撤回']) expect(screen.queryByText(seal)).toBeNull();
    });
    it('shows why it was dropped', async () => {
      await show(items({}, { status: 'rejected', rejectedReason: 'コストが高い' }), 'i603');
      expect(screen.getByText('理由：コストが高い')).toBeTruthy();
    });
    it('shows no reason line without a reason', async () => {
      await show(items({}), 'i603');
      expect(screen.queryByText(/理由：/)).toBeNull();
    });
  });

  describe('actions and open questions', () => {
    it('shows owner and due, calling out the gaps', async () => {
      await show([makeItem({ id: 'i101', kind: 'action_item', status: 'todo', owner: '鈴木', due: '11/19' })], 'i101');
      expect(screen.getByText('鈴木')).toBeTruthy();
      expect(screen.getByText('11/19')).toBeTruthy();
      expect(screen.queryByText('担当未定')).toBeNull();
      expect(screen.queryByText('期限なし')).toBeNull();
    });
    it('says when owner and due are missing', async () => {
      await show([makeItem({ id: 'i101', kind: 'action_item', status: 'todo' })], 'i101');
      expect(screen.getByText('担当未定')).toBeTruthy();
      expect(screen.getByText('期限なし')).toBeTruthy();
    });
    it('toggles an action done and back', async () => {
      const h = await show([makeItem({ id: 'i101', kind: 'action_item', status: 'todo' })], 'i101');
      const box = screen.getByRole('checkbox', { name: '完了' }) as HTMLInputElement;
      expect(box.checked).toBe(false);
      await h.user.click(box);
      expect(h.ops()).toEqual([{ op: 'update', id: 'i101', baseVersion: 1, fields: { status: 'done' } }]);
      await h.settle();
      expect((screen.getByRole('checkbox', { name: '完了' }) as HTMLInputElement).checked).toBe(true);
      await h.user.click(screen.getByRole('checkbox', { name: '完了' }));
      expect(h.ops()[1]).toEqual({ op: 'update', id: 'i101', baseVersion: 2, fields: { status: 'todo' } });
    });
    it('resolves an open question and reopens it', async () => {
      const h = await show([makeItem({ id: 'i801', kind: 'open_question', status: 'open' })], 'i801');
      await h.user.click(screen.getByRole('checkbox', { name: '解決済み' }));
      expect(h.ops()).toEqual([{ op: 'update', id: 'i801', baseVersion: 1, fields: { status: 'resolved' } }]);
      await h.settle();
      await h.user.click(screen.getByRole('checkbox', { name: '解決済み' }));
      expect(h.ops()[1]).toMatchObject({ fields: { status: 'open' } });
    });
    it('has no checkbox or owner on other kinds', async () => {
      await show([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(screen.queryByText('担当未定')).toBeNull();
    });
  });

  describe('time and evidence', () => {
    it('shows when an AI card came up, on the meeting clock', async () => {
      await show([makeItem({ id: 'i301', kind: 'fact', createdAt: '2026-12-15T00:12:05.000Z' })], 'i301');
      expect(screen.getByText('12:05')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /根拠/ })).toBeNull();
    });
    it('says 手書き on human cards', async () => {
      await show([makeItem({ id: 'i501', kind: 'note', origin: 'human', createdAt: '2026-12-15T00:12:05.000Z' })], 'i501');
      expect(screen.getByText('手書き')).toBeTruthy();
      expect(screen.queryByText('12:05')).toBeNull();
    });
    it('decides "written by a person" from the origin the server sets, never from a name: a human called "AI (bot)" is still human', async () => {
      await show([makeItem({ id: 'i501', kind: 'note', origin: 'human', updatedBy: 'AI (bot)', speaker: 'AI (bot)', createdAt: '2026-12-15T00:12:05.000Z' })], 'i501');
      expect(screen.getByText('手書き')).toBeTruthy();
      expect(card('メモ：item i501').getAttribute('data-origin')).toBe('human');
    });
    it('and an AI card edited by a person is still an AI card, whatever the name on it', async () => {
      await show([makeItem({ id: 'i301', kind: 'fact', origin: 'ai', updatedBy: '佐藤', createdAt: '2026-12-15T00:12:05.000Z' })], 'i301');
      expect(screen.getByText('12:05')).toBeTruthy();
      expect(card('前提・事実：item i301').getAttribute('data-origin')).toBe('ai');
    });
    it('opens the evidence in the transcript', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact', evidence: ['s1'], createdAt: '2026-12-15T00:03:00.000Z' })], 'i301');
      await h.user.click(screen.getByRole('button', { name: '根拠の発話を見る（3:00）' }));
      expect(h.store.getState().panel).toBe('transcript');
      expect(h.store.getState().selection).toEqual(['i301']);
    });
  });

  describe('stamps', () => {
    it('shows the stamps in use with their counts and whether I pressed them', async () => {
      await show([makeItem({ id: 'i301', kind: 'fact', reactions: { like: ['田中', '佐藤'], warn: ['佐藤'] } })], 'i301');
      expect(screen.getByRole('button', { name: '同意 2' }).getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByRole('button', { name: '懸念 1' }).getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByRole('button', { name: '同意 2' }).title).toBe('田中、佐藤');
      expect(screen.queryByRole('button', { name: /質問/ })).toBeNull();
    });
    it('toggles my stamp', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact', reactions: { like: ['佐藤'] } })], 'i301');
      await h.user.click(screen.getByRole('button', { name: '同意 1' }));
      expect(h.ops()).toEqual([{ op: 'react', id: 'i301', stamp: 'like', on: true }]);
      await h.settle();
      await h.user.click(screen.getByRole('button', { name: '同意 2' }));
      expect(h.ops()[1]).toEqual({ op: 'react', id: 'i301', stamp: 'like', on: false });
      await h.settle();
      expect(screen.getByRole('button', { name: '同意 1' }).getAttribute('aria-pressed')).toBe('false');
    });
    it('offers all three stamps once the card is selected', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
      expect(screen.queryByRole('button', { name: /同意|質問|懸念/ })).toBeNull();
      await h.user.click(card('前提・事実：item i301'));
      await h.user.click(screen.getByRole('button', { name: '質問 0' }));
      expect(screen.getByRole('button', { name: '同意 0' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '懸念 0' })).toBeTruthy();
      expect(h.ops()).toEqual([{ op: 'react', id: 'i301', stamp: 'question', on: true }]);
    });
  });

  describe('selection and toolbar', () => {
    it('selects on click and shows the toolbar', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
      expect(screen.queryByRole('toolbar')).toBeNull();
      await h.user.click(card('前提・事実：item i301'));
      expect(h.store.getState().selection).toEqual(['i301']);
      const bar = screen.getByRole('toolbar', { name: 'カードの操作' });
      expect(within(bar).getAllByRole('button').map((button) => button.textContent)).toEqual(['編集', '削除']);
    });
    it('selects with Enter on the focused card, and with no other key', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
      card('前提・事実：item i301').focus();
      await h.user.keyboard('a');
      expect(h.store.getState().selection).toEqual([]);
      await h.user.keyboard('{Enter}');
      expect(h.store.getState().selection).toEqual(['i301']);
    });
    it('lets the host take over selection (e.g. shift-click on the map)', async () => {
      const clicks: boolean[] = [];
      const h = await show([makeItem({ id: 'i301', kind: 'fact' })], 'i301', {}, { onSelect: (event) => clicks.push(event.shiftKey) });
      await h.user.keyboard('{Shift>}');
      await h.user.click(card('前提・事実：item i301'));
      expect(clicks).toEqual([true]);
      expect(h.store.getState().selection).toEqual([]);
    });
    it('deletes the card', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact', version: 4 })], 'i301');
      await h.user.click(card('前提・事実：item i301'));
      await h.user.click(screen.getByRole('button', { name: '削除' }));
      expect(h.ops()).toEqual([{ op: 'delete', id: 'i301', baseVersion: 4 }]);
    });
    it('gives hand-edited fields back to the AI', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact', lockedFields: ['text', 'detail'], version: 2 })], 'i301');
      await h.user.click(card('前提・事実：item i301'));
      await h.user.click(screen.getByRole('button', { name: 'AIに戻す' }));
      expect(h.ops()).toEqual([{ op: 'unlock', id: 'i301', baseVersion: 2, fields: ['text', 'detail'] }]);
      await h.settle();
      expect(screen.queryByRole('button', { name: 'AIに戻す' })).toBeNull();
      expect(screen.queryByText('編集済み')).toBeNull();
    });
    it('puts a pinned card back into the automatic layout', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact', pos: { x: 10, y: 20 } })], 'i301');
      await h.user.click(card('前提・事実：item i301'));
      await h.user.click(screen.getByRole('button', { name: '自動配置に戻す' }));
      expect(h.ops()).toEqual([{ op: 'unpin', id: 'i301' }]);
      await h.settle();
      expect(screen.queryByRole('button', { name: '自動配置に戻す' })).toBeNull();
    });
    it('opens the editor from the toolbar and by double-click', async () => {
      const h = await show([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
      await h.user.click(card('前提・事実：item i301'));
      await h.user.click(screen.getByRole('button', { name: '編集' }));
      expect(screen.getByRole('form', { name: '前提・事実を編集' })).toBeTruthy();
      await h.user.click(screen.getByRole('button', { name: 'キャンセル' }));
      expect(screen.queryByRole('form')).toBeNull();
      await h.user.dblClick(card('前提・事実：item i301'));
      expect(screen.getByRole('form', { name: '前提・事実を編集' })).toBeTruthy();
      expect(screen.queryByText('item i301')).toBeNull();
    });
  });

  describe('while replaying the past', () => {
    const past = makeItem({ id: 'i101', kind: 'action_item', status: 'todo', confidence: 'low', reactions: { like: ['佐藤'] }, evidence: ['s1'] });
    const replay: BoardOptions = {
      prepare: async (store, backend) => {
        backend.events = [makeEvent(1, [past])];
        await store.loadEvents();
        store.replayTo(1);
        store.select(['i101']);
      },
    };
    it('shows the card but nothing can be changed', async () => {
      const h = await show([{ ...past, text: '今の文言' }], 'i101', replay);
      expect(screen.getByText('item i101')).toBeTruthy();
      expect(screen.queryByRole('toolbar')).toBeNull();
      expect((screen.getByRole('checkbox', { name: '完了' }) as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: '同意 1' }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: '合っている' }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: '違う' }) as HTMLButtonElement).disabled).toBe(true);
      await h.user.dblClick(card('アクション：item i101'));
      expect(screen.queryByRole('form')).toBeNull();
      expect((screen.getByRole('button', { name: /根拠の発話を見る/ }) as HTMLButtonElement).disabled).toBe(false);
    });
    it('controls are enabled on the live board', async () => {
      await show([past], 'i101');
      expect((screen.getByRole('checkbox', { name: '完了' }) as HTMLInputElement).disabled).toBe(false);
      expect((screen.getByRole('button', { name: '同意 1' }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByRole('button', { name: '合っている' }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByRole('button', { name: '違う' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });
});
