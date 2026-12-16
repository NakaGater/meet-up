import { describe, expect, it } from 'vitest';
import type { BoardItem, ItemKind, ItemStatus } from '../../../../src/core/types.js';
import { makeItem } from '../../fakeBackend.kit.js';
import { viewOf } from '../../model.js';
import { group, SECTIONS, sectionOf, tally } from './groups.js';

const card = (id: string, kind: ItemKind, status: ItemStatus = '', over: Partial<BoardItem> = {}): BoardItem => makeItem({ id, kind, status, ...over });
const childrenOf = (items: BoardItem[]) => viewOf(items).unassigned;

describe('group', () => {
  it('lists the sections in reading order with their words and colours', () => {
    expect(SECTIONS).toEqual([
      { key: 'decided', label: '決定', tone: 'decision' },
      { key: 'issue', label: '論点', tone: 'issue' },
      { key: 'open', label: '未決', tone: 'open_question' },
      { key: 'action', label: 'アクション', tone: 'action_item' },
      { key: 'premise', label: '前提・リスク', tone: 'fact' },
      { key: 'parking', label: 'パーキングロット', tone: 'parking' },
      { key: 'note', label: 'メモ', tone: 'note' },
    ]);
  });

  it.each([
    ['issue', 'decided', 'decided'],
    ['issue', 'tentative', 'decided'],
    ['issue', 'diverging', 'issue'],
    ['issue', 'converging', 'issue'],
    ['issue', 'deferred', 'issue'],
    ['open_question', 'open', 'open'],
    ['action_item', 'todo', 'action'],
    ['action_item', 'done', 'action'],
    ['fact', '', 'premise'],
    ['risk', '', 'premise'],
    ['parking', '', 'parking'],
    ['note', '', 'note'],
    ['option', 'open', 'note'],
    ['pro', '', 'note'],
    ['con', '', 'note'],
    ['topic', 'done', 'note'],
    ['link', '', 'note'],
    ['action_item', 'decided', 'action'],
    ['option', 'tentative', 'note'],
  ] as Array<[ItemKind, ItemStatus, string]>)('puts a %s (%s) under %s', (kind, status, key) => {
    expect(sectionOf({ item: card('x1', kind, status), children: [] })).toBe(key);
  });

  it('keeps only the sections that have something, cards in board order', () => {
    const sections = group(childrenOf([card('c3', 'risk'), card('c1', 'fact'), card('c2', 'issue', 'decided'), card('c4', 'action_item', 'todo')]));
    expect(sections.map((section) => [section.label, section.tone, section.nodes.map((node) => node.item.id)])).toEqual([
      ['決定', 'decision', ['c2']],
      ['アクション', 'action_item', ['c4']],
      ['前提・リスク', 'fact', ['c1', 'c3']],
    ]);
    expect(group([])).toEqual([]);
  });
});

describe('tally', () => {
  it('counts decisions, tentative decisions, what is open and the actions still to do', () => {
    const view = viewOf([
      card('t1', 'topic', 'active'),
      card('i1', 'issue', 'decided', { parentId: 't1' }),
      card('i2', 'issue', 'decided'),
      card('i3', 'issue', 'tentative', { parentId: 't1' }),
      card('i4', 'issue', 'diverging'),
      card('i5', 'issue', 'converging'),
      card('i6', 'issue', 'deferred'),
      card('q1', 'open_question', 'open', { parentId: 'i4' }),
      card('q2', 'open_question', 'resolved'),
      card('a1', 'action_item', 'todo'),
      card('a2', 'action_item', 'todo', { parentId: 't1' }),
      card('a3', 'action_item', 'done'),
      card('a4', 'action_item', 'todo', { deleted: true }),
      card('o1', 'option', 'open', { parentId: 'i4' }),
    ]);
    expect(tally(view)).toEqual({ decided: 2, tentative: 1, open: 4, actions: 2 });
    expect(tally(viewOf([]))).toEqual({ decided: 0, tentative: 0, open: 0, actions: 0 });
  });
  it('does not count an action or an option by a status of another kind', () => {
    expect(tally(viewOf([card('a1', 'action_item', 'done'), card('o1', 'option', 'open'), card('t1', 'topic', 'done')]))).toEqual({ decided: 0, tentative: 0, open: 0, actions: 0 });
  });
});
