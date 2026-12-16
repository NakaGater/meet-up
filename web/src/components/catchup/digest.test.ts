import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { makeItem } from '../../fakeBackend.kit.js';
import { digest, isEmpty } from './digest.js';

const meeting = { summary: '', nextUp: '' };
let order = 0;
const card = (over: Partial<BoardItem> & { id: string; kind: BoardItem['kind'] }): BoardItem => makeItem({ order: ++order, ...over });
const of = (items: BoardItem[], m = meeting) => digest(m, items);

describe('digest', () => {
  it('is empty for an empty board, and says so', () => {
    expect(of([])).toEqual({ summary: '', topic: '', nextUp: '', decided: [], tentative: [], questions: [], actions: [] });
    expect(isEmpty(of([]))).toBe(true);
  });
  it('carries the summary and what to decide next as they are', () => {
    const value = of([], { summary: 'いまの状況', nextUp: '上限を決める' });
    expect(value.summary).toBe('いまの状況');
    expect(value.nextUp).toBe('上限を決める');
    expect(isEmpty(value)).toBe(false);
    expect(isEmpty(of([], { summary: 'x', nextUp: '' }))).toBe(false);
    expect(isEmpty(of([], { summary: '', nextUp: 'y' }))).toBe(false);
  });

  describe('the current topic', () => {
    const topic = (id: string, status: BoardItem['status'], text: string, activeSince = '') => card({ id, kind: 'topic', status, text, activeSince });
    it('is the topic being discussed', () => {
      expect(of([topic('i1', 'done', '前の議題'), topic('i2', 'active', '料金', '2026-12-15T00:05:00.000Z'), topic('i3', 'pending', 'これから')]).topic).toBe('料金');
      expect(isEmpty(of([topic('i2', 'active', '料金')]))).toBe(false);
    });
    it('is the one that became active last when several are', () => {
      const items = [topic('i1', 'active', '先', '2026-12-15T00:05:00.000Z'), topic('i2', 'active', '後', '2026-12-15T00:09:00.000Z'), topic('i3', 'active', '中', '2026-12-15T00:07:00.000Z')];
      expect(of(items).topic).toBe('後');
      expect(of([...items].reverse()).topic).toBe('後');
    });
    it('is empty when none is active, or the active one was deleted', () => {
      expect(of([topic('i1', 'pending', 'x'), topic('i2', 'done', 'y')]).topic).toBe('');
      expect(of([card({ id: 'i1', kind: 'topic', status: 'active', text: 'x', deleted: true })]).topic).toBe('');
    });
    it('ignores an active status on something that is not a topic', () => {
      expect(of([card({ id: 'i1', kind: 'issue', status: 'active' as never, text: 'x' })]).topic).toBe('');
    });
  });

  describe('decisions', () => {
    const issue = (id: string, status: BoardItem['status'], over: Partial<BoardItem> = {}) => card({ id, kind: 'issue', status, text: `論点${id}`, ...over });
    const option = (id: string, parentId: string, text: string, over: Partial<BoardItem> = {}) => card({ id, kind: 'option', parentId, text, status: 'open', ...over });
    it('separates decided from tentative, with the chosen option as the answer', () => {
      const items = [
        issue('i1', 'decided', { chosen: ['i11'] }),
        option('i11', 'i1', '月 3 回まで'),
        option('i12', 'i1', '無制限'),
        issue('i2', 'tentative', { chosen: ['i21', 'i22'] }),
        option('i21', 'i2', 'A 案'),
        option('i22', 'i2', 'B 案'),
        issue('i3', 'diverging'),
      ];
      const value = of(items);
      expect(value.decided).toEqual([{ id: 'i1', text: '論点i1', note: '月 3 回まで' }]);
      expect(value.tentative).toEqual([{ id: 'i2', text: '論点i2', note: 'A 案、B 案' }]);
    });
    it('falls back to the issue detail for a decision without options', () => {
      expect(of([issue('i1', 'decided', { detail: '来月から有料にする' })]).decided).toEqual([{ id: 'i1', text: '論点i1', note: '来月から有料にする' }]);
    });
    it('does not count a chosen id that is no (visible) option', () => {
      const items = [
        issue('i1', 'decided', { chosen: ['i11', 'i12', 'i13', 'i99'], detail: '詳細' }),
        option('i11', 'i1', '消された案', { deleted: true }),
        card({ id: 'i12', kind: 'fact', parentId: 'i1', text: '事実' }),
      ];
      expect(of(items).decided[0]?.note).toBe('詳細');
    });
    it('does not count an option whose ancestor was deleted', () => {
      const items = [issue('i1', 'decided', { chosen: ['i11'], detail: '詳細' }), option('i11', 'i1', '案')];
      expect(of(items).decided[0]?.note).toBe('案');
      const hidden = [issue('i1', 'decided', { chosen: ['i11'], detail: '詳細', deleted: true }), option('i11', 'i1', '案')];
      expect(of(hidden).decided).toEqual([]);
    });
    it('leaves out deleted decisions', () => {
      expect(of([issue('i1', 'decided', { deleted: true })]).decided).toEqual([]);
    });
    it('keeps board order', () => {
      const value = of([issue('i2', 'decided', { order: 20 }), issue('i1', 'decided', { order: 10 })]);
      expect(value.decided.map((entry) => entry.id)).toEqual(['i1', 'i2']);
    });
    it('only issues can be decisions', () => {
      expect(of([card({ id: 'i1', kind: 'option', status: 'tentative' as never, text: 'x' })]).tentative).toEqual([]);
    });
  });

  describe('open questions and actions', () => {
    it('lists open questions (not resolved ones) with who answers', () => {
      const value = of([
        card({ id: 'i1', kind: 'open_question', status: 'open', text: '料金は？', owner: '田中', due: '金曜' }),
        card({ id: 'i2', kind: 'open_question', status: 'resolved', text: '済んだ' }),
        card({ id: 'i3', kind: 'open_question', status: 'open', text: '誰が？' }),
        card({ id: 'i4', kind: 'open_question', status: 'open', text: '消した', deleted: true }),
      ]);
      expect(value.questions).toEqual([
        { id: 'i1', text: '料金は？', note: '担当：田中 ・ 期限：金曜' },
        { id: 'i3', text: '誰が？', note: '' },
      ]);
    });
    it('lists actions that are not done, with owner and due as far as they are set', () => {
      const value = of([
        card({ id: 'i1', kind: 'action_item', status: 'todo', text: '見積', owner: '佐藤' }),
        card({ id: 'i2', kind: 'action_item', status: 'todo', text: '連絡', due: '明日' }),
        card({ id: 'i3', kind: 'action_item', status: 'done', text: '完了済み' }),
        card({ id: 'i4', kind: 'action_item', status: 'todo', text: '消した', deleted: true }),
      ]);
      expect(value.actions).toEqual([
        { id: 'i1', text: '見積', note: '担当：佐藤' },
        { id: 'i2', text: '連絡', note: '期限：明日' },
      ]);
    });
    it('ignores kinds that are not part of the digest', () => {
      const value = of([card({ id: 'i1', kind: 'fact', text: 'f' }), card({ id: 'i2', kind: 'note', text: 'n' }), card({ id: 'i3', kind: 'risk', text: 'r' }), card({ id: 'i4', kind: 'parking', text: 'p' })]);
      expect(isEmpty(value)).toBe(true);
    });
    it('is not empty as soon as anything is in a list', () => {
      expect(isEmpty(of([card({ id: 'i1', kind: 'action_item', status: 'todo', text: 'a' })]))).toBe(false);
      expect(isEmpty(of([card({ id: 'i1', kind: 'open_question', status: 'open', text: 'q' })]))).toBe(false);
      expect(isEmpty(of([card({ id: 'i1', kind: 'issue', status: 'tentative', text: 'q' })]))).toBe(false);
      expect(isEmpty(of([card({ id: 'i1', kind: 'issue', status: 'decided', text: 'q' })]))).toBe(false);
    });
  });
});
