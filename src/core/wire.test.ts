import { describe, expect, it } from 'vitest';
import type { BoardItem, Meeting } from './types.js';
import { toPatch, toSnapshot } from './wire.js';

const meeting: Meeting = {
  id: 'm1',
  title: '週次定例',
  status: 'ended',
  source: { type: 'notion', pageId: 'p', blockId: 'b' },
  editKeyHash: 'edit-hash',
  viewKeyHash: 'view-hash',
  summary: 'まとめ',
  summaryLocked: true,
  revision: 12,
  writeCount: 30,
  summarizedSeq: 4,
  lastSeq: 5,
  itemCounter: 3,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:30:00.000Z',
  lastTranscriptAt: '2026-12-15T00:20:00.000Z',
  lastSummarizedAt: '2026-12-15T00:25:00.000Z',
  endedAt: '2026-12-15T01:00:00.000Z',
  tickSeq: 0,
  tickClaimedAt: '',
  endRequested: false,
  summarizeFailures: 0,
  lastSummarizeAttemptAt: '',
  sourceEndedAt: '',
};

const view = {
  id: 'm1',
  title: '週次定例',
  status: 'ended',
  summary: 'まとめ',
  summaryLocked: true,
  revision: 12,
  createdAt: '2026-12-15T00:00:00.000Z',
  endedAt: '2026-12-15T01:00:00.000Z',
};

const item = (order: number, deleted = false): BoardItem => ({
  id: `i${order}`,
  kind: 'decision',
  text: `d${order}`,
  detail: '',
  status: 'decided',
  owner: '',
  due: '',
  topicId: '',
  origin: 'ai',
  lockedFields: [],
  deleted,
  version: 1,
  updatedAt: meeting.createdAt,
  updatedBy: 'AI',
  order,
});

describe('toSnapshot', () => {
  it('exposes only client-safe meeting fields, the access level and items in board order', () => {
    const items = [item(10), item(2, true), item(3)];
    expect(toSnapshot(meeting, items, 'view')).toStrictEqual({ meeting: view, items: [item(2, true), item(3), item(10)], access: 'view' });
    expect(toSnapshot(meeting, [], 'edit')).toStrictEqual({ meeting: view, items: [], access: 'edit' });
  });

  it('does not reorder the caller’s array', () => {
    const items = [item(2), item(1)];
    toSnapshot(meeting, items, 'edit');
    expect(items.map((i) => i.order)).toEqual([2, 1]);
  });
});

describe('toPatch', () => {
  it('carries the changed items and revision without meeting fields when the meeting did not change', () => {
    const items = [item(2), item(1, true)];
    expect(toPatch(meeting, items, false)).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items });
  });

  it('attaches the client-visible meeting view when the meeting changed', () => {
    expect(toPatch(meeting, [], true)).toStrictEqual({ type: 'patch', meetingId: 'm1', revision: 12, items: [], meeting: view });
  });
});
