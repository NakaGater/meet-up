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
  revision: 12,
  createdAt: '2026-12-15T00:00:00.000Z',
  endedAt: '2026-12-15T01:00:00.000Z',
};

describe('toSnapshot', () => {
  it('exposes only client-safe meeting fields, the access level and items in board order', () => {
    const items = [card({ id: 'i10' }), card({ id: 'i2', deleted: true }), card({ id: 'i3' })];
    expect(toSnapshot(meeting, items, 'view')).toStrictEqual({ meeting: view, items: [items[1], items[2], items[0]], access: 'view' });
    expect(toSnapshot(meeting, [], 'edit')).toStrictEqual({ meeting: view, items: [], access: 'edit' });
  });

  it('reports a paused AI when told so', () => {
    expect(toSnapshot(meeting, [], 'edit', 'budget').meeting).toStrictEqual({ ...view, aiPaused: 'budget' });
  });

  it('does not reorder the caller’s array', () => {
    const items = [card({ id: 'i2' }), card({ id: 'i1' })];
    toSnapshot(meeting, items, 'edit');
    expect(items.map((i) => i.order)).toEqual([2, 1]);
  });
});

describe('toPatch', () => {
  it('carries the changed items and revision without meeting fields when the meeting did not change', () => {
    const items = [card({ id: 'i2' }), card({ id: 'i1', deleted: true })];
    expect(toPatch(meeting, items, false, 'budget')).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items });
  });

  it('attaches the client-visible meeting view when the meeting changed', () => {
    expect(toPatch(meeting, [], true)).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items: [], meeting: view });
    expect(toPatch(meeting, [], true, 'budget').meeting).toStrictEqual({ ...view, aiPaused: 'budget' });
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
