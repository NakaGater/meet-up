import { describe, expect, it } from 'vitest';
import type { Api, Meeting } from './api.js';
import type { Observation, Segment } from './extract.js';
import { createSession, MAX_BATCH, type Status } from './session.js';

const seg = (sourceId: string, text: string, speaker = ''): Segment => ({ sourceId, speaker, text });
const recording = (segments: Segment[], title = 'Weekly'): Observation => ({ recording: true, title, segments });
const stopped: Observation = { recording: false, title: '', segments: [] };

type Call = { create: string } | { push: Segment[]; meetingId: string } | { end: string };

function setup(endGraceMs = 1000) {
  const calls: Call[] = [];
  const statuses: Status[] = [];
  const state = {
    page: stopped as Observation | Error,
    now: 10_000,
    fail: undefined as undefined | 'create' | 'push' | 'end',
    /** Number of push requests the fake backend still accepts. */
    pushBudget: Infinity,
    created: 0,
  };
  const attempt = (kind: 'create' | 'push' | 'end') => {
    if (state.fail === kind) throw new Error(`${kind} down`);
  };
  const api: Api = {
    async createMeeting(title) {
      attempt('create');
      const n = ++state.created;
      calls.push({ create: title });
      return { meetingId: `m${n}`, editUrl: `edit-${n}`, viewUrl: `view-${n}`, editKey: `k${n}` };
    },
    async pushSegments(meeting: Meeting, segments) {
      attempt('push');
      if (state.pushBudget-- <= 0) throw new Error('push budget exhausted');
      calls.push({ push: segments, meetingId: meeting.meetingId });
    },
    async endMeeting(meeting) {
      attempt('end');
      calls.push({ end: meeting.meetingId });
    },
  };
  const session = createSession({
    read: () => {
      if (state.page instanceof Error) throw state.page;
      return state.page;
    },
    api,
    now: () => state.now,
    onStatus: (status) => statuses.push(status),
    endGraceMs,
  });
  const observe = async (page: Observation | Error, advanceMs = 0) => {
    state.page = page;
    state.now += advanceMs;
    await session.tick();
  };
  const last = () => statuses.at(-1);
  return { calls, statuses, state, session, observe, last };
}

describe('push session', () => {
  it('does nothing while no recording is in progress', async () => {
    const s = setup();
    await s.observe(stopped);
    await s.observe({ recording: false, title: 'x', segments: [seg('a', 'ignored')] }, 5000);
    expect(s.calls).toEqual([]);
    expect(s.statuses).toEqual([]);
  });

  it('creates the meeting once when recording starts and pushes the transcript so far', async () => {
    const s = setup();
    const lines = [seg('a', 'hello', 'Alice'), seg('b', 'world')];
    await s.observe(recording(lines));
    expect(s.calls).toEqual([{ create: 'Weekly' }, { push: lines, meetingId: 'm1' }]);
    expect(s.statuses).toEqual([
      { phase: 'live', editUrl: 'edit-1', viewUrl: 'view-1', sent: 0, error: '' },
      { phase: 'live', editUrl: 'edit-1', viewUrl: 'view-1', sent: 2, error: '' },
    ]);
  });

  it('creates the meeting even before any line exists, without an empty push', async () => {
    const s = setup();
    await s.observe(recording([]));
    expect(s.calls).toEqual([{ create: 'Weekly' }]);
    expect(s.last()).toMatchObject({ phase: 'live', sent: 0 });
  });

  it('pushes only new or changed lines on later observations, and nothing for duplicates', async () => {
    const s = setup();
    await s.observe(recording([seg('a', 'hello', 'Alice'), seg('b', 'wor')]));
    s.calls.length = 0;

    await s.observe(recording([seg('a', 'hello', 'Alice'), seg('b', 'wor')]));
    expect(s.calls).toEqual([]);

    await s.observe(recording([seg('a', 'hello', 'Alice'), seg('b', 'world'), seg('c', 'new')]));
    expect(s.calls).toEqual([{ push: [seg('b', 'world'), seg('c', 'new')], meetingId: 'm1' }]);
    expect(s.last()).toMatchObject({ phase: 'live', sent: 3, error: '' });
  });

  it('treats a speaker change as a revision, and tells speaker/text boundaries apart', async () => {
    const s = setup();
    await s.observe(recording([seg('a', 'bc', 'a')]));
    s.calls.length = 0;
    await s.observe(recording([seg('a', 'c', 'ab')]));
    await s.observe(recording([seg('a', 'c', 'Bob')]));
    expect(s.calls).toEqual([
      { push: [seg('a', 'c', 'ab')], meetingId: 'm1' },
      { push: [seg('a', 'c', 'Bob')], meetingId: 'm1' },
    ]);
  });

  it('splits large backlogs into requests of at most 200 segments, preserving order', async () => {
    const s = setup();
    const lines = Array.from({ length: 2 * MAX_BATCH + 1 }, (_, i) => seg(`s${i}`, `text ${i}`));
    await s.observe(recording(lines));
    expect(MAX_BATCH).toBe(200);
    expect(s.calls).toEqual([
      { create: 'Weekly' },
      { push: lines.slice(0, 200), meetingId: 'm1' },
      { push: lines.slice(200, 400), meetingId: 'm1' },
      { push: lines.slice(400), meetingId: 'm1' },
    ]);
    expect(s.last()).toMatchObject({ sent: 401 });
  });

  it('sends exactly one request for exactly 200 segments', async () => {
    const s = setup();
    const lines = Array.from({ length: MAX_BATCH }, (_, i) => seg(`s${i}`, `text ${i}`));
    await s.observe(recording(lines));
    expect(s.calls).toEqual([{ create: 'Weekly' }, { push: lines, meetingId: 'm1' }]);
  });

  it('retries meeting creation on the next observation after a failure', async () => {
    const s = setup();
    s.state.fail = 'create';
    await s.observe(recording([seg('a', 'hello')]));
    expect(s.calls).toEqual([]);
    expect(s.statuses).toEqual([{ phase: 'idle', editUrl: '', viewUrl: '', sent: 0, error: 'Error: create down' }]);

    s.state.fail = undefined;
    await s.observe(recording([seg('a', 'hello')]));
    expect(s.calls).toEqual([{ create: 'Weekly' }, { push: [seg('a', 'hello')], meetingId: 'm1' }]);
    expect(s.last()).toEqual({ phase: 'live', editUrl: 'edit-1', viewUrl: 'view-1', sent: 1, error: '' });
  });

  it('keeps unsent segments after a failed push and resends them without recreating the meeting', async () => {
    const s = setup();
    await s.observe(recording([seg('a', 'one')]));
    s.calls.length = 0;

    s.state.fail = 'push';
    await s.observe(recording([seg('a', 'one'), seg('b', 'two')]));
    expect(s.calls).toEqual([]);
    expect(s.last()).toEqual({ phase: 'live', editUrl: 'edit-1', viewUrl: 'view-1', sent: 1, error: 'Error: push down' });

    s.state.fail = undefined;
    await s.observe(recording([seg('a', 'one'), seg('b', 'two'), seg('c', 'three')]));
    expect(s.calls).toEqual([{ push: [seg('b', 'two'), seg('c', 'three')], meetingId: 'm1' }]);
    expect(s.last()).toEqual({ phase: 'live', editUrl: 'edit-1', viewUrl: 'view-1', sent: 3, error: '' });
  });

  it('does not resend batches that were confirmed before a later batch failed', async () => {
    const s = setup();
    const lines = Array.from({ length: MAX_BATCH + 1 }, (_, i) => seg(`s${i}`, `text ${i}`));
    await s.observe(recording([]));
    s.calls.length = 0;
    s.state.pushBudget = 1;
    await s.observe(recording(lines));
    expect(s.calls).toEqual([{ push: lines.slice(0, 200), meetingId: 'm1' }]);
    expect(s.last()).toMatchObject({ error: 'Error: push budget exhausted' });

    s.state.pushBudget = Infinity;
    await s.observe(recording(lines));
    expect(s.calls).toEqual([
      { push: lines.slice(0, 200), meetingId: 'm1' },
      { push: lines.slice(200), meetingId: 'm1' },
    ]);
  });

  it('reports a page-reading failure (e.g. invalid selector) and recovers', async () => {
    const s = setup();
    await s.observe(new SyntaxError('bad selector'));
    expect(s.calls).toEqual([]);
    expect(s.last()).toEqual({ phase: 'idle', editUrl: '', viewUrl: '', sent: 0, error: 'SyntaxError: bad selector' });
    await s.observe(recording([]));
    expect(s.last()).toMatchObject({ phase: 'live', error: '' });
  });

  it('ends the meeting once, only after recording has been gone for the grace period', async () => {
    const s = setup(1000);
    await s.observe(recording([seg('a', 'one')]));
    await s.observe(recording([seg('a', 'one')]), 5000);
    s.calls.length = 0;

    await s.observe(stopped, 1);
    await s.observe(stopped, 998);
    expect(s.calls).toEqual([]);
    expect(s.last()).toMatchObject({ phase: 'live', sent: 1 });

    await s.observe(stopped, 1);
    expect(s.calls).toEqual([{ end: 'm1' }]);
    expect(s.last()).toEqual({ phase: 'ended', editUrl: 'edit-1', viewUrl: 'view-1', sent: 1, error: '' });

    const reported = s.statuses.length;
    await s.observe(stopped, 5000);
    await s.observe(stopped, 5000);
    expect(s.calls).toEqual([{ end: 'm1' }]);
    expect(s.statuses).toHaveLength(reported);
  });

  it('does not end when recording reappears within the grace period (pause / re-render)', async () => {
    const s = setup(1000);
    await s.observe(recording([seg('a', 'one')]));
    await s.observe(stopped, 900);
    await s.observe(recording([seg('a', 'one'), seg('b', 'two')]), 900);
    await s.observe(stopped, 900);
    expect(s.calls).toEqual([
      { create: 'Weekly' },
      { push: [seg('a', 'one')], meetingId: 'm1' },
      { push: [seg('b', 'two')], meetingId: 'm1' },
    ]);
    await s.observe(stopped, 100);
    expect(s.calls.at(-1)).toEqual({ end: 'm1' });
  });

  it('measures the grace period from the last time recording was seen, even if that push failed', async () => {
    const s = setup(1000);
    s.state.now = 5_000_000;
    await s.observe(recording([]));
    s.state.fail = 'push';
    await s.observe(recording([seg('a', 'one')]), 5000);
    s.state.fail = undefined;
    await s.observe(stopped, 999);
    expect(s.calls).toEqual([{ create: 'Weekly' }]);
    await s.observe(stopped, 1);
    expect(s.calls).toEqual([{ create: 'Weekly' }, { end: 'm1' }]);
  });

  it('with no grace period ends on the first stopped observation but never while recording', async () => {
    const s = setup(0);
    await s.observe(recording([seg('a', 'one')]));
    await s.observe(recording([seg('a', 'one')]));
    expect(s.last()).toMatchObject({ phase: 'live' });
    await s.observe(stopped);
    expect(s.calls).toEqual([{ create: 'Weekly' }, { push: [seg('a', 'one')], meetingId: 'm1' }, { end: 'm1' }]);
  });

  it('retries ending after a failure and ends exactly once', async () => {
    const s = setup(0);
    await s.observe(recording([]));
    s.state.fail = 'end';
    await s.observe(stopped);
    expect(s.last()).toMatchObject({ phase: 'live', error: 'Error: end down' });
    s.state.fail = undefined;
    await s.observe(stopped);
    await s.observe(stopped);
    expect(s.calls).toEqual([{ create: 'Weekly' }, { end: 'm1' }]);
    expect(s.last()).toMatchObject({ phase: 'ended', error: '' });
  });

  it('starts a fresh meeting with the full transcript when a new recording starts after the end', async () => {
    const s = setup(0);
    await s.observe(recording([seg('a', 'one')], 'First'));
    await s.observe(stopped);
    await s.observe(recording([seg('a', 'one'), seg('b', 'two')], 'Second'));
    expect(s.calls).toEqual([
      { create: 'First' },
      { push: [seg('a', 'one')], meetingId: 'm1' },
      { end: 'm1' },
      { create: 'Second' },
      { push: [seg('a', 'one'), seg('b', 'two')], meetingId: 'm2' },
    ]);
    expect(s.statuses.slice(-2)).toEqual([
      { phase: 'live', editUrl: 'edit-2', viewUrl: 'view-2', sent: 0, error: '' },
      { phase: 'live', editUrl: 'edit-2', viewUrl: 'view-2', sent: 2, error: '' },
    ]);
  });

  it('serializes overlapping observations: one meeting, no duplicate pushes', async () => {
    const s = setup();
    s.state.page = recording([seg('a', 'one')]);
    await Promise.all([s.session.tick(), s.session.tick(), s.session.tick()]);
    expect(s.calls).toEqual([{ create: 'Weekly' }, { push: [seg('a', 'one')], meetingId: 'm1' }]);
  });
});
