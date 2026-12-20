// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { FakeTimers } from '../fakeBackend.kit.js';
import { createClock, createPlayer, type PlayerState, type Stage } from './player.js';
import type { DemoStep } from './script.js';

const SCRIPT: DemoStep[] = [
  { wait: 700, at: 4, caption: '始まりました', say: { speaker: '佐藤', text: '始めます。' } },
  { wait: 1100, at: 9, caption: '', ai: { ops: [{ op: 'add', kind: 'topic', text: '時期' }] }, show: 'i1' },
  { wait: 300, at: 30, caption: '確定しました', confirm: { editor: '佐藤', id: 'i2' }, presence: { name: '佐藤', selection: 'i2' } },
  { wait: 500, at: 40, caption: '', say: { speaker: '鈴木', text: 'はい。' } },
];

function setup(script: DemoStep[] = SCRIPT): { calls: unknown[][]; timers: FakeTimers; player: ReturnType<typeof createPlayer>; seen: PlayerState[] } {
  const calls: unknown[][] = [];
  const log = (name: string) => (...args: unknown[]) => void calls.push([name, ...args]);
  const stage: Stage = { say: log('say'), ai: log('ai'), human: log('human'), presence: log('presence'), at: log('at'), version: (id) => (id === 'i2' ? 7 : 0) };
  const timers = new FakeTimers();
  const player = createPlayer(script, stage, timers);
  const seen: PlayerState[] = [];
  player.subscribe(() => seen.push(player.getState()));
  return { calls, timers, player, seen };
}

describe('the demo player', () => {
  it('waits to be started, with nothing said and nothing played', () => {
    const { player, timers, calls } = setup();
    expect(player.getState()).toEqual({ status: 'idle', played: 0, total: 4, lines: [], caption: '', show: '' });
    timers.advance(60000);
    expect(calls).toEqual([]);
    expect(timers.pending).toBe(0);
  });
  it('plays each step after its own pause: the clock first, then what is said, the AI, the confirmation, the presence', () => {
    const { player, timers, calls, seen } = setup();
    player.play();
    expect(player.getState().status).toBe('playing');
    timers.advance(699);
    expect(calls).toEqual([]);
    timers.advance(1);
    expect(calls).toEqual([['at', 4], ['say', '佐藤', '始めます。']]);
    expect(player.getState()).toEqual({ status: 'playing', played: 1, total: 4, lines: [{ speaker: '佐藤', text: '始めます。' }], caption: '始まりました', show: '' });
    timers.advance(1099);
    expect(calls).toHaveLength(2);
    timers.advance(1);
    expect(calls.slice(2)).toEqual([['at', 9], ['ai', { ops: [{ op: 'add', kind: 'topic', text: '時期' }] }]]);
    // a step without a caption keeps the one before; the card it is about is named
    expect(player.getState()).toMatchObject({ played: 2, caption: '始まりました', show: 'i1', lines: [{ speaker: '佐藤', text: '始めます。' }] });
    timers.advance(300);
    expect(calls.slice(4)).toEqual([['at', 30], ['human', '佐藤', { op: 'confirm', id: 'i2', baseVersion: 7 }], ['presence', '佐藤', 'i2']]);
    expect(player.getState()).toMatchObject({ status: 'playing', played: 3, caption: '確定しました', show: '' });
    timers.advance(500);
    expect(player.getState()).toEqual({ status: 'done', played: 4, total: 4, lines: [{ speaker: '佐藤', text: '始めます。' }, { speaker: '鈴木', text: 'はい。' }], caption: '確定しました', show: '' });
    expect(timers.pending).toBe(0);
    // one notification for the start, one per step (after the stage has seen all of it)
    expect(seen.map((state) => [state.status, state.played])).toEqual([['playing', 0], ['playing', 1], ['playing', 2], ['playing', 3], ['done', 4]]);
  });
  it('holds before the next step when paused, and continues with that step\'s whole pause', () => {
    const { player, timers, calls } = setup();
    player.play();
    timers.advance(700);
    timers.advance(600);
    player.pause();
    expect(player.getState()).toMatchObject({ status: 'paused', played: 1 });
    timers.advance(60000);
    expect(calls).toHaveLength(2);
    expect(timers.pending).toBe(0);
    player.play();
    timers.advance(1099);
    expect(player.getState()).toMatchObject({ status: 'playing', played: 1 });
    timers.advance(1);
    expect(player.getState().played).toBe(2);
  });
  it('ignores play while playing, pause while not playing, and everything once it is done', () => {
    const { player, timers, seen } = setup();
    player.pause();
    expect(player.getState().status).toBe('idle');
    expect(seen).toEqual([]);
    player.play();
    player.play();
    expect(timers.pending).toBe(1);
    expect(seen).toHaveLength(1);
    timers.advance(2600);
    expect(player.getState().status).toBe('done');
    const notified = seen.length;
    player.play();
    player.pause();
    player.finish();
    expect(player.getState()).toMatchObject({ status: 'done', played: 4 });
    expect(seen).toHaveLength(notified);
    expect(timers.pending).toBe(0);
  });
  it('finishes at once: every remaining step is played in order and nothing is left waiting', () => {
    const { player, timers, calls, seen } = setup();
    player.play();
    timers.advance(700);
    player.finish();
    expect(player.getState()).toMatchObject({ status: 'done', played: 4, caption: '確定しました' });
    expect(calls.map(([name]) => name)).toEqual(['at', 'say', 'at', 'ai', 'at', 'human', 'presence', 'at', 'say']);
    expect(seen.at(-2)).toMatchObject({ status: 'playing', played: 3 });
    expect(timers.pending).toBe(0);
    timers.advance(60000);
    expect(calls).toHaveLength(9);
  });
  it('finishes from the start and from a pause, keeping its status until the last step', () => {
    const idle = setup();
    idle.player.finish();
    expect(idle.seen.map((state) => state.status)).toEqual(['idle', 'idle', 'idle', 'done']);
    const paused = setup();
    paused.player.play();
    paused.timers.advance(700);
    paused.player.pause();
    paused.player.finish();
    expect(paused.seen.slice(-3).map((state) => state.status)).toEqual(['paused', 'paused', 'done']);
  });
  it('stops telling a listener that unsubscribed', () => {
    const { player } = setup();
    let told = 0;
    const stop = player.subscribe(() => told++);
    player.play();
    stop();
    player.pause();
    expect(told).toBe(1);
  });
  it('has nothing to play for an empty story', () => {
    const { player, timers } = setup([]);
    expect(player.getState()).toMatchObject({ status: 'done', played: 0, total: 0 });
    player.play();
    player.finish();
    expect(timers.pending).toBe(0);
  });
});

describe('the meeting\'s clock', () => {
  it('starts at the real time and runs at the real pace', () => {
    let real = 1000;
    const clock = createClock(() => real);
    expect(clock.now()).toBe(1000);
    real = 1750;
    expect(clock.now()).toBe(1750);
  });
  it('is moved to a time of the meeting and runs on from there', () => {
    let real = 1000;
    const clock = createClock(() => real);
    real = 3000;
    clock.at(90);
    expect(clock.now()).toBe(91000);
    real = 3400;
    expect(clock.now()).toBe(91400);
    clock.at(60);
    expect(clock.now()).toBe(61000);
  });
});
