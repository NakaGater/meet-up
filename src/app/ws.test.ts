import { describe, expect, it } from 'vitest';
import { createMemoryWorld } from '../local/memory.js';
import { createApp } from './app.js';
import { defaultConfig } from './config.js';
import { wsConnect, wsDisconnect } from './ws.js';

async function setup() {
  const world = createMemoryWorld();
  const app = createApp(world, defaultConfig({ adminKey: 'admin' }));
  const created = await app.createMeetingManually('admin', {});
  return { ...world, app, meetingId: created.meetingId, viewKey: created.viewUrl.split('/').at(-1) };
}

describe('WebSocket lifecycle', () => {
  it('accepts a connection that presents a valid key and feeds it patches', async () => {
    const w = await setup();
    expect(await wsConnect(w.app, 'c1', { meetingId: w.meetingId, key: w.viewKey })).toEqual({ status: 200 });
    expect(await w.connections.listConnections(w.meetingId)).toEqual(['c1']);
  });

  it.each([
    ['a wrong key', (w: { meetingId: string }) => ({ meetingId: w.meetingId, key: 'wrong' })],
    ['no key', (w: { meetingId: string }) => ({ meetingId: w.meetingId })],
    ['an unknown meeting', (w: { viewKey?: string }) => ({ meetingId: 'ghost', key: w.viewKey })],
    ['no meeting id', (w: { viewKey?: string }) => ({ key: w.viewKey })],
  ])('refuses %s with 404', async (_name, query) => {
    const w = await setup();
    expect(await wsConnect(w.app, 'c1', query(w))).toEqual({ status: 404 });
    expect(await w.connections.listConnections(w.meetingId)).toEqual([]);
  });

  it('lets unexpected failures surface', async () => {
    const w = await setup();
    w.connections.addConnection = async () => {
      throw new Error('database down');
    };
    await expect(wsConnect(w.app, 'c1', { meetingId: w.meetingId, key: w.viewKey })).rejects.toThrow('database down');
  });

  it('forgets a connection on disconnect', async () => {
    const w = await setup();
    await wsConnect(w.app, 'c1', { meetingId: w.meetingId, key: w.viewKey });
    await wsDisconnect(w.app, 'c1');
    expect(await w.connections.listConnections(w.meetingId)).toEqual([]);
  });
});
