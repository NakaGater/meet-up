import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonLogger, memoizeAsync, randomIds, requireEnv, sleep, systemClock } from './system.js';

describe('systemClock', () => {
  it('reports the current time as an ISO-8601 UTC string', () => {
    const before = Date.now();
    const now = systemClock.now();
    expect(now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(now)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(now)).toBeLessThanOrEqual(Date.now());
  });
});

describe('randomIds', () => {
  it('produces distinct URL-safe ids with at least 128 bits of entropy', () => {
    const ids = Array.from({ length: 50 }, () => randomIds.randomId());
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(id.length * 6).toBeGreaterThanOrEqual(128);
    }
  });
});

describe('jsonLogger', () => {
  it('writes one JSON line per entry with level, message and data', () => {
    const lines: string[] = [];
    const log = jsonLogger((line) => lines.push(line));
    log.info('started', { meetingId: 'm1' });
    log.warn('slow');
    log.error('failed', { error: 'boom', attempt: 2 });
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { level: 'info', message: 'started', meetingId: 'm1' },
      { level: 'warn', message: 'slow' },
      { level: 'error', message: 'failed', error: 'boom', attempt: 2 },
    ]);
  });
});

describe('requireEnv', () => {
  it('returns the value of a set variable', () => {
    expect(requireEnv({ TABLE_NAME: 'tbl' }, 'TABLE_NAME')).toBe('tbl');
  });

  it.each([[{}], [{ TABLE_NAME: '' }]])('names the variable when it is missing or empty (%j)', (env) => {
    expect(() => requireEnv(env, 'TABLE_NAME')).toThrow('Missing required environment variable TABLE_NAME');
  });
});

describe('memoizeAsync', () => {
  it('creates the value once and shares it, also between concurrent callers', async () => {
    let created = 0;
    const get = memoizeAsync(async () => ({ n: ++created }));
    const [a, b] = await Promise.all([get(), get()]);
    expect(a).toBe(b);
    expect(await get()).toBe(a);
    expect(created).toBe(1);
  });

  it('reports a failed creation to its callers and tries again on the next call', async () => {
    let attempts = 0;
    const boom = new Error('ssm unavailable');
    const get = memoizeAsync(async () => {
      if (++attempts === 1) throw boom;
      return 'ready';
    });
    await expect(get()).rejects.toBe(boom);
    expect(await get()).toBe('ready');
    expect(await get()).toBe('ready');
    expect(attempts).toBe(2);
  });
});

describe('sleep', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves once the given time has passed, not before', async () => {
    vi.useFakeTimers();
    let done = false;
    const sleeping = sleep(250).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await sleeping;
    expect(done).toBe(true);
  });
});
