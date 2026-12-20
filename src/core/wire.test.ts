import { describe, expect, it } from 'vitest';
import { card, meeting } from './fixture.test.helper.js';
import { toEvent, toPatch, toSnapshot } from './wire.js';

const view = {
  id: 'm1',
  title: '週次定例',
  status: 'ended',
  summary: 'まとめ',
  summaryLocked: true,
  nextUp: '次は価格',
  aiPaused: '',
  stopCause: '',
  usageWarning: '',
  revision: 12,
  createdAt: '2026-12-15T00:00:00.000Z',
  endedAt: '2026-12-15T01:00:00.000Z',
  historyTruncated: false,
  historyClearedAt: '',
};

describe('toSnapshot', () => {
  it('exposes only client-safe meeting fields, and items in board order', () => {
    const items = [card({ id: 'i10' }), card({ id: 'i2', deleted: true }), card({ id: 'i3' })];
    expect(toSnapshot(meeting, items)).toStrictEqual({ meeting: view, items: [items[1], items[2], items[0]] });
    expect(toSnapshot(meeting, [])).toStrictEqual({ meeting: view, items: [] });
  });

  it('says which limit stopped the AI and what the account is warned of, as the meeting holds them', () => {
    expect(toSnapshot({ ...meeting, usageStop: 'system', usageWarning: 'last_one' }, [], { aiPaused: 'plan' }).meeting).toStrictEqual({ ...view, aiPaused: 'plan', stopCause: 'system', usageWarning: 'last_one' });
    expect(toPatch({ ...meeting, usageStop: 'meeting_time', usageWarning: 'hours' }, [], true).meeting).toStrictEqual({ ...view, stopCause: 'meeting_time', usageWarning: 'hours' });
  });

  it('reports a paused AI when told so', () => {
    expect(toSnapshot(meeting, [], { aiPaused: 'budget' }).meeting).toStrictEqual({ ...view, aiPaused: 'budget' });
  });

  it('does not reorder the caller’s array', () => {
    const items = [card({ id: 'i2' }), card({ id: 'i1' })];
    toSnapshot(meeting, items);
    expect(items.map((i) => i.order)).toEqual([2, 1]);
  });
});

describe('toPatch', () => {
  it('carries the changed items and revision without meeting fields when the meeting did not change', () => {
    const items = [card({ id: 'i2' }), card({ id: 'i1', deleted: true })];
    expect(toPatch(meeting, items, false, { aiPaused: 'budget' })).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items });
  });

  it('attaches the client-visible meeting view when the meeting changed', () => {
    expect(toPatch(meeting, [], true)).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items: [], meeting: view });
    expect(toPatch(meeting, [], true, { aiPaused: 'budget' }).meeting).toStrictEqual({ ...view, aiPaused: 'budget' });
  });
});

describe('toEvent', () => {
  it('records who changed what and when, at the revision of the patch', () => {
    const items = [card({ id: 'i2' })];
    expect(toEvent(toPatch(meeting, items, false), 'Aki', 'T')).toStrictEqual({ revision: 12, at: 'T', by: 'Aki', items });
  });

  it('keeps the meeting fields of the patch', () => {
    expect(toEvent(toPatch(meeting, [], true), 'AI', 'T')).toStrictEqual({ revision: 12, at: 'T', by: 'AI', items: [], meeting: view });
  });
});

describe('second audit: history flags and purged items', () => {
  it('reports a truncated and a cleared history in the meeting view', () => {
    const cleared = { ...meeting, historyClearedAt: '2026-12-15T00:40:00.000Z' };
    expect(toSnapshot(cleared, [], { historyTruncated: true }).meeting).toStrictEqual({ ...view, historyTruncated: true, historyClearedAt: '2026-12-15T00:40:00.000Z' });
    expect(toPatch(cleared, [], true, { historyTruncated: true, aiPaused: 'budget' }).meeting).toStrictEqual({
      ...view,
      aiPaused: 'budget',
      historyTruncated: true,
      historyClearedAt: '2026-12-15T00:40:00.000Z',
    });
  });

  it('carries the ids of purged items in the patch and its event, and only when there are any', () => {
    const items = [card({ id: 'i2' })];
    const patch = toPatch(meeting, items, false, {}, ['i7', 'i8']);
    expect(patch).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items, removed: ['i7', 'i8'] });
    expect(toEvent(patch, 'Aki', 'T')).toStrictEqual({ revision: 12, at: 'T', by: 'Aki', items, removed: ['i7', 'i8'] });
    expect(toPatch(meeting, items, true, {}, ['i7'])).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items, meeting: view, removed: ['i7'] });
    expect(toEvent(toPatch(meeting, items, true, {}, ['i7']), 'AI', 'T')).toStrictEqual({ revision: 12, at: 'T', by: 'AI', items, meeting: view, removed: ['i7'] });
    expect('removed' in toPatch(meeting, items, false, {}, [])).toBe(false);
    expect('removed' in toEvent(toPatch(meeting, items, false), 'AI', 'T')).toBe(false);
  });
});
