import { describe, expect, it } from 'vitest';
import type { PresenceMessage } from '../../src/core/types.js';
import { createPresenceStore, MAX_PEER_NAME, MAX_PEERS, type PresenceStore } from './presence.js';

const message = (peer: string, over: Partial<PresenceMessage> = {}): PresenceMessage => ({ type: 'presence', peer, name: `name-${peer}`, cursor: null, selection: '', ...over });
const names = (store: PresenceStore): string[] => store.getState().map((peer) => peer.peer);

describe('presence store', () => {
  it('starts empty and notifies a subscriber once per batch, until it unsubscribes', () => {
    const store = createPresenceStore();
    expect(store.getState()).toEqual([]);
    let heard = 0;
    const off = store.subscribe(() => heard++);
    store.apply([message('p1'), message('p2'), message('p3')], 1);
    expect(heard).toBe(1);
    store.apply([], 2);
    expect(heard).toBe(1);
    off();
    store.apply([message('p4')], 3);
    expect(heard).toBe(1);
  });

  it('adds peers, the latest message of a peer wins, and the longest silent come first', () => {
    const store = createPresenceStore();
    store.apply([message('p1'), message('p2', { cursor: { x: 1, y: 2 }, selection: 'i1' })], 10);
    store.apply([message('p1', { name: '改名', selection: 'i9' })], 30);
    expect(store.getState()).toEqual([
      { peer: 'p2', name: 'name-p2', cursor: { x: 1, y: 2 }, selection: 'i1', seenAt: 10 },
      { peer: 'p1', name: '改名', cursor: null, selection: 'i9', seenAt: 30 },
    ]);
  });

  it('reports the peers it had not heard of, and not those that came and went within the batch', () => {
    const store = createPresenceStore();
    expect(store.apply([message('p1'), message('p2'), message('p2', { gone: true })], 1)).toEqual(['p1']);
    expect(store.apply([message('p1', { cursor: { x: 1, y: 1 } }), message('p3')], 2)).toEqual(['p3']);
    expect(store.apply([message('p9', { gone: true })], 3)).toEqual([]);
  });

  it('forgets a peer that says it is gone', () => {
    const store = createPresenceStore();
    store.apply([message('p1'), message('p2')], 10);
    store.apply([message('p1', { gone: true })], 20);
    expect(names(store)).toEqual(['p2']);
  });

  it('expires the peers not heard from since the cut-off (one heard exactly at it stays)', () => {
    const store = createPresenceStore();
    store.apply([message('p1')], 10);
    store.apply([message('p2')], 20);
    store.apply([message('p3')], 30);
    let heard = 0;
    store.subscribe(() => heard++);
    store.expire(20);
    expect(names(store)).toEqual(['p2', 'p3']);
    expect(heard).toBe(1);
    store.expire(20);
    expect(heard).toBe(1);
  });

  it('clears everybody, and says nothing when there was nobody', () => {
    const store = createPresenceStore();
    let heard = 0;
    store.subscribe(() => heard++);
    store.clear();
    expect(heard).toBe(0);
    store.apply([message('p1')], 1);
    store.clear();
    expect(store.getState()).toEqual([]);
    expect(heard).toBe(2);
  });

  describe('is bounded: the server allows 50 connections per meeting', () => {
    const crowd = (n: number): PresenceMessage[] => Array.from({ length: n }, (_, i) => message(`p${i}`));
    it('ignores newcomers beyond the cap, keeps the known ones current, and makes room when one leaves', () => {
      const store = createPresenceStore();
      expect(MAX_PEERS).toBe(50);
      const fresh = store.apply(crowd(MAX_PEERS + 10), 1);
      expect(fresh).toHaveLength(MAX_PEERS);
      expect(store.getState()).toHaveLength(MAX_PEERS);
      expect(names(store)).not.toContain(`p${MAX_PEERS}`);
      store.apply([message('p0', { cursor: { x: 5, y: 5 } })], 2);
      expect(store.getState().find((peer) => peer.peer === 'p0')?.cursor).toEqual({ x: 5, y: 5 });
      expect(store.getState()).toHaveLength(MAX_PEERS);
      store.apply([message('p1', { gone: true }), message('late')], 3);
      expect(names(store)).toContain('late');
      expect(store.getState()).toHaveLength(MAX_PEERS);
    });
  });

  describe('treats everything from other clients as hostile', () => {
    const only = (over: Partial<PresenceMessage>) => {
      const store = createPresenceStore();
      store.apply([message('p1', over)], 1);
      return store.getState()[0];
    };
    it.each(['i1', 'i42', 'i999999999'])('keeps a selection that is a card id (%s)', (selection) => {
      expect(only({ selection })?.selection).toBe(selection);
    });
    it.each(['', 'o7', 'i0', 'i01', 'i1000000000', '__proto__', 'constructor', 'i1 ', ' i1', 'i1\n', '<img src=x onerror=alert(1)>', 'javascript:alert(1)', 'i1;i2', 'I1'])(
      'drops a selection that is not a card id (%j)',
      (selection) => {
        expect(only({ selection })?.selection).toBe('');
      },
    );
    it('keeps the rest of the message when the selection is dropped', () => {
      expect(only({ selection: 'zzz', cursor: { x: 3, y: 4 }, name: '佐藤' })).toEqual({ peer: 'p1', name: '佐藤', cursor: { x: 3, y: 4 }, selection: '', seenAt: 1 });
    });
    it('keeps a name that fits and cuts a longer one by code points', () => {
      const fits = 'あ'.repeat(MAX_PEER_NAME);
      expect(only({ name: fits })?.name).toBe(fits);
      expect(only({ name: `${fits}あ` })?.name).toBe(fits);
      expect([...(only({ name: '😀'.repeat(MAX_PEER_NAME + 5) })?.name as string)]).toHaveLength(MAX_PEER_NAME);
    });
    it('keeps markup in a name as plain text', () => {
      expect(only({ name: '<script>alert(1)</script>' })?.name).toBe('<script>alert(1)</script>');
    });
    it('treats peers called __proto__ and constructor as any other', () => {
      const store = createPresenceStore();
      store.apply([message('__proto__'), message('constructor')], 1);
      expect(names(store)).toEqual(['__proto__', 'constructor']);
    });
  });
});
