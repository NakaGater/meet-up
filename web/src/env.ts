import type { FetchLike } from './api.js';
import type { Config } from './config.js';
import type { StorageLike } from './prefs.js';
import type { Frame } from './frame.js';
import type { SocketCtor } from './realtime.js';
import type { Timers } from './store.js';

/** Everything the app needs from the browser, injected so the app can run against fakes. */
export interface Env {
  config: Config;
  fetch: FetchLike;
  WebSocket: SocketCtor;
  timers: Timers;
  storage: StorageLike;
  clipboard: { writeText(text: string): Promise<void> };
  /** The languages the person reads, most wanted first. Absent: the page is in Japanese and offers no switch. */
  languages?: () => readonly string[];
  /** `hash` is read and assigned; assigning navigates (and `onHashChange` listeners hear about it). */
  location: { hash: string; href: string };
  /** Local clock in ms. */
  now(): number;
  /** Once at the next animation frame (or soon after in a hidden tab): incoming messages are committed together. Absent = at once. */
  frame?: Frame;
  /** Random number in [0, 1) for backoff jitter (default Math.random). */
  random?: () => number;
  onHashChange(listener: () => void): () => void;
  /** The operating system asks for a dark colour scheme. */
  prefersDark(): boolean;
  /** Phone-sized screen: the outline is the default view. */
  isPhone(): boolean;
}
