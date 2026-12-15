import type { FetchLike } from './api.js';
import type { Config } from './config.js';
import type { SocketCtor } from './realtime.js';
import type { Timers } from './store.js';

/** Everything the app needs from the browser, injected so the app can run against fakes. */
export interface Env {
  config: Config;
  fetch: FetchLike;
  WebSocket: SocketCtor;
  timers: Timers;
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  clipboard: { writeText(text: string): Promise<void> };
  location: { hash: string; href: string };
}
