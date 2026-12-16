import { describe, expect, it } from 'vitest';
import type { ItemKind } from '../../../../src/core/types.js';
import { makeItem } from '../../fakeBackend.kit.js';
import { changedFields, draftOf, EDIT_FIELDS, fieldValue, toggleId } from './edit.js';

describe('EDIT_FIELDS', () => {
  it('offers the fields that make sense per kind', () => {
    expect(EDIT_FIELDS).toEqual({
      topic: ['text', 'status', 'plannedMinutes'],
      issue: ['text', 'detail', 'status', 'optionMode', 'axis', 'chosen', 'rationale'],
      option: ['text', 'detail', 'status', 'rejectedReason', 'speaker'],
      pro: ['text', 'detail', 'speaker'],
      con: ['text', 'detail', 'speaker'],
      fact: ['text', 'detail'],
      risk: ['text', 'detail'],
      parking: ['text', 'detail'],
      note: ['text', 'detail'],
      open_question: ['text', 'detail', 'status', 'owner', 'due'],
      action_item: ['text', 'detail', 'status', 'owner', 'due'],
      link: [],
    } satisfies Record<ItemKind, string[]>);
  });
});

describe('draft', () => {
  const issue = makeItem({ id: 'i1', kind: 'issue', text: '問い', detail: '補足', status: 'tentative', optionMode: 'xor', axis: '速さ vs 質', chosen: ['o1', 'o2'], rationale: '理由' });
  it('reads values in wire form', () => {
    expect(fieldValue(issue, 'chosen')).toBe('o1,o2');
    expect(fieldValue(makeItem({ id: 't1', kind: 'topic', plannedMinutes: 15 }), 'plannedMinutes')).toBe('15');
    expect(fieldValue(issue, 'text')).toBe('問い');
  });
  it('starts from the item', () => {
    expect(draftOf(issue)).toEqual({ text: '問い', detail: '補足', status: 'tentative', optionMode: 'xor', axis: '速さ vs 質', chosen: 'o1,o2', rationale: '理由' });
    expect(draftOf(makeItem({ id: 'l1', kind: 'link' }))).toEqual({});
  });
  it('reports nothing when nothing changed, ignoring surrounding whitespace', () => {
    expect(changedFields(issue, draftOf(issue))).toEqual({});
    expect(changedFields(issue, { ...draftOf(issue), text: '  問い \n' })).toEqual({});
    expect(changedFields(issue, {})).toEqual({});
  });
  it('reports only the changed fields, trimmed', () => {
    expect(changedFields(issue, { ...draftOf(issue), text: ' 新しい問い ', chosen: 'o1', rationale: '' })).toEqual({ text: '新しい問い', chosen: 'o1', rationale: '' });
  });
  it('ignores draft fields the kind does not offer', () => {
    const fact = makeItem({ id: 'f1', kind: 'fact' });
    expect(changedFields(fact, { ...draftOf(fact), owner: '田中', detail: 'd' })).toEqual({ detail: 'd' });
  });
});

describe('toggleId', () => {
  const all = ['o1', 'o2', 'o3'];
  it('adds and removes ids, keeping board order', () => {
    expect(toggleId('', 'o2', true, all)).toBe('o2');
    expect(toggleId('o3', 'o1', true, all)).toBe('o1,o3');
    expect(toggleId('o1,o3', 'o1', false, all)).toBe('o3');
    expect(toggleId('o1', 'o1', true, all)).toBe('o1');
    expect(toggleId('o1', 'o2', false, all)).toBe('o1');
  });
  it('drops ids that are no longer options', () => {
    expect(toggleId('gone,o1', 'o2', true, all)).toBe('o1,o2');
  });
});
