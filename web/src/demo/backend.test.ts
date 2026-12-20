// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { AiResult, BoardItem, BoardSnapshot } from '../../../src/core/types.js';
import { createDemoBackend, DEMO_ID, type DemoBackend } from './backend.js';

const T0 = Date.parse('2026-12-20T01:00:00.000Z');
const at = (ms: number): string => new Date(T0 + ms).toISOString();

function setup(): { backend: DemoBackend; clock: { ms: number }; call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }> } {
  const clock = { ms: 0 };
  const backend = createDemoBackend('リリース判定', () => T0 + clock.ms);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await backend.fetch(`/api/meetings/${DEMO_ID}${path}`, { method, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  return { backend, clock, call };
}

/** A client of the socket: what it received, parsed. */
async function connect(backend: DemoBackend, auth = true): Promise<{ received: any[]; opened: number[]; socket: InstanceType<DemoBackend['WebSocket']> }> {
  const socket = new backend.WebSocket('');
  const received: any[] = [];
  const opened: number[] = [];
  socket.addEventListener('open', () => {
    opened.push(received.length);
    if (auth) socket.send(JSON.stringify({ type: 'auth', meetingId: DEMO_ID, key: DEMO_ID, name: 'あなた' }));
  });
  socket.addEventListener('message', (event) => received.push(JSON.parse(event.data as string)));
  await Promise.resolve();
  return { received, opened, socket };
}

const TOPIC: AiResult = { ops: [{ op: 'add', kind: 'topic', text: 'リリース時期', status: 'active', evidence: ['s1'] }] };
const ISSUE: AiResult = {
  ops: [
    { op: 'add', kind: 'issue', parentId: 'i1', text: 'いつ出すか', optionMode: 'xor' },
    { op: 'add', kind: 'option', parentId: 'i2', text: '11月' },
  ],
};
const board = async (call: ReturnType<typeof setup>['call']): Promise<BoardSnapshot> => (await call('GET', '')).body as BoardSnapshot;
const card = async (call: ReturnType<typeof setup>['call'], id: string): Promise<BoardItem> => (await board(call)).items.find((item) => item.id === id) as BoardItem;

describe('the demo meeting, as the board reads it', () => {
  it('starts as an empty live meeting under its title, created at the clock\'s time', async () => {
    const { call } = setup();
    expect(await call('GET', '')).toEqual({
      status: 200,
      body: {
        meeting: { id: 'demo', title: 'リリース判定', status: 'live', summary: '', summaryLocked: false, nextUp: '', aiPaused: '', revision: 1, createdAt: at(0), endedAt: '', historyTruncated: false, historyClearedAt: '' },
        items: [],
      },
    });
    expect(await call('GET', '/events?after=0')).toEqual({ status: 200, body: { events: [], more: false } });
  });
  it('answers what the demo does not offer (a new link, erasing the meeting or its history) and anything unknown with 400', async () => {
    const { call } = setup();
    for (const [method, path] of [['POST', '/rotate-keys'], ['DELETE', ''], ['DELETE', '/events'], ['GET', '/nothing'], ['PUT', '']] as const) {
      expect(await call(method, path), `${method} ${path}`).toEqual({ status: 400, body: {} });
    }
    const { backend } = setup();
    expect((await backend.fetch('/api/meetings/other', { method: 'GET', headers: {} })).status).toBe(400);
  });
  it('serves the lines said so far, numbered from 1, and only those after the one asked for', async () => {
    const { backend, call } = setup();
    expect(await call('GET', '/transcript?after=0')).toEqual({ status: 200, body: { segments: [], more: false } });
    backend.say('佐藤', '始めます。');
    backend.say('鈴木', 'はい。');
    expect((await call('GET', '/transcript?after=0')).body).toEqual({
      segments: [
        { seq: 1, sourceId: 's1', speaker: '佐藤', text: '始めます。' },
        { seq: 2, sourceId: 's2', speaker: '鈴木', text: 'はい。' },
      ],
      more: false,
    });
    expect((await call('GET', '/transcript?after=1')).body.segments.map((segment: { seq: number }) => segment.seq)).toEqual([2]);
    expect((await call('GET', '/transcript')).body.segments).toHaveLength(2);
  });
});

describe('what the AI makes of the meeting', () => {
  it('adds the cards with the server\'s rules, one revision and one stored event per result', async () => {
    const { backend, call, clock } = setup();
    clock.ms = 5000;
    backend.ai(TOPIC);
    const { meeting, items } = await board(call);
    expect(meeting.revision).toBe(2);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'i1', kind: 'topic', text: 'リリース時期', status: 'active', origin: 'ai', updatedBy: 'AI', evidence: ['s1'], createdAt: at(5000) });
    expect((await call('GET', '/events?after=0')).body).toEqual({ events: [{ revision: 2, at: at(5000), by: 'AI', actor: 'ai', items }], more: false });
    backend.ai(ISSUE);
    expect(backend.version('i2')).toBe(1);
    expect(backend.version('i9')).toBe(0);
    const after = async (revision: number): Promise<number[]> => (await call('GET', `/events?after=${revision}`)).body.events.map((event: { revision: number }) => event.revision);
    expect([await after(0), await after(1), await after(2), await after(3)]).toEqual([[2, 3], [2, 3], [3], []]);
    expect((await call('GET', '/events')).body.events).toHaveLength(2);
  });
  it('commits nothing for a result that changes nothing', async () => {
    const { backend, call } = setup();
    backend.ai({ ops: [] });
    backend.ai({ ops: [{ op: 'update', id: 'i7', fields: { text: 'ない' } }] });
    // the summary and the "next to decide" of a new meeting are empty: saying so again changes nothing
    backend.ai({ summary: '', nextUp: '', ops: [] });
    expect((await board(call)).meeting.revision).toBe(1);
    expect((await call('GET', '/events?after=0')).body.events).toEqual([]);
  });
  it('carries a new summary and a new "next to decide" as changes of the meeting, each only when it changed', async () => {
    const { backend, call } = setup();
    const { received } = await connect(backend);
    backend.ai({ summary: '時期を議論中', ops: [] });
    backend.ai({ nextUp: 'いつ出すか', ops: [] });
    expect(received.slice(1)).toEqual([
      { type: 'patch', meetingId: 'demo', revision: 2, items: [], meeting: { summary: '時期を議論中' } },
      { type: 'patch', meetingId: 'demo', revision: 3, items: [], meeting: { nextUp: 'いつ出すか' } },
    ]);
    expect((await board(call)).meeting).toMatchObject({ summary: '時期を議論中', nextUp: 'いつ出すか', revision: 3 });
    expect((await call('GET', '/events?after=2')).body.events).toEqual([{ revision: 3, at: at(0), by: 'AI', actor: 'ai', items: [], meeting: { nextUp: 'いつ出すか' } }]);
  });
  it('lets the AI propose a decision but never confirm one: only a person\'s confirmation decides', async () => {
    const { backend, call } = setup();
    backend.ai(TOPIC);
    backend.ai(ISSUE);
    backend.ai({ ops: [{ op: 'update', id: 'i2', fields: { status: 'decided', chosen: 'i3' } }] });
    expect((await card(call, 'i2')).status).not.toBe('decided');
    backend.ai({ ops: [{ op: 'update', id: 'i2', fields: { status: 'tentative', chosen: 'i3', rationale: '商戦に間に合う' } }] });
    expect(await card(call, 'i2')).toMatchObject({ status: 'tentative', chosen: ['i3'], confirmedBy: '' });
    expect(backend.human('佐藤', { op: 'confirm', id: 'i2', baseVersion: backend.version('i2') })).toMatchObject({ ok: true, item: { status: 'decided', confirmedBy: '佐藤' } });
    expect(await card(call, 'i2')).toMatchObject({ status: 'decided', chosen: ['i3'], confirmedBy: '佐藤', updatedBy: '佐藤' });
  });
  it('does not overwrite what a person edited', async () => {
    const { backend, call } = setup();
    backend.ai(TOPIC);
    expect((await call('POST', '/ops', { editor: 'あなた', op: { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '発売日' } } })).status).toBe(200);
    backend.ai({ ops: [{ op: 'update', id: 'i1', fields: { text: 'AI の書き直し' } }] });
    expect(await card(call, 'i1')).toMatchObject({ text: '発売日', lockedFields: ['text'], updatedBy: 'あなた' });
  });
});

describe('what a person does on the board', () => {
  it('applies an edit sent to the ops endpoint, answers its outcome and stores it as that person\'s event', async () => {
    const { backend, call, clock } = setup();
    backend.ai(TOPIC);
    clock.ms = 9000;
    const { status, body } = await call('POST', '/ops', { editor: 'あなた', op: { op: 'add', kind: 'note', text: '学割は来期' } });
    expect(status).toBe(200);
    expect(body.outcome).toMatchObject({ ok: true, item: { id: 'i2', kind: 'note', text: '学割は来期', origin: 'human', updatedBy: 'あなた' } });
    expect((await call('GET', '/events?after=2')).body.events).toEqual([{ revision: 3, at: at(9000), by: 'あなた', actor: 'human', items: [body.outcome.item] }]);
    expect((await board(call)).items.map((item) => item.id)).toEqual(['i1', 'i2']);
  });
  it('answers 409 with the current card when the card changed since the editor read it, and changes nothing', async () => {
    const { backend, call } = setup();
    backend.ai(TOPIC);
    backend.ai({ ops: [{ op: 'update', id: 'i1', fields: { text: '発売の時期' } }] });
    const { status, body } = await call('POST', '/ops', { editor: 'あなた', op: { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '古い編集' } } });
    expect(status).toBe(409);
    expect(body.outcome).toMatchObject({ ok: false, reason: 'conflict', current: { text: '発売の時期', version: 2 } });
    expect((await board(call)).meeting.revision).toBe(3);
  });
  it('answers 200 with the refusal for an edit the rules do not allow, and commits nothing', async () => {
    const { call } = setup();
    const { status, body } = await call('POST', '/ops', { editor: 'あなた', op: { op: 'delete', id: 'i5', baseVersion: 1 } });
    expect(status).toBe(200);
    expect(body.outcome).toEqual({ ok: false, reason: 'not_found' });
    expect((await board(call)).meeting.revision).toBe(1);
  });
  it('keeps a summary a person wrote, locked, and tells everybody', async () => {
    const { backend, call } = setup();
    const { received } = await connect(backend);
    expect((await call('POST', '/ops', { editor: 'あなた', op: { op: 'set_summary', summary: '段階リリースに決定' } })).body.outcome).toEqual({ ok: true, summary: true });
    expect(received.slice(1)).toEqual([{ type: 'patch', meetingId: 'demo', revision: 2, items: [], meeting: { summary: '段階リリースに決定', summaryLocked: true } }]);
    backend.ai({ summary: 'AI の要約', ops: [] });
    expect((await board(call)).meeting).toMatchObject({ summary: '段階リリースに決定', summaryLocked: true, revision: 2 });
  });
  it('ends the meeting once when asked to, at the clock\'s time', async () => {
    const { backend, call, clock } = setup();
    const { received } = await connect(backend);
    clock.ms = 60000;
    expect(await call('POST', '/end')).toEqual({ status: 200, body: { ok: true } });
    expect(received.slice(1)).toEqual([{ type: 'patch', meetingId: 'demo', revision: 2, items: [], meeting: { status: 'ended', endedAt: at(60000) } }]);
    expect((await call('GET', '/events?after=0')).body.events).toEqual([{ revision: 2, at: at(60000), by: '', actor: 'human', items: [], meeting: { status: 'ended', endedAt: at(60000) } }]);
    clock.ms = 90000;
    expect(await call('POST', '/end')).toEqual({ status: 200, body: { ok: true } });
    expect((await board(call)).meeting).toMatchObject({ status: 'ended', endedAt: at(60000), revision: 2 });
  });
  it('tells which cards were dropped for good when the board sheds its oldest deleted cards (people and the AI alike)', async () => {
    const { backend, call } = setup();
    for (let n = 1; n <= 300; n++) {
      backend.human('あなた', { op: 'add', kind: 'note', text: `付箋 ${n}` });
      backend.human('あなた', { op: 'delete', id: `i${n}`, baseVersion: 1 });
    }
    const { received } = await connect(backend);
    backend.ai({ ops: [{ op: 'add', kind: 'topic', text: '議題' }] });
    expect(received.at(-1)).not.toHaveProperty('removed');
    backend.ai({ ops: [{ op: 'remove', id: 'i301' }] });
    expect(received.at(-1)).toMatchObject({ type: 'patch', removed: ['i1'], items: [{ id: 'i301', deleted: true }] });
    backend.human('あなた', { op: 'add', kind: 'note', text: 'もう 1 枚' });
    backend.human('あなた', { op: 'delete', id: 'i302', baseVersion: 1 });
    expect(received.at(-1)).toMatchObject({ type: 'patch', removed: ['i2'], items: [{ id: 'i302', deleted: true }] });
    const events = (await call('GET', '/events?after=602')).body.events as Array<{ removed?: string[] }>;
    expect(events.map((event) => event.removed)).toEqual([['i1'], undefined, ['i2']]);
    expect((await board(call)).items.map((item) => item.id)).not.toContain('i1');
  });
});

describe('the live connection', () => {
  it('opens on its own a moment later, and answers the handshake with auth_ok', async () => {
    const { backend } = setup();
    const socket = new backend.WebSocket('');
    const seen: string[] = [];
    socket.addEventListener('open', () => seen.push('open'));
    socket.addEventListener('open', () => seen.push('open again'));
    expect(seen).toEqual([]);
    await Promise.resolve();
    expect(seen).toEqual(['open', 'open again']);
    const { received } = await connect(backend);
    expect(received).toEqual([{ type: 'auth_ok', peer: 'you' }]);
    // a client that listens to nothing is no trouble: not when the connection opens, not when it is answered
    const deaf = new backend.WebSocket('');
    await Promise.resolve();
    expect(() => deaf.send(JSON.stringify({ type: 'auth' }))).not.toThrow();
  });
  it('pushes every change, and another participant\'s presence, to a client that has authenticated, and to nobody else', async () => {
    const { backend, call } = setup();
    const member = await connect(backend);
    const stranger = await connect(backend, false);
    stranger.socket.send(JSON.stringify({ type: 'presence', cursor: null, selection: '' }));
    stranger.socket.send(JSON.stringify({ type: 'ping' }));
    backend.ai(TOPIC);
    backend.presence('佐藤', 'i1');
    backend.presence('佐藤', '');
    expect(member.received.slice(1)).toEqual([
      { type: 'patch', meetingId: 'demo', revision: 2, items: (await board(call)).items },
      { type: 'presence', peer: 'peer-佐藤', name: '佐藤', cursor: null, selection: 'i1' },
      { type: 'presence', peer: 'peer-佐藤', name: '佐藤', cursor: null, selection: '' },
    ]);
    expect(stranger.received).toEqual([]);
    expect(stranger.opened).toEqual([0]);
  });
  it('says nothing more to a connection that was closed, not even that it opened', async () => {
    const { backend } = setup();
    const member = await connect(backend);
    member.socket.close();
    backend.ai(TOPIC);
    expect(member.received).toEqual([{ type: 'auth_ok', peer: 'you' }]);
    const early = new backend.WebSocket('');
    let opened = false;
    early.addEventListener('open', () => (opened = true));
    early.close();
    await Promise.resolve();
    expect(opened).toBe(false);
  });
});
