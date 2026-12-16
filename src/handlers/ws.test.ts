import { describe, expect, it, vi } from 'vitest';
import { MAX_WS_MESSAGE_BYTES, handler, makeWsHandler, type WsEvent } from './ws.js';

// The composition root needs AWS; the entrypoint export is wired to it and only checked for existence here.
vi.mock('./bootstrap.js', () => ({
  getApp: async () => ({}),
  getOriginSecret: async () => '',
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

const SECRET = 'origin-secret-0123456789abcdef0123456789';

function event(routeKey: string, over: Partial<WsEvent> = {}): WsEvent {
  return { requestContext: { routeKey, connectionId: 'conn-1' }, isBase64Encoded: false, ...over } as WsEvent;
}

function setup(options: { fail?: Error; originSecret?: string } = {}) {
  const calls: unknown[][] = [];
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  let appBuilt = 0;
  const record = async (...call: unknown[]): Promise<void> => {
    calls.push(call);
    if (options.fail) throw options.fail;
  };
  const run = makeWsHandler(
    async () => {
      appBuilt++;
      return {
        wsMessage: (connectionId, message) => record('message', connectionId, message),
        wsViolation: (connectionId) => record('violation', connectionId),
        disconnect: (connectionId) => record('disconnect', connectionId),
      };
    },
    { error: (message, data) => errors.push({ message, data }) },
    async () => options.originSecret ?? SECRET,
  );
  return { run, calls, errors, appBuilt: () => appBuilt };
}

describe('ws handler: $connect', () => {
  it('accepts a handshake that came through CloudFront, without credentials and without registering anything', async () => {
    const { run, calls, appBuilt } = setup();
    expect(await run(event('$connect', { headers: { 'X-Origin-Verify': SECRET } }))).toEqual({ statusCode: 200 });
    expect(await run(event('$connect', { headers: { 'x-origin-verify': SECRET } }))).toEqual({ statusCode: 200 });
    expect(calls).toEqual([]);
    expect(appBuilt()).toBe(0);
  });

  it.each([
    ['no headers', undefined],
    ['null headers', null],
    ['no origin header', { host: 'x' }],
    ['a wrong origin secret', { 'x-origin-verify': 'nope' }],
    ['an empty origin secret', { 'x-origin-verify': '' }],
  ])('refuses a handshake with %s (403): the raw endpoint is useless', async (_case, headers) => {
    const { run, calls } = setup();
    expect(await run(event('$connect', { headers }))).toEqual({ statusCode: 403 });
    expect(calls).toEqual([]);
  });

  it('refuses every handshake when no origin secret is configured', async () => {
    const { run } = setup({ originSecret: '' });
    expect(await run(event('$connect', { headers: { 'x-origin-verify': '' } }))).toEqual({ statusCode: 403 });
  });
});

describe('ws handler: messages', () => {
  it('hands a text frame to the app exactly as received', async () => {
    const { run, calls } = setup();
    const body = JSON.stringify({ type: 'auth', meetingId: 'm1', key: 'k', name: '田中' });
    expect(await run(event('$default', { body }))).toEqual({ statusCode: 200 });
    expect(calls).toEqual([['message', 'conn-1', body]]);
  });

  it('accepts a frame of exactly 1 KB and reports one byte more as a violation, counted in bytes not characters', async () => {
    const { run, calls } = setup();
    const kinds = (): unknown[] => calls.map((call) => call[0]);
    await run(event('$default', { body: 'x'.repeat(1024) }));
    expect(kinds()).toEqual(['message']);
    await run(event('$default', { body: 'x'.repeat(1025) }));
    expect(kinds()).toEqual(['message', 'violation']);
    // 400 characters, 1200 bytes
    const wide = 'あ'.repeat(400);
    await run(event('$default', { body: wide }));
    expect(kinds()).toEqual(['message', 'violation', 'violation']);
    // 341 characters, 1023 bytes
    await run(event('$default', { body: 'あ'.repeat(341) }));
    expect(kinds()).toEqual(['message', 'violation', 'violation', 'message']);
    expect(MAX_WS_MESSAGE_BYTES).toBe(1024);
  });

  it.each([
    ['not JSON', 'hello'],
    ['truncated JSON', '{"type":"auth"'],
    ['an empty frame', ''],
  ])('leaves a malformed frame (%s) to the app, which counts it against an unauthenticated connection', async (_case, body) => {
    const { run, calls } = setup();
    expect(await run(event('$default', { body }))).toEqual({ statusCode: 200 });
    expect(calls).toEqual([['message', 'conn-1', body]]);
  });

  it('never hands on a frame without a body or a binary frame: the app is told to close the connection (second audit, N9)', async () => {
    const { run, calls, errors } = setup();
    expect(await run(event('$default'))).toEqual({ statusCode: 200 });
    await run(event('$default', { body: Buffer.from('{"type":"auth"}').toString('base64'), isBase64Encoded: true }));
    await run(event('$default', { body: '{"type":"auth"}', isBase64Encoded: true }));
    await run(event('$default', { body: null as unknown as string }));
    expect(calls).toEqual(Array.from({ length: 4 }, () => ['violation', 'conn-1']));
    expect(errors).toEqual([]);
  });

  it('logs a violation it could not report, and still answers 200', async () => {
    const { run, errors } = setup({ fail: new Error('dynamo down') });
    expect(await run(event('$default', { body: 'x'.repeat(1025) }))).toEqual({ statusCode: 200 });
    expect(errors).toEqual([{ message: 'websocket route failed', data: { routeKey: '$default', error: 'Error: dynamo down' } }]);
  });

  it('treats any other route like a message', async () => {
    const { run, calls } = setup();
    await run(event('custom', { body: '{"type":"presence"}' }));
    expect(calls).toEqual([['message', 'conn-1', '{"type":"presence"}']]);
  });

  it('logs a failure of the app and still answers 200, so that API Gateway sends no error frame', async () => {
    const { run, errors } = setup({ fail: new Error('dynamo down') });
    expect(await run(event('$default', { body: '{"type":"presence"}' }))).toEqual({ statusCode: 200 });
    expect(errors).toEqual([{ message: 'websocket route failed', data: { routeKey: '$default', error: 'Error: dynamo down' } }]);
  });
});

describe('ws handler: $disconnect', () => {
  it('tells the app, whatever the frame carries', async () => {
    const { run, calls } = setup();
    expect(await run(event('$disconnect', { body: 'not json' }))).toEqual({ statusCode: 200 });
    expect(calls).toEqual([['disconnect', 'conn-1']]);
  });

  it('logs a failure of the app and still answers 200', async () => {
    const { run, errors } = setup({ fail: new Error('dynamo down') });
    expect(await run(event('$disconnect'))).toEqual({ statusCode: 200 });
    expect(errors).toEqual([{ message: 'websocket route failed', data: { routeKey: '$disconnect', error: 'Error: dynamo down' } }]);
  });
});

it('exports the Lambda entrypoint', () => {
  expect(handler).toBeTypeOf('function');
});
