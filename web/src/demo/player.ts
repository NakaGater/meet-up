/**
 * Plays the demo meeting step by step on a stage (the in-page backend): each step after its pause, until the
 * end; it can be paused, continued and finished at once. It only ever moves forward: to start again, a new
 * player is made on a new stage.
 */
import type { AiResult, HumanOp } from '../../../src/core/types.js';
import type { OneShotTimers } from '../realtime.js';
import type { DemoStep } from './script.js';

export interface Stage {
  say(speaker: string, text: string): void;
  ai(result: AiResult): void;
  human(editor: string, op: HumanOp): unknown;
  presence(name: string, selection: string): void;
  version(id: string): number;
  /** The meeting's clock is set to this many seconds after its start. */
  at(seconds: number): void;
}

export interface DemoLine {
  speaker: string;
  text: string;
}

export interface PlayerState {
  /** 'idle': not started; 'done': every step has been played. */
  status: 'idle' | 'playing' | 'paused' | 'done';
  /** Steps played so far. */
  played: number;
  total: number;
  /** What has been said so far. */
  lines: DemoLine[];
  caption: string;
  /** The card the latest step is about ('' = none): the demo brings it into view. */
  show: string;
}

export interface Player {
  getState(): PlayerState;
  subscribe(listener: () => void): () => void;
  /** Starts or continues; nothing once it is done. */
  play(): void;
  /** Holds before the next step; nothing unless it is playing. */
  pause(): void;
  /** Plays every remaining step at once. */
  finish(): void;
}

export function createPlayer(script: readonly DemoStep[], stage: Stage, timers: OneShotTimers): Player {
  let state: PlayerState = { status: script.length === 0 ? 'done' : 'idle', played: 0, total: script.length, lines: [], caption: '', show: '' };
  const listeners = new Set<() => void>();
  let timer: unknown;

  const set = (next: Partial<PlayerState>): void => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  };
  /** Plays the next step; the state changes once, after the stage has seen all of it. */
  const step = (status: PlayerState['status']): void => {
    const { at, caption, say, ai, confirm, presence, show } = script[state.played] as DemoStep;
    stage.at(at);
    if (say) stage.say(say.speaker, say.text);
    if (ai) stage.ai(ai);
    if (confirm) stage.human(confirm.editor, { op: 'confirm', id: confirm.id, baseVersion: stage.version(confirm.id) });
    if (presence) stage.presence(presence.name, presence.selection);
    const played = state.played + 1;
    set({ status: played === script.length ? 'done' : status, played, lines: say ? [...state.lines, say] : state.lines, caption: caption || state.caption, show: show ?? '' });
  };
  const schedule = (): void => {
    timer = timers.setTimeout(() => {
      step('playing');
      if (state.status === 'playing') schedule();
    }, (script[state.played] as DemoStep).wait);
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    play() {
      if (state.status !== 'idle' && state.status !== 'paused') return;
      set({ status: 'playing' });
      schedule();
    },
    pause() {
      if (state.status !== 'playing') return;
      timers.clearTimeout(timer);
      set({ status: 'paused' });
    },
    finish() {
      timers.clearTimeout(timer);
      while (state.status !== 'done') step(state.status);
    },
  };
}

export interface DemoClock {
  now(): number;
  /** The meeting's time becomes `seconds` after its start, and runs on from there at the real pace. */
  at(seconds: number): void;
}

/** The meeting's clock: the demo tells a few minutes of a meeting in half a minute, so its clock is moved along with the story. */
export function createClock(real: () => number): DemoClock {
  const start = real();
  let offset = 0;
  let since = start;
  return {
    now: () => start + offset + (real() - since),
    at(seconds) {
      offset = seconds * 1000;
      since = real();
    },
  };
}
