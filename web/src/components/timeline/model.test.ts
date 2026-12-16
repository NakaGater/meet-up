import { describe, expect, it } from 'vitest';
import type { BoardEvent } from '../../../../src/core/types.js';
import { makeEvent, makeItem, T0, T0_MS } from '../../fakeBackend.kit.js';
import { buildTimeline, cursorAtIndex, historyNotes, indexAtTime, indexOfCursor, momentAt, percent } from './model.js';

const MIN = 60000;
const iso = (minute: number): string => new Date(T0_MS + minute * MIN).toISOString();
const topic = (id: string, status: 'active' | 'done' | 'pending', text = id) => makeItem({ id, kind: 'topic', status, text });
const issue = (status: 'diverging' | 'tentative' | 'decided' | 'converging') => makeItem({ id: 'i9', kind: 'issue', status, text: '論点' });
/** makeEvent(n) happens at minute n. */
const events: BoardEvent[] = [
  makeEvent(1, [topic('t1', 'active', '予算')]),
  makeEvent(2, [issue('diverging')]),
  makeEvent(4, [issue('tentative')]),
  makeEvent(5, [topic('t1', 'done', '予算'), topic('t2', 'active', '体制')]),
  makeEvent(7, [issue('decided')]),
  makeEvent(8, [issue('converging')]),
];

describe('buildTimeline', () => {
  it('spans from the start of the meeting to "now"', () => {
    const axis = buildTimeline(events, T0, iso(10));
    expect(axis.start).toBe(T0_MS);
    expect(axis.end).toBe(T0_MS + 10 * MIN);
  });
  it('never ends before the last event (clock skew, ended meetings)', () => {
    expect(buildTimeline(events, T0, iso(3)).end).toBe(T0_MS + 8 * MIN);
    expect(buildTimeline([], T0, iso(3)).end).toBe(T0_MS + 3 * MIN);
  });
  it('turns topic changes into segments that last until the next topic, the last one until the end', () => {
    expect(buildTimeline(events, T0, iso(10)).segments).toEqual([
      { topicId: 't1', title: '予算', from: T0_MS + MIN, to: T0_MS + 5 * MIN },
      { topicId: 't2', title: '体制', from: T0_MS + 5 * MIN, to: T0_MS + 10 * MIN },
    ]);
  });
  it('marks tentative decisions, decisions and reversals — not topic changes', () => {
    expect(buildTimeline(events, T0, iso(10)).marks.map((mark) => [mark.revision, mark.kind])).toEqual([
      [4, 'tentative'],
      [7, 'decided'],
      [8, 'reverted'],
    ]);
  });
});

describe('percent', () => {
  it('places a moment on the axis, clamped to its ends', () => {
    expect(percent(150, 100, 200)).toBe(50);
    expect(percent(125, 100, 200)).toBe(25);
    expect(percent(50, 100, 200)).toBe(0);
    expect(percent(900, 100, 200)).toBe(100);
    expect(percent(100, 100, 100)).toBe(0);
  });
});

describe('cursor arithmetic', () => {
  it('maps the replay cursor to a slider position (live = last)', () => {
    expect(indexOfCursor(events, null)).toBe(5);
    expect(indexOfCursor(events, 4)).toBe(2);
    expect(indexOfCursor(events, 6)).toBe(3);
    expect(indexOfCursor(events, 0)).toBe(0);
    expect(indexOfCursor([], null)).toBe(0);
  });
  it('maps a slider position to the cursor: a revision, or live at (or past) the end', () => {
    expect(cursorAtIndex(events, 0)).toBe(1);
    expect(cursorAtIndex(events, 3)).toBe(5);
    expect(cursorAtIndex(events, 2.6)).toBe(5);
    expect(cursorAtIndex(events, 5)).toBeNull();
    expect(cursorAtIndex(events, 99)).toBeNull();
    expect(cursorAtIndex(events, Infinity)).toBeNull();
    expect(cursorAtIndex(events, -3)).toBe(1);
    expect(cursorAtIndex(events, -Infinity)).toBe(1);
    expect(cursorAtIndex([], 0)).toBeNull();
  });
  it('finds the last event at or before a moment', () => {
    expect(indexAtTime(events, T0_MS + 4 * MIN)).toBe(2);
    expect(indexAtTime(events, T0_MS + 4.5 * MIN)).toBe(2);
    expect(indexAtTime(events, T0_MS + 99 * MIN)).toBe(5);
    expect(indexAtTime(events, T0_MS)).toBe(0);
  });
  it('converts a pointer position over the track into a moment', () => {
    expect(momentAt(150, 100, 200, 1000, 2000)).toBe(1250);
    expect(momentAt(100, 100, 200, 1000, 2000)).toBe(1000);
    expect(momentAt(300, 100, 200, 1000, 2000)).toBe(2000);
  });
});

describe('revisions with gaps (moves and stamps store no event)', () => {
  it('places a cursor between two events on the earlier one', () => {
    expect(indexOfCursor(events, 3)).toBe(1);
    expect(indexOfCursor(events, 6)).toBe(3);
    expect(indexOfCursor(events, 0)).toBe(0);
  });
  it('turns a slider position into the revision of the event there, not into a position-based revision', () => {
    expect(cursorAtIndex(events, 2)).toBe(4);
    expect(cursorAtIndex(events, 4)).toBe(7);
  });
});

describe('historyNotes', () => {
  it('has nothing to say about a complete history', () => {
    expect(historyNotes({})).toEqual([]);
    expect(historyNotes({ historyTruncated: false, historyClearedAt: '' })).toEqual([]);
  });
  it('says recording stopped at the cap', () => {
    expect(historyNotes({ historyTruncated: true })).toEqual(['履歴は上限に達したため以降は記録されていません']);
  });
  it('says when the history was cleared', () => {
    const at = new Date(2026, 10, 5, 9, 5).toISOString();
    expect(historyNotes({ historyClearedAt: at })).toEqual(['履歴は 11月5日（木） 9:05 に消去されました']);
  });
  it('says what it can when the time is unreadable, and both when both apply (cleared first)', () => {
    expect(historyNotes({ historyClearedAt: 'garbage' })).toEqual(['履歴は消去されました']);
    expect(historyNotes({ historyClearedAt: 'garbage', historyTruncated: true })).toEqual(['履歴は消去されました', '履歴は上限に達したため以降は記録されていません']);
  });
});
