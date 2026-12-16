/**
 * Dev fixture harness (never part of the production bundle): the real <App> over the in-memory backend with a
 * sample meeting. Query: ?s=empty|ended|paused|notfound|noname  &theme=dark|light  &phone=1
 */
import { render } from 'preact';
import { App } from '../src/components/App.js';
import { MapView } from '../src/components/map/MapView.js';
import { createFakeBackend, makeSnapshot } from '../src/fakeBackend.kit.js';
import { fixture, START } from './fixture.js';

const query = new URLSearchParams(location.search);
const scenario = query.get('s') ?? '';
const offset = START + 19 * 60000 - Date.now();
const now = (): number => Date.now() + offset;
const data = fixture(now());
const snapshot = scenario === 'empty' ? makeSnapshot([], { id: 'demo', title: '新しい会議', createdAt: new Date(now() - 5000).toISOString() }) : data.snapshot;
if (scenario === 'ended') Object.assign(snapshot.meeting, { status: 'ended', endedAt: new Date(now()).toISOString() });
if (scenario === 'paused') snapshot.meeting.aiPaused = 'budget';
const backend = createFakeBackend(snapshot, now);
if (scenario !== 'empty') {
  backend.events = data.events;
  backend.transcript = data.transcript;
}
if (scenario === 'notfound') backend.fail.snapshot = 404;
if (scenario !== 'noname') localStorage.setItem('meetup.name', '田中');
else localStorage.removeItem('meetup.name');
if (query.get('theme')) localStorage.setItem('meetup.theme', query.get('theme') as string);
if (!location.hash) location.hash = '#/m/demo/k1';
Object.assign(window, { backend });

render(
  <App
    MapView={MapView}
    env={{
      config: { apiBaseUrl: '', wsUrl: 'wss://dev.invalid/ws' },
      fetch: (url, init) => backend.fetch(url, init),
      WebSocket: backend.WebSocket,
      timers: window,
      storage: localStorage,
      clipboard: { writeText: async (text) => navigator.clipboard.writeText(text) },
      location,
      now,
      onHashChange: (listener) => {
        window.addEventListener('hashchange', listener);
        return () => window.removeEventListener('hashchange', listener);
      },
      prefersDark: () => matchMedia('(prefers-color-scheme: dark)').matches,
      isPhone: () => matchMedia('(max-width: 720px)').matches,
    }}
  />,
  document.getElementById('app') as HTMLElement,
);
setTimeout(() => {
  backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '' });
  backend.push({ type: 'presence', peer: 'p3', name: '鈴木', cursor: null, selection: '' });
}, 300);
