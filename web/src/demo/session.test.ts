// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { FakeTimers } from '../fakeBackend.kit.js';
import type { BoardSnapshot } from '../../../src/core/types.js';
import { createSession, demoLang, type DemoHost } from './session.js';
import type { DemoStep } from './script.js';

const STORY: DemoStep[] = [
  { wait: 100, at: 90, caption: '議題', say: { speaker: '佐藤', text: '始めます。' }, ai: { ops: [{ op: 'add', kind: 'topic', text: '時期', evidence: ['s1'] }] } },
  { wait: 100, at: 120, caption: '', presence: { name: '佐藤', selection: 'i1' } },
];

function host(over: Partial<Omit<DemoHost, 'timers'>> = {}): DemoHost & { timers: FakeTimers; real: { ms: number } } {
  const real = { ms: 5000 };
  return { timers: new FakeTimers(), now: () => real.ms, clipboard: { writeText: async () => {} }, prefersDark: () => true, isPhone: () => true, real, ...over };
}
const snapshot = async (session: ReturnType<typeof createSession>): Promise<BoardSnapshot> =>
  (await (await session.env.fetch('/api/meetings/demo', { method: 'GET', headers: {} })).json()) as BoardSnapshot;

describe('a run of the demo', () => {
  it('opens the demo meeting in the view asked for, and in the device\'s own when none or an unknown one is', () => {
    expect(createSession(host({ view: 'focus' }), STORY).env.location.hash).toBe('#/m/demo/demo/focus');
    expect(createSession(host({ view: 'outline' }), STORY).env.location.hash).toBe('#/m/demo/demo/outline');
    expect(createSession(host({ view: 'grid' }), STORY).env.location.hash).toBe('#/m/demo/demo');
    expect(createSession(host({ view: null }), STORY).env.location.hash).toBe('#/m/demo/demo');
    expect(createSession(host(), STORY).env.location.hash).toBe('#/m/demo/demo');
  });
  it('keeps the address in memory and tells the board when it changes, until the board stops listening', () => {
    const { env } = createSession(host(), STORY);
    const heard: string[] = [];
    const stop = env.onHashChange(() => heard.push(env.location.hash));
    env.onHashChange(() => heard.push('second'));
    env.location.hash = '#/m/demo/demo/map';
    expect(heard).toEqual(['#/m/demo/demo/map', 'second']);
    stop();
    env.location.hash = '#/m/demo/demo/outline';
    expect(heard).toEqual(['#/m/demo/demo/map', 'second', 'second']);
    expect(env.location.href).toBe('');
  });
  it('signs the visitor in under the demo\'s name and keeps their preferences in memory only', () => {
    const { env } = createSession(host(), STORY);
    expect(env.storage.getItem('meetup.name')).toBe('あなた');
    expect(env.storage.getItem('meetup.theme')).toBeNull();
    env.storage.setItem('meetup.theme', 'dark');
    expect(env.storage.getItem('meetup.theme')).toBe('dark');
    // another run starts clean
    expect(createSession(host(), STORY).env.storage.getItem('meetup.theme')).toBeNull();
  });
  it('gives the board the page\'s timers, clipboard, colour scheme and screen size, and its frame scheduler only when there is one', () => {
    const frame = (run: () => void): void => run();
    const page = host({ frame });
    const { env } = createSession(page, STORY);
    expect(env.timers).toBe(page.timers);
    expect(env.clipboard).toBe(page.clipboard);
    expect(env.frame).toBe(frame);
    expect(env.prefersDark()).toBe(true);
    expect(env.isPhone()).toBe(true);
    expect(env.config).toEqual({ apiBaseUrl: '', wsUrl: '' });
    expect('frame' in createSession(host(), STORY).env).toBe(false);
  });
  it('plays its story on a meeting of its own, on the meeting\'s clock', async () => {
    const page = host();
    const session = createSession(page, STORY);
    expect(session.env.now()).toBe(5000);
    expect(await snapshot(session)).toMatchObject({ meeting: { id: 'demo', title: 'リリース判定', createdAt: new Date(5000).toISOString() }, items: [] });
    session.player.play();
    page.real.ms = 5100;
    page.timers.advance(100);
    // the story says the meeting is 90 s old
    expect(session.env.now()).toBe(5000 + 90000);
    expect((await snapshot(session)).items).toMatchObject([{ id: 'i1', text: '時期', createdAt: new Date(95000).toISOString() }]);
    const received: unknown[] = [];
    const socket = new session.env.WebSocket('');
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth' })));
    socket.addEventListener('message', (event) => received.push(JSON.parse(event.data as string)));
    await Promise.resolve();
    page.timers.advance(100);
    expect(received).toEqual([{ type: 'auth_ok', peer: 'you' }, { type: 'presence', peer: 'peer-佐藤', name: '佐藤', cursor: null, selection: 'i1' }]);
    expect(session.player.getState().status).toBe('done');
    // another run is another meeting
    expect((await snapshot(createSession(page, STORY))).items).toEqual([]);
  });
  it('plays the landing page\'s story when given no other', () => {
    const session = createSession(host());
    expect(session.player.getState().total).toBeGreaterThan(10);
  });
});

describe('the language of the demo', () => {
  const storage = (stored: string | null) => ({ getItem: () => stored, setItem: () => {} });
  it('is the one the framing page names, whatever is stored or asked by the browser', () => {
    expect(demoLang('en', storage('ja'), ['ja'])).toBe('en');
    expect(demoLang('ja', storage('en'), ['en-US'])).toBe('ja');
  });
  it('is otherwise decided as on the board; any other word is ignored', () => {
    for (const asked of [null, '', 'EN', 'fr', 'en ']) {
      expect(demoLang(asked, storage(null), ['en-US']), String(asked)).toBe('en');
      expect(demoLang(asked, storage(null), ['ja']), String(asked)).toBe('ja');
      expect(demoLang(asked, storage('en'), ['ja']), String(asked)).toBe('en');
      expect(demoLang(asked, storage(null), []), String(asked)).toBe('ja');
    }
  });
});
