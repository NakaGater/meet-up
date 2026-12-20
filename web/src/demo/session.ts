/**
 * One run of the demo: a fresh in-page meeting, the player that tells its story, and the environment the real
 * board is given in place of the browser's (its requests go to the in-page meeting, its preferences and its
 * address stay in memory: nothing of the visitor's real boards is read or written).
 */
import type { Env } from '../env.js';
import { formatRoute, VIEWS } from '../route.js';
import type { Timers } from '../store.js';
import { createDemoBackend, DEMO_ID } from './backend.js';
import { createClock, createPlayer, type Player } from './player.js';
import { DEMO_SCRIPT, DEMO_TITLE, DEMO_VISITOR, type DemoStep } from './script.js';

/** What the demo needs from the page it runs in. */
export interface DemoHost {
  timers: Timers;
  /** The real clock in ms. */
  now(): number;
  clipboard: Env['clipboard'];
  frame?: Env['frame'];
  prefersDark(): boolean;
  isPhone(): boolean;
  /** The view the board opens in (`?view=` of the demo page); anything else: the device's default (outline on phones, map elsewhere). */
  view?: string | null;
}

export interface DemoSession {
  env: Env;
  player: Player;
}

export function createSession(host: DemoHost, script: readonly DemoStep[] = DEMO_SCRIPT): DemoSession {
  const clock = createClock(host.now);
  const backend = createDemoBackend(DEMO_TITLE, clock.now);
  const kept = new Map([['meetup.name', DEMO_VISITOR]]);
  const listeners = new Set<() => void>();
  let hash = formatRoute({ meetingId: DEMO_ID, key: DEMO_ID, view: VIEWS.find((view) => view === host.view) });
  const location = {
    href: '',
    get hash(): string {
      return hash;
    },
    set hash(next: string) {
      hash = next;
      listeners.forEach((listener) => listener());
    },
  };
  return {
    player: createPlayer(script, { ...backend, at: clock.at }, host.timers),
    env: {
      config: { apiBaseUrl: '', wsUrl: '' },
      fetch: backend.fetch,
      WebSocket: backend.WebSocket,
      timers: host.timers,
      storage: { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value) },
      clipboard: host.clipboard,
      location,
      now: clock.now,
      ...(host.frame ? { frame: host.frame } : {}),
      onHashChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      prefersDark: host.prefersDark,
      isPhone: host.isPhone,
    },
  };
}
