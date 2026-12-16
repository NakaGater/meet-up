import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, PresenceMessage } from '../../src/core/types.js';
import { makeEvent, makeItem, makePatch, makeSnapshot } from './fakeBackend.kit.js';
import { initialState, isReplay, lastEventRevision, lastSeq, MAX_NOTICES, MAX_PEERS, mergeItem, patchEffect, reduce, replayEvent, shownBoard, type Action, type AppState } from './state.js';

const run = (actions: Action[], from: AppState = initialState('田中', [])): AppState => actions.reduce(reduce, from);
const board = (state: AppState): BoardSnapshot => state.board as BoardSnapshot;
const issue = (id: string, over = {}) => makeItem({ id, kind: 'issue', ...over });
const ready = (items = [issue('i1')], meeting = {}): AppState => run([{ type: 'snapshot', snapshot: makeSnapshot(items, meeting) }]);
const presence = (peer: string, over: Partial<PresenceMessage> = {}): PresenceMessage => ({ type: 'presence', peer, name: `name-${peer}`, cursor: null, selection: '', ...over });

describe('initial state', () => {
  it('is loading, live, with nothing selected', () => {
    expect(initialState('田中', ['n1'])).toEqual({
      phase: 'loading',
      board: undefined,
      connected: false,
      realtime: 'on',
      events: [],
      eventsStatus: 'idle',
      replayAt: null,
      transcript: [],
      transcriptStatus: 'idle',
      selection: [],
      editing: '',
      panel: '',
      focusPin: '',
      peers: [],
      dismissed: ['n1'],
      notices: [],
      canUndo: false,
      canRedo: false,
      name: '田中',
    });
  });
});

describe('snapshot', () => {
  it('makes the board ready', () => {
    const state = ready();
    expect(state.phase).toBe('ready');
    expect(board(state).items.map((item) => item.id)).toEqual(['i1']);
  });
  it('replaces the board with a newer or equal revision', () => {
    const newer = makeSnapshot([issue('i2')], { revision: 5 });
    expect(run([{ type: 'snapshot', snapshot: newer }], ready()).board).toBe(newer);
    const same = makeSnapshot([issue('i3')], { revision: 1 });
    expect(run([{ type: 'snapshot', snapshot: same }], ready()).board).toBe(same);
  });
  it('keeps the local board when the snapshot is older', () => {
    const state = ready([issue('i1')], { revision: 5 });
    const after = run([{ type: 'phase', phase: 'error' }, { type: 'snapshot', snapshot: makeSnapshot([], { revision: 4 }) }], state);
    expect(after.board).toBe(state.board);
    expect(after.phase).toBe('ready');
  });
});

describe('patchEffect', () => {
  const local = makeSnapshot([], { revision: 5 });
  it.each([
    [4, 'stale'],
    [5, 'stale'],
    [6, 'apply'],
    [7, 'gap'],
    [20, 'gap'],
  ])('revision %s on local 5 → %s', (revision, effect) => {
    expect(patchEffect(local, makePatch(revision))).toBe(effect);
  });
  it('treats a patch for another meeting as stale', () => {
    expect(patchEffect(local, { ...makePatch(6), meetingId: 'other' })).toBe('stale');
  });
});

describe('patch', () => {
  it('does nothing before the first snapshot', () => {
    const state = initialState('x', []);
    expect(reduce(state, { type: 'patch', patch: makePatch(2, [issue('i1')]) })).toBe(state);
  });
  it('merges items, meeting fields and the revision', () => {
    const state = run([{ type: 'patch', patch: makePatch(2, [issue('i1', { text: '更新', version: 2 }), issue('i2')], { title: '新しい題', nextUp: '次' }) }], ready());
    expect(board(state).items.map((item) => [item.id, item.text])).toEqual([['i1', '更新'], ['i2', 'item i2']]);
    expect(board(state).meeting).toMatchObject({ revision: 2, title: '新しい題', nextUp: '次', status: 'live' });
  });
  it('keeps meeting fields when the patch carries none', () => {
    const state = run([{ type: 'patch', patch: makePatch(2) }], ready([], { title: '題' }));
    expect(board(state).meeting).toMatchObject({ revision: 2, title: '題' });
  });
  it('ignores stale patches entirely (same state)', () => {
    const state = ready([issue('i1')], { revision: 5 });
    expect(reduce(state, { type: 'patch', patch: makePatch(5, [issue('i1', { text: '古い', version: 9 })], { title: 'x' }) })).toBe(state);
    expect(board(reduce(state, { type: 'patch', patch: makePatch(5, [issue('i9')]) })).items).toHaveLength(1);
  });
  it('ignores a patch for another meeting', () => {
    const state = ready();
    const after = reduce(state, { type: 'patch', patch: { ...makePatch(2, [issue('i9')]), meetingId: 'other' } });
    expect(board(after)).toBe(board(state));
  });
  it('applies a patch after a gap (the store re-fetches)', () => {
    const state = run([{ type: 'patch', patch: makePatch(9, [issue('i2')]) }], ready());
    expect(board(state).meeting.revision).toBe(9);
    expect(board(state).items).toHaveLength(2);
  });
  it('never lets a revision in the meeting fields override the patch revision', () => {
    const state = run([{ type: 'patch', patch: makePatch(2, [], { revision: 99 }) }], ready());
    expect(board(state).meeting.revision).toBe(2);
  });
});

describe('mergeItem', () => {
  const base = makeSnapshot([issue('i1', { version: 3, text: 'v3' }), issue('i2')]);
  it('appends an unknown item', () => {
    expect(mergeItem(base, issue('i3')).items.map((item) => item.id)).toEqual(['i1', 'i2', 'i3']);
  });
  it('replaces an item in place with the same or a newer version', () => {
    expect(mergeItem(base, issue('i1', { version: 4, text: 'v4' })).items.map((item) => item.text)).toEqual(['v4', 'item i2']);
    expect(mergeItem(base, issue('i1', { version: 3, text: 'moved' })).items[0]?.text).toBe('moved');
  });
  it('never replaces a newer version with an older one', () => {
    expect(mergeItem(base, issue('i1', { version: 2, text: 'old' }))).toBe(base);
    const state = ready([issue('i1', { version: 3 })]);
    expect(reduce(state, { type: 'item', item: issue('i1', { version: 2 }) })).toBe(state);
  });
  it('is what the "item" action does, and that needs a board', () => {
    expect(board(run([{ type: 'item', item: issue('i1', { version: 2, text: '後' }) }], ready())).items[0]?.text).toBe('後');
    const empty = initialState('x', []);
    expect(reduce(empty, { type: 'item', item: issue('i1') })).toBe(empty);
  });
});

describe('connection and phases', () => {
  it('tracks the phase', () => {
    expect(run([{ type: 'phase', phase: 'notfound' }]).phase).toBe('notfound');
  });
  it('tracks the connection and forgets the peers on every change', () => {
    const withPeer = run([{ type: 'connected', connected: true }, { type: 'presence', message: presence('p1'), at: 1 }]);
    expect(withPeer.connected).toBe(true);
    expect(withPeer.peers).toHaveLength(1);
    const dropped = run([{ type: 'connected', connected: false }], withPeer);
    expect(dropped.connected).toBe(false);
    expect(dropped.peers).toEqual([]);
  });
  it('marks realtime as full and disconnected', () => {
    const state = run([{ type: 'connected', connected: true }, { type: 'realtime_full' }]);
    expect(state.realtime).toBe('full');
    expect(state.connected).toBe(false);
  });
});

describe('events', () => {
  it('keeps events sorted and unique by revision; the newest copy wins', () => {
    const first = makeEvent(2, [issue('i1')]);
    const again = makeEvent(2, [issue('i1', { text: 'again' })]);
    const state = run([
      { type: 'events', events: [makeEvent(3, []), first] },
      { type: 'events', events: [makeEvent(1, []), again] },
    ]);
    expect(state.events.map((event) => event.revision)).toEqual([1, 2, 3]);
    expect(state.events[1]).toBe(again);
    expect(state.eventsStatus).toBe('ready');
    expect(lastEventRevision(state)).toBe(3);
  });
  it('has no last revision without events', () => {
    expect(lastEventRevision(initialState('x', []))).toBe(0);
  });
  it('tracks the loading status', () => {
    expect(run([{ type: 'events_status', status: 'loading' }]).eventsStatus).toBe('loading');
  });
});

describe('transcript', () => {
  it('stores the segments and the status', () => {
    const segments = [{ seq: 1, sourceId: 's1', speaker: '', text: 'a' }];
    expect(run([{ type: 'transcript_status', status: 'error' }]).transcriptStatus).toBe('error');
    const state = run([{ type: 'transcript', segments }]);
    expect(state.transcript).toEqual(segments);
    const more = [...segments, { seq: 99, sourceId: 's99', speaker: '', text: '続き' }];
    expect(reduce(state, { type: 'transcript', segments: more }).transcript).toEqual(more);
    expect(lastSeq(state)).toBe(segments.at(-1)?.seq);
    expect(lastSeq(run([]))).toBe(0);
    expect(state.transcriptStatus).toBe('ready');
  });
});

describe('replay', () => {
  const events = [
    makeEvent(1, [issue('i1', { text: '最初', order: 1 })], { meeting: { title: '昔の題' } }),
    makeEvent(2, [issue('i2', { order: 2 })]),
    makeEvent(4, [issue('i1', { text: '後で', order: 1, version: 2 })], { meeting: { nextUp: 'つぎ' } }),
  ];
  const loaded = (): AppState => run([{ type: 'events', events }], ready([issue('i1', { text: '今', version: 3 }), issue('i2'), issue('i3')], { revision: 6, title: '今の題', aiPaused: 'budget' }));

  it('is live by default: the shown board is the live board', () => {
    const state = loaded();
    expect(isReplay(state)).toBe(false);
    expect(shownBoard(state)).toBe(state.board);
    expect(replayEvent(state)).toBeUndefined();
  });
  it('shows the board folded up to the cursor, read-only fields from the events over the live meeting', () => {
    const state = run([{ type: 'replay', revision: 2 }], loaded());
    expect(isReplay(state)).toBe(true);
    const shown = shownBoard(state) as BoardSnapshot;
    expect(shown.items.map((item) => [item.id, item.text])).toEqual([['i1', '最初'], ['i2', 'item i2']]);
    expect(shown.meeting).toMatchObject({ id: 'm1', title: '昔の題', revision: 2, aiPaused: 'budget', nextUp: '' });
  });
  it('rests on the last event at or before the cursor', () => {
    expect(replayEvent(run([{ type: 'replay', revision: 3 }], loaded()))).toBe(events[1]);
    expect(replayEvent(run([{ type: 'replay', revision: 4 }], loaded()))).toBe(events[2]);
    expect(replayEvent(run([{ type: 'replay', revision: 0 }], loaded()))).toBeUndefined();
  });
  it('returns the same object for unchanged input and a new one when anything changes', () => {
    const state = run([{ type: 'replay', revision: 2 }], loaded());
    const shown = shownBoard(state);
    expect(shownBoard(state)).toBe(shown);
    expect(shownBoard({ ...state, selection: ['i1'] })).toBe(shown);
    const later = run([{ type: 'replay', revision: 4 }], state);
    expect((shownBoard(later) as BoardSnapshot).items[0]?.text).toBe('後で');
    expect(shownBoard(state)).toEqual(shown);
    const moreEvents = run([{ type: 'events', events: [makeEvent(2, [issue('i2', { text: '差し替え', order: 2 })])] }], state);
    expect((shownBoard(moreEvents) as BoardSnapshot).items[1]?.text).toBe('差し替え');
    const retitled = run([{ type: 'patch', patch: makePatch(7, [], { aiPaused: '' }) }], state);
    expect((shownBoard(retitled) as BoardSnapshot).meeting.aiPaused).toBe('');
  });
  it('has nothing to show before the first snapshot', () => {
    expect(shownBoard(run([{ type: 'replay', revision: 2 }]))).toBeUndefined();
  });
  it('goes back to live', () => {
    const state = run([{ type: 'replay', revision: 2 }, { type: 'replay', revision: null }], loaded());
    expect(isReplay(state)).toBe(false);
    expect(shownBoard(state)).toBe(state.board);
  });
  it('closes an open editor when entering the past and refuses to open one there', () => {
    const editing = run([{ type: 'edit', id: 'i1' }], loaded());
    expect(editing.editing).toBe('i1');
    expect(run([{ type: 'replay', revision: null }], editing).editing).toBe('i1');
    const past = run([{ type: 'replay', revision: 2 }], editing);
    expect(past.editing).toBe('');
    expect(run([{ type: 'edit', id: 'i2' }], past).editing).toBe('');
  });
});

describe('ui state', () => {
  it('selects ids without duplicates, keeping the order', () => {
    expect(run([{ type: 'select', ids: ['i2', 'i1', 'i2'] }]).selection).toEqual(['i2', 'i1']);
    expect(run([{ type: 'select', ids: ['i2'] }, { type: 'select', ids: [] }]).selection).toEqual([]);
  });
  it('opens and closes the editor', () => {
    expect(run([{ type: 'edit', id: 'i1' }, { type: 'edit', id: '' }]).editing).toBe('');
  });
  it('switches the panel and the focus pin', () => {
    const state = run([{ type: 'panel', panel: 'inbox' }, { type: 'pin', id: 'i4' }]);
    expect(state.panel).toBe('inbox');
    expect(state.focusPin).toBe('i4');
  });
  it('replaces the dismissed list, the undo flags and the name', () => {
    const state = run([{ type: 'dismissed', ids: ['a', 'b'] }, { type: 'history', canUndo: true, canRedo: false }, { type: 'name', name: '山田' }]);
    expect(state.dismissed).toEqual(['a', 'b']);
    expect([state.canUndo, state.canRedo]).toEqual([true, false]);
    expect(run([{ type: 'history', canUndo: false, canRedo: true }], state).canRedo).toBe(true);
    expect(state.name).toBe('山田');
  });
});

describe('presence', () => {
  it('adds and updates peers', () => {
    const state = run([
      { type: 'presence', message: presence('p1'), at: 10 },
      { type: 'presence', message: presence('p2', { cursor: { x: 1, y: 2 }, selection: 'i1' }), at: 20 },
      { type: 'presence', message: presence('p1', { name: '改名', selection: 'i9' }), at: 30 },
    ]);
    expect(state.peers).toEqual([
      { peer: 'p2', name: 'name-p2', cursor: { x: 1, y: 2 }, selection: 'i1', seenAt: 20 },
      { peer: 'p1', name: '改名', cursor: null, selection: 'i9', seenAt: 30 },
    ]);
  });
  it('removes a peer that is gone', () => {
    const state = run([
      { type: 'presence', message: presence('p1'), at: 10 },
      { type: 'presence', message: presence('p2'), at: 10 },
      { type: 'presence', message: presence('p1', { gone: true }), at: 20 },
    ]);
    expect(state.peers.map((peer) => peer.peer)).toEqual(['p2']);
  });
  it('expires peers not heard from since the cut-off', () => {
    const state = run([
      { type: 'presence', message: presence('p1'), at: 10 },
      { type: 'presence', message: presence('p2'), at: 20 },
      { type: 'expire_peers', before: 20 },
    ]);
    expect(state.peers.map((peer) => peer.peer)).toEqual(['p2']);
  });
  it('bounds the number of peers, dropping the longest silent', () => {
    const actions: Action[] = Array.from({ length: MAX_PEERS + 1 }, (_, n) => ({ type: 'presence', message: presence(`p${n}`), at: n }));
    const state = run(actions);
    expect(state.peers).toHaveLength(MAX_PEERS);
    expect(state.peers[0]?.peer).toBe('p1');
  });
});

describe('notices', () => {
  const notice = (id: number) => ({ id, tone: 'info' as const, text: `n${id}`, undo: false });
  it('adds, bounds and closes notices', () => {
    const actions: Action[] = Array.from({ length: MAX_NOTICES + 1 }, (_, n) => ({ type: 'notify', notice: notice(n) }));
    const state = run(actions);
    expect(state.notices.map((entry) => entry.id)).toEqual([1, 2, 3]);
    expect(run([{ type: 'close_notice', id: 2 }], state).notices.map((entry) => entry.id)).toEqual([1, 3]);
  });
});
