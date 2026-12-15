import { describe, expect, it } from 'vitest';
import { makeItem, makePatch, makeSnapshot } from './harness.test.kit.js';
import {
  KIND_LABEL,
  ORIGIN_LABEL,
  STATUS_LABELS,
  applyPatch,
  applySnapshot,
  deletedItems,
  itemsOfKind,
  labeled,
  mergeItem,
  progress,
  statusLabel,
  toMarkdown,
  topicName,
} from './state.js';

describe('labels', () => {
  it('names the sections', () => {
    expect(KIND_LABEL).toEqual({
      topic: '進捗',
      decision: '決定事項',
      open_question: '未決事項',
      action_item: 'アクションアイテム',
    });
  });

  it('names every status of every kind', () => {
    expect(STATUS_LABELS).toEqual({
      topic: { pending: '未着手', active: '議論中', done: '完了' },
      decision: { decided: '決定' },
      open_question: { open: '未決', resolved: '解決済み' },
      action_item: { todo: '未完了', done: '完了' },
    });
    expect(statusLabel('topic', 'active')).toBe('議論中');
    expect(statusLabel('action_item', 'done')).toBe('完了');
  });

  it('shows an unknown status as is', () => {
    expect(statusLabel('decision', 'weird')).toBe('weird');
  });

  it('names the origins', () => {
    expect(ORIGIN_LABEL).toEqual({ ai: 'AI作成', human: '手動追加' });
  });

  it('labels a value only when there is one', () => {
    expect(labeled('担当', '佐藤')).toBe('担当: 佐藤');
    expect(labeled('担当', '')).toBe('');
  });
});

describe('applySnapshot', () => {
  it('takes the first snapshot', () => {
    const next = makeSnapshot();
    expect(applySnapshot(undefined, next)).toBe(next);
  });

  it('replaces the board with a snapshot of the same or a newer revision', () => {
    const prev = makeSnapshot([], { revision: 5 });
    const same = makeSnapshot([makeItem({ id: 'i1' })], { revision: 5 });
    const newer = makeSnapshot([], { revision: 6 });
    expect(applySnapshot(prev, same)).toBe(same);
    expect(applySnapshot(prev, newer)).toBe(newer);
  });

  it('keeps the board when the snapshot is older than what is shown', () => {
    const prev = makeSnapshot([], { revision: 5 });
    expect(applySnapshot(prev, makeSnapshot([], { revision: 4 }))).toBe(prev);
  });
});

describe('mergeItem', () => {
  const board = makeSnapshot([makeItem({ id: 'i1', version: 2, text: '旧' }), makeItem({ id: 'i2' })]);

  it('adds an unknown item and keeps the others', () => {
    const added = makeItem({ id: 'i3' });
    expect(mergeItem(board, added).items).toEqual([...board.items, added]);
  });

  it('replaces an item with a newer or equal version in place', () => {
    const newer = makeItem({ id: 'i1', version: 3, text: '新' });
    expect(mergeItem(board, newer).items).toEqual([newer, board.items[1]]);
    const equal = makeItem({ id: 'i1', version: 2, text: '同版' });
    expect(mergeItem(board, equal).items[0]).toEqual(equal);
  });

  it('ignores a version older than the one shown', () => {
    expect(mergeItem(board, makeItem({ id: 'i1', version: 1, text: '古い' }))).toBe(board);
  });

  it('does not modify the given board', () => {
    mergeItem(board, makeItem({ id: 'i1', version: 9 }));
    expect(board.items[0]?.version).toBe(2);
  });
});

describe('applyPatch', () => {
  const board = makeSnapshot([makeItem({ id: 'i1', text: '旧' })], { revision: 5, title: '定例', summary: '要約' });

  it('applies the next revision: items by id, meeting fields, revision', () => {
    const changed = makeItem({ id: 'i1', version: 2, text: '新' });
    const added = makeItem({ id: 'i2' });
    const result = applyPatch(board, makePatch(6, [changed, added], { summary: '新しい要約', status: 'ended' }));

    expect(result.gap).toBe(false);
    expect(result.state.items).toEqual([changed, added]);
    expect(result.state.meeting).toEqual({ ...board.meeting, summary: '新しい要約', status: 'ended', revision: 6 });
    expect(result.state.access).toBe('edit');
  });

  it('keeps meeting fields when the patch carries only items', () => {
    const result = applyPatch(board, makePatch(6, []));
    expect(result.state.meeting).toEqual({ ...board.meeting, revision: 6 });
  });

  it('uses the revision of the patch even if the meeting part carries another one', () => {
    expect(applyPatch(board, makePatch(6, [], { revision: 99 })).state.meeting.revision).toBe(6);
  });

  it.each([5, 4])('ignores a stale patch (revision %i when at 5)', (revision) => {
    const result = applyPatch(board, makePatch(revision, [makeItem({ id: 'i1', version: 9, text: '古い' })], { title: 'x' }));
    expect(result).toEqual({ state: board, gap: false });
    expect(result.state).toBe(board);
  });

  it('applies a patch that skips revisions and reports the gap', () => {
    const result = applyPatch(board, makePatch(7, [makeItem({ id: 'i9' })]));
    expect(result.gap).toBe(true);
    expect(result.state.meeting.revision).toBe(7);
    expect(result.state.items.map((i) => i.id)).toEqual(['i1', 'i9']);
  });
});

describe('selectors', () => {
  const board = makeSnapshot([
    makeItem({ id: 'i3', kind: 'topic', status: 'done', text: '予算', order: 3 }),
    makeItem({ id: 'i1', kind: 'topic', status: 'active', text: '採用', order: 1 }),
    makeItem({ id: 'i2', kind: 'topic', status: 'done', text: '消えた議題', order: 2, deleted: true }),
    makeItem({ id: 'i4', kind: 'topic', status: 'pending', text: 'その他', order: 4 }),
    makeItem({ id: 'i5', kind: 'decision', text: '決めた', order: 5 }),
    makeItem({ id: 'i6', kind: 'action_item', status: 'done', text: '済んだ作業', order: 6 }),
  ]);

  it('lists the live items of a kind in board order', () => {
    expect(itemsOfKind(board, 'topic').map((i) => i.text)).toEqual(['採用', '予算', 'その他']);
    expect(itemsOfKind(board, 'decision').map((i) => i.text)).toEqual(['決めた']);
    expect(itemsOfKind(board, 'open_question')).toEqual([]);
  });

  it('lists the deleted items of every kind in board order', () => {
    const withDeleted = makeSnapshot([
      ...board.items,
      makeItem({ id: 'i7', kind: 'decision', text: '取り消し', order: 7, deleted: true }),
      makeItem({ id: 'i0', kind: 'action_item', text: '不要な作業', order: 0, deleted: true }),
    ]);
    expect(deletedItems(withDeleted).map((i) => i.text)).toEqual(['不要な作業', '消えた議題', '取り消し']);
    expect(withDeleted.items.at(-1)?.id).toBe('i0');
    expect(deletedItems(makeSnapshot([makeItem({ id: 'i1' })]))).toEqual([]);
  });

  it('does not reorder the board itself', () => {
    itemsOfKind(board, 'topic');
    expect(board.items[0]?.id).toBe('i3');
  });

  it('counts finished topics out of live topics', () => {
    expect(progress(board)).toEqual({ done: 1, total: 3 });
    expect(progress(makeSnapshot())).toEqual({ done: 0, total: 0 });
  });

  it('resolves the name of a live topic only', () => {
    expect(topicName(board, 'i1')).toBe('採用');
    expect(topicName(board, 'i2')).toBe('');
    expect(topicName(board, 'i5')).toBe('');
    expect(topicName(board, '')).toBe('');
  });
});

describe('toMarkdown', () => {
  it('exports the whole board', () => {
    const board = makeSnapshot(
      [
        makeItem({ id: 'i1', kind: 'topic', status: 'done', text: '採用計画' }),
        makeItem({ id: 'i2', kind: 'topic', status: 'active', text: '予算', detail: '来期分' }),
        makeItem({ id: 'i3', kind: 'topic', status: 'pending', text: 'その他' }),
        makeItem({ id: 'i4', kind: 'decision', text: 'エンジニアを2名採用する', detail: '4月入社を目標', topicId: 'i1' }),
        makeItem({ id: 'i5', kind: 'decision', text: '定例は継続' }),
        makeItem({ id: 'i6', kind: 'open_question', status: 'open', text: '予算の上限は?', topicId: 'i2' }),
        makeItem({ id: 'i7', kind: 'open_question', status: 'resolved', text: '会議室は?' }),
        makeItem({ id: 'i8', kind: 'action_item', status: 'todo', text: '求人票を書く', owner: '佐藤', due: '来週金曜', topicId: 'i1' }),
        makeItem({ id: 'i9', kind: 'action_item', status: 'done', text: '議事録共有', owner: '鈴木' }),
        makeItem({ id: 'i10', kind: 'action_item', status: 'todo', text: '見積もり依頼', due: '月末' }),
        makeItem({ id: 'i11', kind: 'action_item', status: 'todo', text: '削除済み', deleted: true }),
      ],
      { title: '週次定例', summary: '採用と予算を議論した。' },
    );

    expect(toMarkdown(board)).toBe(
      [
        '# 週次定例',
        '',
        '## 全体サマリー',
        '採用と予算を議論した。',
        '',
        '## 進捗（1/3 完了）',
        '- [x] 採用計画（完了）',
        '- [ ] 予算（議論中）',
        '  来期分',
        '- [ ] その他（未着手）',
        '',
        '## 決定事項',
        '- エンジニアを2名採用する（トピック: 採用計画）',
        '  4月入社を目標',
        '- 定例は継続',
        '',
        '## 未決事項',
        '- [ ] 予算の上限は?（トピック: 予算）',
        '- [x] 会議室は?',
        '',
        '## アクションアイテム',
        '- [ ] 求人票を書く（トピック: 採用計画 / 担当: 佐藤 / 期限: 来週金曜）',
        '- [x] 議事録共有（担当: 鈴木）',
        '- [ ] 見積もり依頼（期限: 月末）',
        '',
      ].join('\n'),
    );
  });

  it('marks empty parts', () => {
    expect(toMarkdown(makeSnapshot([], { title: '空の会議' }))).toBe(
      [
        '# 空の会議',
        '',
        '## 全体サマリー',
        '（なし）',
        '',
        '## 進捗（0/0 完了）',
        '（なし）',
        '',
        '## 決定事項',
        '（なし）',
        '',
        '## 未決事項',
        '（なし）',
        '',
        '## アクションアイテム',
        '（なし）',
        '',
      ].join('\n'),
    );
  });
});
