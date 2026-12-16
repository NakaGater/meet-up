import { describe, expect, it } from 'vitest';
import { card } from './fixture.test.helper.js';
import { LOOPING_REVISITS, deriveNudges } from './nudges.js';
import type { BoardItem } from './types.js';

const CREATED = '2026-12-15T00:00:00.000Z';
const UPDATED = '2026-12-15T00:02:00.000Z';
/** 5 min 1 s after CREATED: just past the default grace. */
const NOW = '2026-12-15T00:05:01.000Z';
const at = (seconds: number): string => new Date(Date.parse(CREATED) + seconds * 1000).toISOString();

const make = (id: string, over: Partial<BoardItem>) => card({ id, createdAt: CREATED, updatedAt: UPDATED, ...over });
const issue = (id: string, over: Partial<BoardItem> = {}) => make(id, { kind: 'issue', status: 'diverging', ...over });
const option = (id: string, parentId: string, over: Partial<BoardItem> = {}) => make(id, { kind: 'option', status: 'open', parentId, ...over });
const kinds = (items: BoardItem[], now = NOW, opts?: { graceSeconds?: number }) => deriveNudges(items, now, opts).map((n) => n.id);

describe('deriveNudges', () => {
  it('finds nothing on an empty or settled board', () => {
    expect(deriveNudges([], NOW)).toEqual([]);
    expect(
      kinds([
        make('i1', { kind: 'topic', status: 'done', plannedMinutes: 1, activeSeconds: 999 }),
        issue('i2', { status: 'decided', revisits: 9 }),
        make('i3', { kind: 'action_item', status: 'done' }),
        make('i4', { kind: 'open_question', status: 'resolved' }),
        make('i5', { kind: 'fact' }),
      ]),
    ).toEqual([]);
  });

  it('asks to confirm tentative decisions', () => {
    expect(deriveNudges([issue('i1', { status: 'tentative', confidence: 'low' }), issue('i2', { status: 'converging' })], NOW)).toEqual([
      { id: 'confirm_decision:i1', kind: 'confirm_decision', targetId: 'i1', since: UPDATED },
    ]);
  });

  it('flags low-confidence AI items other than issues, unless they hang under a dropped option', () => {
    const items = [
      issue('i1', { confidence: 'low' }),
      option('i2', 'i1', { confidence: 'low' }),
      option('i3', 'i1', { status: 'rejected', confidence: 'low' }),
      make('i4', { kind: 'pro', parentId: 'i3', confidence: 'low' }),
      option('i5', 'i1', { status: 'withdrawn' }),
      make('i6', { kind: 'con', parentId: 'i5', confidence: 'low' }),
      make('i7', { kind: 'fact', confidence: 'low', origin: 'human' }),
      make('i8', { kind: 'fact' }),
      make('i9', { kind: 'fact', confidence: 'low', parentId: 'i1' }),
      make('i10', { kind: 'link', from: 'i8', to: 'i9', linkType: 'supports', confidence: 'low' }),
    ];
    expect(deriveNudges(items, NOW)).toEqual([
      { id: 'low_confidence:i2', kind: 'low_confidence', targetId: 'i2', since: UPDATED },
      { id: 'low_confidence:i9', kind: 'low_confidence', targetId: 'i9', since: UPDATED },
      { id: 'low_confidence:i10', kind: 'low_confidence', targetId: 'i10', since: UPDATED },
    ]);
  });

  it('flags an active time-boxed topic once its active time exceeds the plan', () => {
    const topic = (id: string, over: Partial<BoardItem>) => make(id, { kind: 'topic', status: 'active', activeSince: at(60), plannedMinutes: 2, ...over });
    const items = [
      topic('i1', {}),
      topic('i2', { activeSeconds: 100 }),
      topic('i3', { plannedMinutes: 0, activeSeconds: 9999 }),
      topic('i4', { status: 'done', activeSince: '', activeSeconds: 9999 }),
      topic('i5', { status: 'pending', activeSince: '', activeSeconds: 9999 }),
    ];
    // 120 s after activeSince: exactly the plan for i1 (not over), 100 s over for i2.
    expect(deriveNudges(items, at(180))).toEqual([{ id: 'over_time:i2', kind: 'over_time', targetId: 'i2', since: at(60) }]);
    expect(kinds(items, at(181))).toEqual(['over_time:i1', 'over_time:i2']);
    expect(kinds([topic('i6', { plannedMinutes: 1, activeSeconds: 61, activeSince: 'garbage' })], at(0))).toEqual(['over_time:i6']);
    expect(kinds([topic('i6', { plannedMinutes: 1, activeSeconds: 60, activeSince: 'garbage' })], at(999))).toEqual([]);
  });

  it('flags undecided issues the discussion keeps returning to', () => {
    expect(LOOPING_REVISITS).toBe(3);
    const items = [
      issue('i1', { revisits: 3 }),
      issue('i2', { revisits: 2 }),
      issue('i3', { status: 'converging', revisits: 4 }),
      issue('i4', { status: 'tentative', revisits: 5 }),
      issue('i5', { status: 'decided', revisits: 5 }),
      issue('i6', { status: 'deferred', revisits: 5 }),
    ];
    expect(deriveNudges(items, NOW).filter((n) => n.kind === 'looping')).toEqual([
      { id: 'looping:i1', kind: 'looping', targetId: 'i1', since: UPDATED },
      { id: 'looping:i3', kind: 'looping', targetId: 'i3', since: UPDATED },
    ]);
  });

  it('flags concerns under an undecided issue that nobody answered within the grace period', () => {
    const con = (id: string, parentId: string, over: Partial<BoardItem> = {}) => make(id, { kind: 'con', parentId, ...over });
    const items = [
      issue('i1'),
      option('i2', 'i1'),
      con('i3', 'i1'),
      con('i4', 'i2'),
      con('i5', 'i1', { createdAt: at(1) }),
      con('i6', 'i1'),
      make('i7', { kind: 'fact' }),
      make('i8', { kind: 'link', from: 'i7', to: 'i6', linkType: 'answers' }),
      con('i9', 'i1'),
      make('i10', { kind: 'link', from: 'i7', to: 'i9', linkType: 'supports' }),
      con('i11', 'i1'),
      make('i12', { kind: 'link', from: 'i7', to: 'i11', linkType: 'answers', deleted: true }),
      con('i13', 'i1'),
      make('i14', { kind: 'link', from: 'i13', to: 'i7', linkType: 'answers' }),
      issue('i20', { status: 'decided' }),
      con('i21', 'i20'),
      issue('i22', { status: 'deferred' }),
      con('i23', 'i22'),
      issue('i24', { status: 'tentative' }),
      option('i25', 'i24'),
      con('i26', 'i25'),
      option('i27', 'i1', { status: 'rejected' }),
      con('i28', 'i27'),
      make('i29', { kind: 'pro', parentId: 'i1' }),
      con('i30', 'nope'),
      issue('i31', { status: 'converging' }),
      con('i32', 'i31'),
    ];
    const found = deriveNudges(items, NOW).filter((n) => n.kind === 'unanswered_concern');
    expect(found.map((n) => n.targetId)).toEqual(['i3', 'i4', 'i9', 'i11', 'i13', 'i32']);
    expect(found[0]).toEqual({ id: 'unanswered_concern:i3', kind: 'unanswered_concern', targetId: 'i3', since: CREATED });
    expect(kinds(items, at(300))).not.toContain('unanswered_concern:i3');
    expect(kinds(items, NOW, { graceSeconds: 301 })).not.toContain('unanswered_concern:i3');
    expect(kinds(items, at(10), { graceSeconds: 9 })).toContain('unanswered_concern:i3');
    expect(kinds(items, at(10), { graceSeconds: 0 })).toContain('unanswered_concern:i5');
  });

  it('flags open actions without an owner or a due date, and old open questions without an owner', () => {
    const items = [
      make('i1', { kind: 'action_item', status: 'todo', createdAt: NOW }),
      make('i2', { kind: 'action_item', status: 'todo', owner: '田中' }),
      make('i3', { kind: 'action_item', status: 'todo', due: '金曜' }),
      make('i4', { kind: 'action_item', status: 'done' }),
      make('i5', { kind: 'open_question', status: 'open' }),
      make('i6', { kind: 'open_question', status: 'open', createdAt: at(1) }),
      make('i7', { kind: 'open_question', status: 'open', owner: '佐藤' }),
      make('i8', { kind: 'open_question', status: 'resolved' }),
      make('i9', { kind: 'option', status: 'open' }),
    ];
    expect(deriveNudges(items, NOW)).toEqual([
      { id: 'missing_owner:i1', kind: 'missing_owner', targetId: 'i1', since: NOW },
      { id: 'missing_owner:i3', kind: 'missing_owner', targetId: 'i3', since: CREATED },
      { id: 'missing_owner:i5', kind: 'missing_owner', targetId: 'i5', since: CREATED },
      { id: 'missing_due:i1', kind: 'missing_due', targetId: 'i1', since: UPDATED },
      { id: 'missing_due:i2', kind: 'missing_due', targetId: 'i2', since: UPDATED },
    ]);
  });

  it('surfaces reconsider suggestions', () => {
    expect(deriveNudges([issue('i1', { status: 'decided', reconsider: '前提が変わった' })], NOW)).toEqual([
      { id: 'reconsider:i1', kind: 'reconsider', targetId: 'i1', since: UPDATED },
    ]);
  });

  it('ignores hidden items', () => {
    const items = [
      make('i1', { kind: 'topic', status: 'active', deleted: true, plannedMinutes: 1, activeSeconds: 999 }),
      issue('i2', { parentId: 'i1', status: 'tentative', revisits: 9, reconsider: 'x' }),
      make('i3', { kind: 'action_item', status: 'todo', parentId: 'i2' }),
      make('i4', { kind: 'fact', confidence: 'low', deleted: true }),
      make('i5', { kind: 'con', parentId: 'i2' }),
    ];
    expect(deriveNudges(items, NOW)).toEqual([]);
  });

  it('orders nudges by kind, then by board order, whatever the input order', () => {
    const items = [
      make('i9', { kind: 'action_item', status: 'todo' }),
      issue('i8', { status: 'decided', reconsider: 'x' }),
      issue('i7', { revisits: 3 }),
      make('i6', { kind: 'topic', status: 'active', plannedMinutes: 1, activeSeconds: 61 }),
      make('i5', { kind: 'fact', confidence: 'low' }),
      issue('i4', { status: 'tentative' }),
      make('i3', { kind: 'con', parentId: 'i7' }),
      issue('i2', { status: 'tentative' }),
      make('i1', { kind: 'action_item', status: 'todo' }),
    ];
    expect(kinds(items)).toEqual([
      'confirm_decision:i2',
      'confirm_decision:i4',
      'low_confidence:i5',
      'over_time:i6',
      'looping:i7',
      'unanswered_concern:i3',
      'missing_owner:i1',
      'missing_owner:i9',
      'missing_due:i1',
      'missing_due:i9',
      'reconsider:i8',
    ]);
    expect(kinds([...items, issue('i10', { status: 'decided', reconsider: 'y' })]).slice(-2)).toEqual(['reconsider:i8', 'reconsider:i10']);
  });
});
