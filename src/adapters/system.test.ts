import { describe, expect, it } from 'vitest';
import { jsonLogger, randomIds, systemClock } from './system.js';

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
