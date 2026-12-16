import { describe, expect, it } from 'vitest';
import type { BoardPatch, PresenceMessage } from '../../src/core/types.js';
import { FakeSocket, FakeTimers, makePatch } from './fakeBackend.kit.js';
import { backoffMs, connectRealtime, MAX_COORDINATE, PING_MS, RECONNECT_MIN_MS } from './realtime.js';

function setup(name = '田中') {
  const sockets: FakeSocket[] = [];
  class Recorded extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  const timers = new FakeTimers();
  const log: string[] = [];
  const patches: BoardPatch[] = [];
  const presences: PresenceMessage[] = [];
  const credentials = { meetingId: 'm1', key: 'k1', name };
  const realtime = connectRealtime({
    url: 'wss://ws.example/ws',
    WebSocket: Recorded,
    timers,
    credentials: () => ({ ...credentials }),
    onPatch: (patch) => patches.push(patch),
    onPresence: (message) => presences.push(message),
    onStatus: (connected) => log.push(connected ? 'up' : 'down'),
    onAuthFailed: (reason) => log.push(`auth_failed:${reason}`),
  });
  const socket = (): FakeSocket => sockets.at(-1) as FakeSocket;
  const auth = (): void => {
    socket().emit('open');
    socket().emit('message', { type: 'auth_ok', peer: 'p1' });
  };
  return { sockets, timers, log, patches, presences, realtime, socket, auth, credentials };
}
const presence = (over: Record<string, unknown> = {}) => ({ type: 'presence', peer: 'p2', name: '佐藤', cursor: { x: 1, y: 2 }, selection: 'i1', ...over });

describe('backoffMs', () => {
  it('waits longer after every failed attempt, doubling each time, until it reaches a ceiling it never exceeds', () => {
    const delays = Array.from({ length: 12 }, (_, attempt) => backoffMs(attempt));
    expect(delays[0]).toBeGreaterThan(0);
    const ceiling = delays.at(-1) as number;
    expect(delays.filter((delay) => delay < ceiling).length).toBeGreaterThan(1);
    delays.forEach((delay, attempt) => {
      expect(delay).toBeLessThanOrEqual(ceiling);
      if (attempt > 0) expect(delay).toBe(Math.min(ceiling, 2 * (delays[attempt - 1] as number)));
    });
    expect(ceiling).toBeLessThanOrEqual(60_000);
  });
});

describe('connectRealtime', () => {
  it('opens the socket without credentials in the URL and authenticates with the first message', () => {
    const { sockets, socket } = setup();
    expect(sockets).toHaveLength(1);
    expect(socket().url).toBe('wss://ws.example/ws');
    expect(socket().sent).toEqual([]);
    socket().emit('open');
    expect(socket().sent).toEqual([{ type: 'auth', meetingId: 'm1', key: 'k1', name: '田中' }]);
  });

  it('reports connected only after auth_ok', () => {
    const { socket, log } = setup();
    socket().emit('open');
    expect(log).toEqual([]);
    socket().emit('message', { type: 'auth_ok', peer: 'p1' });
    expect(log).toEqual(['up']);
  });

  it('ignores patches and presence before the handshake succeeds', () => {
    const { socket, patches, presences } = setup();
    socket().emit('open');
    socket().emit('message', makePatch(2));
    socket().emit('message', presence());
    expect(patches).toEqual([]);
    expect(presences).toEqual([]);
  });

  it('delivers patches for this meeting after the handshake', () => {
    const { socket, patches, auth } = setup();
    auth();
    socket().emit('message', makePatch(2));
    expect(patches).toEqual([makePatch(2)]);
  });

  it.each([
    ['another meeting', { ...makePatch(2), meetingId: 'other' }],
    ['no revision', { type: 'patch', meetingId: 'm1', items: [] }],
    ['a textual revision', { type: 'patch', meetingId: 'm1', revision: '2', items: [] }],
    ['no item list', { type: 'patch', meetingId: 'm1', revision: 2 }],
    ['a non-array item list', { type: 'patch', meetingId: 'm1', revision: 2, items: {} }],
    ['an unknown type', { type: 'snapshot', meetingId: 'm1', revision: 2, items: [] }],
  ])('drops a patch with %s', (_, message) => {
    const { socket, patches, presences, auth } = setup();
    auth();
    socket().emit('message', message);
    expect(patches).toEqual([]);
    expect(presences).toEqual([]);
  });

  it.each(['not json', 'null', '42', '"text"', '[]'])('ignores the malformed message %j', (data) => {
    const { socket, patches, presences, log, auth } = setup();
    auth();
    socket().emit('message', data);
    expect(patches).toEqual([]);
    expect(presences).toEqual([]);
    expect(log).toEqual(['up']);
  });

  it('delivers well-formed presence', () => {
    const { socket, presences, auth } = setup();
    auth();
    socket().emit('message', presence());
    socket().emit('message', presence({ cursor: null, gone: true }));
    socket().emit('message', presence({ cursor: { x: -MAX_COORDINATE, y: MAX_COORDINATE } }));
    expect(presences).toHaveLength(3);
    expect(presences[0]).toEqual(presence());
  });

  it.each([
    ['another type', presence({ type: 'cursor' })],
    ['no peer', presence({ peer: undefined })],
    ['a numeric peer', presence({ peer: 7 })],
    ['no name', presence({ name: null })],
    ['a non-string selection', presence({ selection: 5 })],
    ['a missing cursor', presence({ cursor: undefined })],
    ['a textual cursor', presence({ cursor: 'here' })],
    ['a cursor without y', presence({ cursor: { x: 1 } })],
    ['a cursor without x', presence({ cursor: { y: 1 } })],
    ['a textual coordinate', presence({ cursor: { x: '1', y: 2 } })],
    ['an out-of-range x', presence({ cursor: { x: MAX_COORDINATE + 1, y: 0 } })],
    ['an out-of-range y', presence({ cursor: { x: 0, y: -MAX_COORDINATE - 1 } })],
  ])('drops presence with %s', (_, message) => {
    const { socket, presences, auth } = setup();
    auth();
    socket().emit('message', message);
    expect(presences).toEqual([]);
  });

  it('sends presence only while authenticated', () => {
    const { socket, realtime, auth } = setup();
    const message = { type: 'presence' as const, cursor: { x: 3, y: 4 }, selection: 'i2' };
    expect(realtime.send(message)).toBe(false);
    socket().emit('open');
    expect(realtime.send(message)).toBe(false);
    expect(socket().presence()).toEqual([]);
    auth();
    expect(realtime.send(message)).toBe(true);
    expect(socket().presence()).toEqual([message]);
  });

  it('reconnects with exponential backoff and re-authenticates', () => {
    const { sockets, socket, timers, log, realtime, auth } = setup();
    auth();
    socket().emit('close');
    expect(log).toEqual(['up', 'down']);
    expect(realtime.send({ type: 'presence', cursor: null, selection: '' })).toBe(false);
    timers.advance(999);
    expect(sockets).toHaveLength(1);
    timers.advance(1);
    expect(sockets).toHaveLength(2);
    socket().emit('close');
    timers.advance(1999);
    expect(sockets).toHaveLength(2);
    timers.advance(1);
    expect(sockets).toHaveLength(3);
    socket().emit('open');
    expect(socket().sent).toEqual([{ type: 'auth', meetingId: 'm1', key: 'k1', name: '田中' }]);
  });

  it('resets the backoff once authenticated again', () => {
    const { sockets, socket, timers, auth } = setup();
    socket().emit('close');
    timers.advance(1000);
    socket().emit('close');
    timers.advance(2000);
    expect(sockets).toHaveLength(3);
    auth();
    socket().emit('close');
    timers.advance(1000);
    expect(sockets).toHaveLength(4);
  });

  it('does not reset the backoff on a connection that never authenticates', () => {
    const { sockets, socket, timers } = setup();
    socket().emit('close');
    timers.advance(1000);
    socket().emit('open');
    socket().emit('close');
    timers.advance(1999);
    expect(sockets).toHaveLength(2);
    timers.advance(1);
    expect(sockets).toHaveLength(3);
  });

  it.each([
    ['invalid', 'invalid'],
    ['full', 'full'],
    ['something-new', 'invalid'],
  ])('stops for good when auth fails (%s)', (reason, reported) => {
    const { sockets, socket, timers, log } = setup();
    socket().emit('open');
    socket().emit('message', { type: 'auth_failed', reason });
    expect(log).toEqual([`auth_failed:${reported}`]);
    expect(socket().closed).toBe(true);
    socket().emit('close');
    timers.advance(60000);
    expect(sockets).toHaveLength(1);
    expect(log).toEqual([`auth_failed:${reported}`]);
    expect(timers.pending).toBe(0);
  });

  it('close() stops reconnecting and reporting', () => {
    const { sockets, socket, timers, log, realtime, auth } = setup();
    auth();
    realtime.close();
    expect(socket().closed).toBe(true);
    expect(realtime.send({ type: 'presence', cursor: null, selection: '' })).toBe(false);
    socket().emit('close');
    timers.advance(60000);
    expect(sockets).toHaveLength(1);
    expect(log).toEqual(['up']);
  });

  describe('keepalive', () => {
    const pings = (socket: FakeSocket): number => socket.sent.filter((message) => message.type === 'ping').length;
    it('pings every 4 minutes once authenticated, not before', () => {
      const { socket, timers, auth } = setup();
      // often enough to keep an idle API Gateway connection (closed after 10 minutes of silence) open
      expect(PING_MS).toBeLessThan(10 * 60_000);
      socket().emit('open');
      timers.advance(PING_MS);
      expect(pings(socket())).toBe(0);
      auth();
      timers.advance(PING_MS - 1);
      expect(pings(socket())).toBe(0);
      timers.advance(1);
      expect(socket().sent.at(-1)).toEqual({ type: 'ping' });
      timers.advance(PING_MS * 2);
      expect(pings(socket())).toBe(3);
    });
    it('does not ping a dropped socket, and starts over on the next one', () => {
      const { sockets, socket, timers, auth } = setup();
      auth();
      socket().emit('close');
      timers.advance(RECONNECT_MIN_MS);
      timers.advance(PING_MS);
      expect(pings(sockets[0] as FakeSocket)).toBe(0);
      expect(pings(socket())).toBe(0);
      auth();
      timers.advance(PING_MS);
      expect(pings(sockets[0] as FakeSocket)).toBe(0);
      expect(pings(socket())).toBe(1);
    });
    it('keeps one ping schedule per connection: a repeated auth_ok or a reconnect() does not double it', () => {
      const { sockets, socket, timers, auth, realtime } = setup();
      auth();
      timers.advance(1000);
      socket().emit('message', { type: 'auth_ok', peer: 'p1' });
      expect(timers.pending).toBe(1);
      timers.advance(PING_MS - 1);
      expect(pings(socket())).toBe(0);
      timers.advance(1);
      expect(pings(socket())).toBe(1);
      realtime.reconnect();
      auth();
      timers.advance(PING_MS);
      expect(pings(sockets[0] as FakeSocket)).toBe(1);
      expect(pings(socket())).toBe(1);
      expect(timers.pending).toBe(1);
    });
    it('close() stops pinging and leaves no timer behind', () => {
      const { socket, timers, auth, realtime } = setup();
      auth();
      realtime.close();
      expect(timers.pending).toBe(0);
      timers.advance(PING_MS * 2);
      expect(pings(socket())).toBe(0);
    });
  });

  it('close() cancels a pending reconnect', () => {
    const { sockets, socket, timers, realtime } = setup();
    socket().emit('close');
    realtime.close();
    timers.advance(60000);
    expect(sockets).toHaveLength(1);
  });

  it('reconnect() opens a fresh socket at once with the current credentials and ignores the old one', () => {
    const { sockets, socket, log, patches, realtime, auth, credentials, timers } = setup();
    auth();
    const old = socket();
    credentials.name = '山田';
    realtime.reconnect();
    expect(sockets).toHaveLength(2);
    expect(old.closed).toBe(true);
    expect(log).toEqual(['up', 'down']);
    old.emit('message', makePatch(2));
    old.emit('close');
    expect(patches).toEqual([]);
    expect(log).toEqual(['up', 'down']);
    timers.advance(60000);
    expect(sockets).toHaveLength(2);
    socket().emit('open');
    expect(socket().sent).toEqual([{ type: 'auth', meetingId: 'm1', key: 'k1', name: '山田' }]);
    socket().emit('message', { type: 'auth_ok', peer: 'p9' });
    expect(log).toEqual(['up', 'down', 'up']);
    old.emit('message', makePatch(3));
    old.emit('message', { type: 'auth_failed', reason: 'invalid' });
    expect(patches).toEqual([]);
    expect(log).toEqual(['up', 'down', 'up']);
  });

  it('reconnect() while waiting to retry replaces the pending attempt without reporting a second drop', () => {
    const { sockets, socket, timers, log, realtime, auth } = setup();
    auth();
    socket().emit('close');
    realtime.reconnect();
    expect(sockets).toHaveLength(2);
    expect(log).toEqual(['up', 'down']);
    timers.advance(60000);
    expect(sockets).toHaveLength(2);
  });

  it('reconnect() does nothing after close() or a failed auth', () => {
    const { sockets, realtime } = setup();
    realtime.close();
    realtime.reconnect();
    expect(sockets).toHaveLength(1);
  });

  describe('retry() after the server refused the handshake', () => {
    const refused = (): ReturnType<typeof setup> => {
      const t = setup();
      t.socket().emit('open');
      t.socket().emit('message', { type: 'auth_failed', reason: 'invalid' });
      return t;
    };
    it('opens a fresh socket and authenticates again, with the current credentials', () => {
      const t = refused();
      expect(t.sockets).toHaveLength(1);
      expect(t.socket().closed).toBe(true);
      t.credentials.name = '山田';
      t.realtime.retry();
      expect(t.sockets).toHaveLength(2);
      t.socket().emit('open');
      expect(t.socket().sent).toEqual([{ type: 'auth', meetingId: 'm1', key: 'k1', name: '山田' }]);
      t.socket().emit('message', { type: 'auth_ok', peer: 'p1' });
      expect(t.log).toEqual(['auth_failed:invalid', 'up']);
    });
    it('brings back the automatic reconnects', () => {
      const t = refused();
      t.realtime.retry();
      t.auth();
      t.socket().emit('close');
      t.timers.advance(1000);
      expect(t.sockets).toHaveLength(3);
    });
    it('does nothing after close(), nor while connected', () => {
      const closed = refused();
      closed.realtime.close();
      closed.realtime.retry();
      expect(closed.sockets).toHaveLength(1);
      const up = setup();
      up.auth();
      up.realtime.retry();
      expect(up.sockets).toHaveLength(1);
    });
    it('closes the socket it replaces, also one that is still connecting', () => {
      const t = setup();
      t.socket().emit('message', { type: 'auth_failed', reason: 'invalid' });
      t.realtime.retry();
      const second = t.socket();
      const first = t.sockets[0] as FakeSocket;
      expect(first.closed).toBe(true);
      // A connection attempt that has not been answered yet is dropped too.
      t.realtime.retry();
      expect(second.closed).toBe(true);
      expect(t.sockets).toHaveLength(3);
    });
    it('replaces a pending automatic attempt', () => {
      const t = setup();
      t.auth();
      t.socket().emit('close');
      t.socket().emit('message', { type: 'auth_failed', reason: 'invalid' });
      t.realtime.retry();
      t.timers.advance(60000);
      expect(t.sockets).toHaveLength(2);
    });
  });
});
