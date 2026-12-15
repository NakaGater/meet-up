import { describe, expect, it } from 'vitest';
import type { BoardPatch } from '../../src/core/types.js';
import { FakeTimers, makeItem, makePatch, socketRecorder } from './harness.test.kit.js';
import { connectRealtime } from './realtime.js';

function start() {
  const timers = new FakeTimers();
  const { sockets, Ctor } = socketRecorder();
  const patches: BoardPatch[] = [];
  const statuses: boolean[] = [];
  const connection = connectRealtime({
    url: 'wss://ws.example/?meetingId=m1&key=k1',
    WebSocket: Ctor,
    timers,
    onPatch: (patch) => patches.push(patch),
    onStatus: (connected) => statuses.push(connected),
  });
  const latest = () => sockets[sockets.length - 1]!;
  return { timers, sockets, patches, statuses, connection, latest };
}

describe('connectRealtime', () => {
  it('opens a socket to the given url and reports when it is connected', () => {
    const rt = start();
    expect(rt.sockets.map((s) => s.url)).toEqual(['wss://ws.example/?meetingId=m1&key=k1']);
    expect(rt.statuses).toEqual([]);

    rt.latest().emit('open');
    expect(rt.statuses).toEqual([true]);
  });

  it('delivers pushed patches', () => {
    const rt = start();
    const patch = makePatch(2, [makeItem({ id: 'i1' })]);
    rt.latest().emit('message', JSON.stringify(patch));
    expect(rt.patches).toEqual([patch]);
  });

  it('ignores messages that are not board patches', () => {
    const rt = start();
    rt.latest().emit('message', 'not json');
    rt.latest().emit('message', 'null');
    rt.latest().emit('message', JSON.stringify({ type: 'pong' }));
    rt.latest().emit('message', JSON.stringify({ message: 'Internal server error' }));
    expect(rt.patches).toEqual([]);
  });

  it('reports the drop and reconnects after one second', () => {
    const rt = start();
    rt.latest().emit('open');
    rt.latest().emit('close');
    expect(rt.statuses).toEqual([true, false]);

    rt.timers.advance(999);
    expect(rt.sockets).toHaveLength(1);
    rt.timers.advance(1);
    expect(rt.sockets).toHaveLength(2);
    expect(rt.latest().url).toBe('wss://ws.example/?meetingId=m1&key=k1');

    rt.latest().emit('open');
    expect(rt.statuses).toEqual([true, false, true]);
    rt.latest().emit('message', JSON.stringify(makePatch(3)));
    expect(rt.patches).toHaveLength(1);
  });

  it('backs off exponentially up to 15 seconds while reconnecting keeps failing', () => {
    const rt = start();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const before = rt.sockets.length;
      rt.latest().emit('close');
      let waited = 0;
      while (rt.sockets.length === before) {
        rt.timers.advance(500);
        waited += 500;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });

  it('starts the backoff over after a successful connection', () => {
    const rt = start();
    rt.latest().emit('close');
    rt.timers.advance(1000);
    rt.latest().emit('close');
    rt.timers.advance(2000);
    expect(rt.sockets).toHaveLength(3);

    rt.latest().emit('open');
    rt.latest().emit('close');
    rt.timers.advance(1000);
    expect(rt.sockets).toHaveLength(4);
  });

  it('closes the socket and stays closed', () => {
    const rt = start();
    rt.latest().emit('open');
    rt.connection.close();
    expect(rt.latest().closed).toBe(true);

    rt.latest().emit('close');
    rt.timers.advance(60000);
    expect(rt.sockets).toHaveLength(1);
    expect(rt.statuses).toEqual([true]);
  });

  it('cancels a pending reconnect when closed', () => {
    const rt = start();
    rt.latest().emit('close');
    rt.connection.close();
    rt.timers.advance(60000);
    expect(rt.sockets).toHaveLength(1);
    expect(rt.timers.pending).toBe(0);
  });
});
