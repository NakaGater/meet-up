import { describe, expect, it } from 'vitest';
import { AppError } from '../app/errors.js';
import { handler, makeWsHandler, type WsEvent } from './ws.js';

function event(routeKey: string, query?: Record<string, string> | null): WsEvent {
  return {
    requestContext: { routeKey, connectionId: 'conn-1' },
    queryStringParameters: query,
    isBase64Encoded: false,
  } as WsEvent;
}

function setup(connect: () => Promise<{ access: 'edit' | 'view' }> = async () => ({ access: 'view' })) {
  const calls: unknown[][] = [];
  const run = makeWsHandler(async () => ({
    connect: (meetingId, key, connectionId) => {
      calls.push(['connect', meetingId, key, connectionId]);
      return connect();
    },
    disconnect: async (connectionId) => void calls.push(['disconnect', connectionId]),
  }));
  return { run, calls };
}

describe('ws handler', () => {
  it('accepts $connect for a valid meeting key and registers the connection', async () => {
    const { run, calls } = setup();
    expect(await run(event('$connect', { meetingId: 'm1', key: 'k1' }))).toEqual({ statusCode: 200 });
    expect(calls).toEqual([['connect', 'm1', 'k1', 'conn-1']]);
  });

  it('refuses $connect with 403 when the app denies access', async () => {
    const { run } = setup(async () => {
      throw new AppError('forbidden');
    });
    expect(await run(event('$connect', { meetingId: 'm1', key: 'bad' }))).toEqual({ statusCode: 403 });
  });

  it('refuses $connect without a query string', async () => {
    const { run, calls } = setup(async () => {
      throw new AppError('not_found');
    });
    expect(await run(event('$connect', null))).toEqual({ statusCode: 404 });
    expect(calls).toEqual([['connect', undefined, undefined, 'conn-1']]);
  });

  it('fails $connect when the app fails unexpectedly', async () => {
    const boom = new Error('dynamo down');
    const { run } = setup(async () => {
      throw boom;
    });
    await expect(run(event('$connect', { meetingId: 'm1', key: 'k1' }))).rejects.toBe(boom);
  });

  it('unregisters the connection on $disconnect', async () => {
    const { run, calls } = setup();
    expect(await run(event('$disconnect'))).toEqual({ statusCode: 200 });
    expect(calls).toEqual([['disconnect', 'conn-1']]);
  });

  it('acknowledges other routes without touching connections', async () => {
    const { run, calls } = setup();
    expect(await run(event('$default'))).toEqual({ statusCode: 200 });
    expect(calls).toEqual([]);
  });

  it('exports the Lambda entrypoint', () => {
    expect(handler).toBeTypeOf('function');
  });
});
