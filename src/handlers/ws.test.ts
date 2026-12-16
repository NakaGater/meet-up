import { describe, expect, it } from 'vitest';
import { WS_FRAME_BUDGET } from '../app/config.js';
import { MAX_WS_MESSAGE_BYTES, makeWsHandler } from './ws.js';
import { ADMIN_KEY, ORIGIN_SECRET, createWorld, handleOf, wsEvent, type Handle } from '../local/lambda-world.test.helper.js';

/** The WebSocket Lambda on the real application and in-memory ports. */
async function setup(overrides: Parameters<typeof createWorld>[0] = {}, originSecret = ORIGIN_SECRET) {
  const w = createWorld(overrides);
  const run = makeWsHandler(w.appOf, w.log, async () => originSecret);
  const meeting: Handle = handleOf(await w.app.createMeetingManually(ADMIN_KEY, { title: 'Standup' }));
  w.scheduler.drain();
  /** One client frame on the default route. */
  const send = (connectionId: string, body: string | null | undefined) => run(wsEvent('$default', connectionId, { body }));
  const auth = (connectionId: string, name = connectionId, key = meeting.key) =>
    send(connectionId, JSON.stringify({ type: 'auth', meetingId: meeting.id, key, name }));
  const connect = async (connectionId: string, name = connectionId): Promise<void> => {
    await auth(connectionId, name);
    expect(w.broadcaster.messagesFor(connectionId)[0]).toMatchObject({ type: 'auth_ok' });
  };
  const note = (text: string) => w.app.applyOp(meeting.id, meeting.key, 'Ann', { op: 'add', kind: 'note', text });
  const kinds = (connectionId: string): string[] => w.broadcaster.messagesFor(connectionId).map((message) => message.type);
  return { w, run, meeting, send, auth, connect, note, kinds };
}

const PING = JSON.stringify({ type: 'ping' });

describe('ws handler: $connect', () => {
  it('accepts a handshake that came through CloudFront without registering anything', async () => {
    const { w, run } = await setup();
    expect(await run(wsEvent('$connect', 'c1', { headers: { 'X-Origin-Verify': ORIGIN_SECRET } }))).toEqual({ statusCode: 200 });
    expect(await run(wsEvent('$connect', 'c2', { headers: { 'x-origin-verify': ORIGIN_SECRET } }))).toEqual({ statusCode: 200 });
    expect(await w.connections.getConnection('c1')).toBeUndefined();
    expect(w.broadcaster.sent).toEqual([]);
  });

  it.each([
    ['no headers', undefined],
    ['null headers', null],
    ['no origin header', { host: 'x' }],
    ['a wrong origin secret', { 'x-origin-verify': 'nope' }],
    ['a prefix of the origin secret', { 'x-origin-verify': ORIGIN_SECRET.slice(0, -1) }],
    ['an empty origin secret', { 'x-origin-verify': '' }],
  ])('refuses a handshake with %s (403): the raw endpoint is useless', async (_case, headers) => {
    const { w, run } = await setup();
    expect(await run(wsEvent('$connect', 'c1', { headers }))).toEqual({ statusCode: 403 });
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('refuses every handshake when no origin secret is configured', async () => {
    const { run } = await setup({}, '');
    expect(await run(wsEvent('$connect', 'c1', { headers: { 'x-origin-verify': '' } }))).toEqual({ statusCode: 403 });
  });
});

describe('ws handler: authentication by the first message', () => {
  it('registers the connection and answers auth_ok; then every change of the board arrives as a patch', async () => {
    const { w, auth, note, meeting } = await setup();
    expect(await auth('c1', '田中')).toEqual({ statusCode: 200 });
    const [reply] = w.broadcaster.messagesFor('c1');
    expect(reply).toMatchObject({ type: 'auth_ok' });
    expect(await w.connections.getConnection('c1')).toMatchObject({ meetingId: meeting.id, name: '田中' });

    await note('first');
    await note('second');
    const patches = w.broadcaster.messagesFor('c1').filter((message) => message.type === 'patch');
    expect(patches).toMatchObject([
      { meetingId: meeting.id, revision: 1, items: [{ kind: 'note', text: 'first' }] },
      { meetingId: meeting.id, revision: 2, items: [{ kind: 'note', text: 'second' }] },
    ]);
  });

  it('sends nothing to a connection that did not authenticate', async () => {
    const { w, send, note } = await setup();
    await send('stranger', PING);
    await note('secret board content');
    expect(w.broadcaster.messagesFor('stranger')).toEqual([]);
  });

  it('answers a wrong key with auth_failed and gives it no patches', async () => {
    const { w, auth, note } = await setup();
    await auth('c1', 'Mallory', 'wrong-key');
    expect(w.broadcaster.messagesFor('c1')).toEqual([{ type: 'auth_failed', reason: 'invalid' }]);
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(await w.connections.getConnection('c1')).toBeUndefined();
    await note('x');
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
  });

  it('closes a connection whose first frame is anything but an auth message', async () => {
    const { w, send } = await setup();
    expect(await send('c1', PING)).toEqual({ statusCode: 200 });
    expect(w.broadcaster.closed).toEqual(['c1']);
    await send('c2', '{"type":"presence","cursor":null,"selection":""}');
    expect(w.broadcaster.closed).toEqual(['c1', 'c2']);
  });

  it('answers auth_failed and closes the connection when the meeting has no room left', async () => {
    const { w, auth, connect } = await setup({ maxConnectionsPerMeeting: 1 });
    await connect('c1');
    await auth('c2');
    expect(w.broadcaster.messagesFor('c2')).toEqual([{ type: 'auth_failed', reason: 'full' }]);
    expect(w.broadcaster.closed).toEqual(['c2']);
  });

  it('treats a malformed or empty frame like any other unauthenticated frame: the app decides, nothing breaks', async () => {
    const { w, send } = await setup();
    for (const body of ['not json', '{"type":"auth"', '']) expect(await send('c1', body)).toEqual({ statusCode: 200 });
    expect(w.broadcaster.closed).toEqual(['c1']);
  });

  it('treats any other route like a message', async () => {
    const { w, run, meeting } = await setup();
    await run(wsEvent('custom', 'c1', { body: JSON.stringify({ type: 'auth', meetingId: meeting.id, key: meeting.key, name: 'Ann' }) }));
    expect(w.broadcaster.messagesFor('c1')).toMatchObject([{ type: 'auth_ok' }]);
  });
});

describe('ws handler: presence between participants', () => {
  it('relays a cursor to the others, not back to the sender', async () => {
    const { w, send, connect } = await setup();
    await connect('c1', 'Ann');
    await connect('c2', 'Bob');
    w.broadcaster.sent.length = 0;
    await send('c1', JSON.stringify({ type: 'presence', cursor: { x: 5, y: 7 }, selection: '' }));
    expect(w.broadcaster.messagesFor('c2')).toMatchObject([{ type: 'presence', name: 'Ann', cursor: { x: 5, y: 7 } }]);
    expect(w.broadcaster.messagesFor('c1')).toEqual([]);
  });
});

describe('ws handler: frames the transport must not hand on (second audit, N9)', () => {
  it('accepts a frame of exactly 1 KB and closes the connection of one byte more, counted in bytes', async () => {
    const { w, send, connect } = await setup();
    expect(MAX_WS_MESSAGE_BYTES).toBe(1024);
    await connect('c1');
    // Garbage, but within the size: the app drops it and keeps the connection.
    expect(await send('c1', 'x'.repeat(1024))).toEqual({ statusCode: 200 });
    expect(w.broadcaster.closed).toEqual([]);
    // 341 characters, 1023 bytes.
    await send('c1', 'あ'.repeat(341));
    expect(w.broadcaster.closed).toEqual([]);
    expect(await send('c1', 'x'.repeat(1025))).toEqual({ statusCode: 200 });
    expect(w.broadcaster.closed).toEqual(['c1']);
  });

  it('closes on a frame of few characters but over 1 KB', async () => {
    const { w, send, connect } = await setup();
    await connect('c1');
    await send('c1', 'あ'.repeat(400));
    expect(w.broadcaster.closed).toEqual(['c1']);
  });

  it.each([
    ['a binary frame', (_: string) => ({ body: Buffer.from('{"type":"ping"}').toString('base64'), base64: true })],
    ['a base64 flagged frame with text', (_: string) => ({ body: '{"type":"ping"}', base64: true })],
    ['a frame without a body', (_: string) => ({})],
    ['a frame with a null body', (_: string) => ({ body: null })],
  ])('closes the connection on %s, authenticated or not, and answers 200', async (_case, options) => {
    const { w, run, connect } = await setup();
    await connect('c1');
    expect(await run(wsEvent('$default', 'c1', options(''))))
      .toEqual({ statusCode: 200 });
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(await run(wsEvent('$default', 'c2', options('')))).toEqual({ statusCode: 200 });
    expect(w.broadcaster.closed).toEqual(['c1', 'c2']);
  });

  it('closes an authenticated connection that sends more than the frame budget in one window', async () => {
    const { w, send, connect } = await setup();
    await connect('c1');
    await connect('c2');
    w.clock.advance(10);
    for (let n = 0; n < WS_FRAME_BUDGET; n += 1) await send('c1', PING);
    expect(w.broadcaster.closed).toEqual([]);
    await send('c1', PING);
    expect(w.broadcaster.closed).toEqual(['c1']);
    // Others are not affected, and a new window starts with the full budget.
    expect(await send('c2', PING)).toEqual({ statusCode: 200 });
    expect(w.broadcaster.closed).toEqual(['c1']);
  });
});

describe('ws handler: $disconnect', () => {
  it('forgets the connection and tells the others it is gone', async () => {
    const { w, run, connect, note } = await setup();
    await connect('c1', 'Ann');
    await connect('c2', 'Bob');
    expect(await run(wsEvent('$disconnect', 'c1', { body: 'not json' }))).toEqual({ statusCode: 200 });
    expect(await w.connections.getConnection('c1')).toBeUndefined();
    expect(await w.connections.getConnection('c2')).toBeDefined();
    expect(w.broadcaster.messagesFor('c2')).toMatchObject([{ type: 'auth_ok' }, { type: 'presence', name: 'Ann', gone: true }]);
    await note('after');
    expect(w.broadcaster.messagesFor('c1').filter((message) => message.type === 'patch')).toEqual([]);
  });

  it('is harmless for a connection that never authenticated or is unknown', async () => {
    const { w, run, send } = await setup();
    await send('c1', PING);
    expect(await run(wsEvent('$disconnect', 'c1'))).toEqual({ statusCode: 200 });
    expect(await run(wsEvent('$disconnect', 'never-seen'))).toEqual({ statusCode: 200 });
    expect(w.log.entries).toEqual([]);
  });
});

describe('ws handler: failures of the application', () => {
  it('logs the failure of a message and still answers 200, so that API Gateway sends no error frame', async () => {
    const { w, send } = await setup();
    w.connections.countFrame = async () => {
      throw new Error('dynamo down');
    };
    w.connections.getConnection = async () => {
      throw new Error('dynamo down');
    };
    expect(await send('c1', PING)).toEqual({ statusCode: 200 });
    expect(w.log.entries).toEqual([{ level: 'error', message: 'websocket route failed', data: { routeKey: '$default', error: 'Error: dynamo down' } }]);
  });

  it('answers 200 when the connection to close is already gone, and logs a failing $disconnect', async () => {
    const { w, run, send } = await setup();
    w.broadcaster.failWith = new Error('gone');
    expect(await send('c1', 'x'.repeat(1025))).toEqual({ statusCode: 200 });
    w.connections.removeConnection = async () => {
      throw new Error('dynamo down');
    };
    expect(await run(wsEvent('$disconnect', 'c1'))).toEqual({ statusCode: 200 });
    expect(w.log.entries.filter((entry) => entry.message === 'websocket route failed')).toEqual([
      { level: 'error', message: 'websocket route failed', data: { routeKey: '$disconnect', error: 'Error: dynamo down' } },
    ]);
  });
});
