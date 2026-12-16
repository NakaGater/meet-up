import { describe, expect, it } from 'vitest';
import { BACKOFF_JITTER, REFRESH_MAX_MS, REFRESH_MIN_MS, refreshBackoffMs } from './backoff.js';

describe('refreshBackoffMs', () => {
  it('doubles from one second up to the cap of thirty', () => {
    expect([REFRESH_MIN_MS, REFRESH_MAX_MS, BACKOFF_JITTER]).toEqual([1000, 30000, 0.25]);
    expect([0, 1, 2, 3, 4, 5, 6, 50, 5000].map((streak) => refreshBackoffMs(streak, () => 0))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
  });
  it('only ever lengthens a pause, by at most a quarter, and never beyond the cap', () => {
    expect(refreshBackoffMs(0, () => 0.5)).toBe(1125);
    expect(refreshBackoffMs(2, () => 1)).toBe(5000);
    expect(refreshBackoffMs(4, () => 0.999)).toBeGreaterThan(16000);
    expect(refreshBackoffMs(4, () => 1)).toBe(20000);
    expect(refreshBackoffMs(5, () => 1)).toBe(30000);
    expect(refreshBackoffMs(9, () => 1)).toBe(30000);
  });
});
