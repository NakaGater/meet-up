import { describe, expect, it } from 'vitest';
import { makeItem, T0 } from './fakeBackend.kit.js';
import { clockAt, formatClock, formatDate, formatDateTime, isOverTime, topicSeconds } from './time.js';

describe('formatClock', () => {
  it.each([
    [0, '0:00'],
    [9, '0:09'],
    [65, '1:05'],
    [600, '10:00'],
    [3725, '62:05'],
    [59.9, '0:59'],
    [-5, '0:00'],
    [Number.NaN, '0:00'],
  ])('%s seconds → %s', (seconds, text) => {
    expect(formatClock(seconds)).toBe(text);
  });
});

describe('clockAt', () => {
  it('is the time since the start of the meeting', () => {
    expect(clockAt(T0, '2026-12-15T00:12:34.000Z')).toBe('12:34');
  });
  it('is 0:00 before the start and for unparsable times', () => {
    expect(clockAt(T0, '2026-12-14T23:00:00.000Z')).toBe('0:00');
    expect(clockAt(T0, '')).toBe('0:00');
  });
});

describe('formatDate', () => {
  it('formats month, day and weekday in the local time zone', () => {
    expect(formatDate(new Date(2026, 10, 5, 12).toISOString())).toBe('11月5日（木）');
    expect(formatDate(new Date(2026, 0, 4, 12).toISOString())).toBe('1月4日（日）');
    expect(formatDate(new Date(2026, 11, 19, 12).toISOString())).toBe('12月19日（土）');
  });
  it('is empty for an unparsable time', () => {
    expect(formatDate('')).toBe('');
    expect(formatDate('nonsense')).toBe('');
  });
});

describe('topic time', () => {
  const now = '2026-12-15T00:10:00.000Z';
  it('adds the running stretch to the accumulated seconds', () => {
    const topic = makeItem({ id: 't1', kind: 'topic', activeSeconds: 100, activeSince: '2026-12-15T00:09:00.000Z' });
    expect(topicSeconds(topic, now)).toBe(160);
  });
  it('is just the accumulated seconds for a topic that is not active', () => {
    expect(topicSeconds(makeItem({ id: 't1', kind: 'topic', activeSeconds: 100 }), now)).toBe(100);
  });
  it('is over time only past the planned minutes of a time-boxed topic', () => {
    const topic = (activeSeconds: number, plannedMinutes: number) => makeItem({ id: 't1', kind: 'topic', activeSeconds, plannedMinutes });
    expect(isOverTime(topic(601, 10), now)).toBe(true);
    expect(isOverTime(topic(600, 10), now)).toBe(false);
    expect(isOverTime(topic(5000, 0), now)).toBe(false);
  });
});

describe('formatDateTime', () => {
  it('writes the date and the clock time in the device time zone, minutes padded and hours not', () => {
    expect(formatDateTime(new Date(2026, 10, 5, 9, 5).toISOString())).toBe('11月5日（木） 9:05');
    expect(formatDateTime(new Date(2026, 10, 5, 23, 40).toISOString())).toBe('11月5日（木） 23:40');
    expect(formatDateTime(new Date(2026, 10, 5, 0, 0).toISOString())).toBe('11月5日（木） 0:00');
  });
  it('is empty for what is not a time', () => {
    expect(formatDateTime('')).toBe('');
    expect(formatDateTime('soon')).toBe('');
  });
});
