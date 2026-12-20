import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLAN,
  InvalidAdvanceError,
  PLANS,
  PLAN_IDS,
  PLAN_PRICES_YEN,
  PLAN_PRICE_NOTE,
  USAGE_LIMIT_NOTICE,
  USAGE_TIME_ZONE,
  USAGE_UTC_OFFSET_MINUTES,
  checkAdvance,
  isPlanId,
  meteredSpan,
  periodEnd,
  stopReason,
  totalSeconds,
  usageDay,
  usagePeriod,
  usageView,
  usageWarning,
} from './plans.js';
import type { UsageNow } from './plans.js';

const HOUR = 3600;

describe('the plans', () => {
  it('are these four, with these limits; an account starts on the free one', () => {
    expect(PLAN_IDS).toEqual(['free', 'personal', 'team', 'business']);
    expect(PLANS).toEqual({
      free: { monthlyMeetings: 5, meetingSeconds: 60 * 60, liveMeetings: 2, pooled: true },
      personal: { monthlySeconds: 10 * HOUR },
      team: { monthlySeconds: 40 * HOUR },
      business: { monthlySeconds: 150 * HOUR },
    });
    expect(DEFAULT_PLAN).toBe('free');
  });

  it('knows a plan by its exact name and nothing else', () => {
    expect(PLAN_IDS.every(isPlanId)).toBe(true);
    for (const value of ['', 'Free', 'free ', 'enterprise', 'toString', 'constructor', undefined, null, 0, ['free'], { plan: 'free' }]) expect(isPlanId(value)).toBe(false);
  });

  it('words the notice of a reached limit', () => {
    expect(USAGE_LIMIT_NOTICE).toBe('このアカウントの今月の利用上限に達したため、AI による整理を停止しました');
  });
});

describe('the usage period: a calendar month in Tokyo', () => {
  it('is counted in Asia/Tokyo, nine hours ahead of UTC all year', () => {
    expect(USAGE_TIME_ZONE).toBe('Asia/Tokyo');
    expect(USAGE_UTC_OFFSET_MINUTES).toBe(540);
    // The constants agree with the zone itself, in winter and in summer.
    for (const iso of ['2026-01-15T12:00:00.000Z', '2026-07-15T12:00:00.000Z']) {
      const local = new Intl.DateTimeFormat('en-GB', { timeZone: USAGE_TIME_ZONE, hour: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
      expect(Number(local)).toBe(12 + USAGE_UTC_OFFSET_MINUTES / 60);
    }
  });

  it.each([
    ['2026-01-31T14:59:59.999Z', '2026-01'],
    ['2026-01-31T15:00:00.000Z', '2026-02'],
    ['2026-02-28T14:59:59.999Z', '2026-02'],
    ['2026-02-28T15:00:00.000Z', '2026-03'],
    ['2026-12-31T14:59:59.999Z', '2026-12'],
    ['2026-12-31T15:00:00.000Z', '2027-01'],
    ['2028-02-28T15:00:00.000Z', '2028-02'],
    ['2028-02-29T15:00:00.000Z', '2028-03'],
    ['2026-06-15T00:00:00.000Z', '2026-06'],
  ])('%s lies in %s', (iso, period) => {
    expect(usagePeriod(iso)).toBe(period);
  });

  it.each([
    ['2026-01-01T14:59:59.999Z', '2026-01-01'],
    ['2026-01-01T15:00:00.000Z', '2026-01-02'],
    ['2026-12-31T15:00:00.000Z', '2027-01-01'],
  ])('%s lies in the day %s', (iso, day) => {
    expect(usageDay(iso)).toBe(day);
  });

  it.each([
    ['2026-01', '2026-01-31T15:00:00.000Z'],
    ['2026-02', '2026-02-28T15:00:00.000Z'],
    ['2028-02', '2028-02-29T15:00:00.000Z'],
    ['2026-11', '2026-11-30T15:00:00.000Z'],
    ['2026-12', '2026-12-31T15:00:00.000Z'],
  ])('%s ends at %s, the first instant of the next one', (period, end) => {
    expect(periodEnd(period)).toBe(end);
    expect(usagePeriod(end)).not.toBe(period);
    expect(usagePeriod(new Date(Date.parse(end) - 1).toISOString())).toBe(period);
  });
});

describe('meteredSpan: the seconds one stored result counts', () => {
  const T = '2026-01-01T00:00:00.000Z';
  const later = (seconds: number): string => new Date(Date.parse(T) + seconds * 1000).toISOString();

  it('is the time since the result before, in whole seconds', () => {
    expect(meteredSpan({ now: later(75), meteredAt: T, createdAt: '2020-01-01T00:00:00.000Z' }, 300)).toBe(75);
    expect(meteredSpan({ now: later(1), meteredAt: T, createdAt: T }, 300)).toBe(1);
    expect(meteredSpan({ now: later(10.4), meteredAt: T, createdAt: T }, 300)).toBe(10);
    expect(meteredSpan({ now: later(10.5), meteredAt: T, createdAt: T }, 300)).toBe(11);
  });

  it('is the time since the board was created for the first result', () => {
    expect(meteredSpan({ now: later(42), meteredAt: '', createdAt: T }, 300)).toBe(42);
  });

  it('is never more than the longest gap', () => {
    expect(meteredSpan({ now: later(299), meteredAt: T, createdAt: T }, 300)).toBe(299);
    expect(meteredSpan({ now: later(300), meteredAt: T, createdAt: T }, 300)).toBe(300);
    expect(meteredSpan({ now: later(301), meteredAt: T, createdAt: T }, 300)).toBe(300);
    expect(meteredSpan({ now: later(86_400), meteredAt: '', createdAt: T }, 300)).toBe(300);
    expect(meteredSpan({ now: later(86_400), meteredAt: T, createdAt: T }, 660)).toBe(660);
  });

  it('is never negative, and nothing for a time it cannot read', () => {
    expect(meteredSpan({ now: T, meteredAt: T, createdAt: T }, 300)).toBe(0);
    expect(meteredSpan({ now: T, meteredAt: later(60), createdAt: T }, 300)).toBe(0);
    expect(meteredSpan({ now: later(0.4), meteredAt: T, createdAt: T }, 300)).toBe(0);
    expect(meteredSpan({ now: 'soon', meteredAt: T, createdAt: T }, 300)).toBe(0);
    expect(meteredSpan({ now: later(60), meteredAt: 'then', createdAt: T }, 300)).toBe(0);
    expect(meteredSpan({ now: later(60), meteredAt: '', createdAt: '' }, 300)).toBe(0);
  });
});

describe('totalSeconds', () => {
  it('adds up the periods a meeting ran in', () => {
    expect(totalSeconds({})).toBe(0);
    expect(totalSeconds({ '2026-01': 599 })).toBe(599);
    expect(totalSeconds({ '2026-01': 599, '2026-02': 1 })).toBe(600);
  });
});

describe('stopReason: when the AI must stop', () => {
  const idle: UsageNow = { ordinal: 1, meetingSeconds: 0, usedSeconds: 0, systemSeconds: 0 };

  it('does not stop a meeting that is within everything', () => {
    for (const plan of PLAN_IDS) expect(stopReason(PLANS[plan], 0, 0, idle)).toBe('');
    expect(stopReason(PLANS.free, 0, 100, { ordinal: 5, meetingSeconds: 3599, usedSeconds: 999_999_999, systemSeconds: 99 })).toBe('');
    expect(stopReason(PLANS.personal, 0, 100, { ordinal: 999, meetingSeconds: 999_999, usedSeconds: 10 * HOUR - 1, systemSeconds: 99 })).toBe('');
    // An uncounted meeting (0) is not beyond any number of meetings.
    expect(stopReason(PLANS.free, 0, 0, { ...idle, ordinal: 0 })).toBe('');
  });

  it('free: stops the meetings after the fifth of the month', () => {
    expect(stopReason(PLANS.free, 0, 0, { ...idle, ordinal: 5 })).toBe('');
    expect(stopReason(PLANS.free, 0, 0, { ...idle, ordinal: 6 })).toBe('meetings');
  });

  it('free: stops a meeting at 60 minutes of its own', () => {
    expect(stopReason(PLANS.free, 0, 0, { ...idle, meetingSeconds: 3599 })).toBe('');
    expect(stopReason(PLANS.free, 0, 0, { ...idle, meetingSeconds: 3600 })).toBe('meeting_time');
    expect(stopReason(PLANS.free, 0, 0, { ...idle, meetingSeconds: 3601 })).toBe('meeting_time');
  });

  it.each([
    ['personal', 10],
    ['team', 40],
    ['business', 150],
  ] as const)('%s: stops the account at %i hours a month', (plan, hours) => {
    expect(stopReason(PLANS[plan], 0, 0, { ...idle, usedSeconds: hours * HOUR - 1 })).toBe('');
    expect(stopReason(PLANS[plan], 0, 0, { ...idle, usedSeconds: hours * HOUR })).toBe('month');
    expect(stopReason(PLANS[plan], 0, 0, { ...idle, usedSeconds: hours * HOUR + 1 })).toBe('month');
  });

  it('adds the extra allowance to the monthly limit, and to nothing else', () => {
    expect(stopReason(PLANS.personal, 2 * HOUR, 0, { ...idle, usedSeconds: 12 * HOUR - 1 })).toBe('');
    expect(stopReason(PLANS.personal, 2 * HOUR, 0, { ...idle, usedSeconds: 12 * HOUR })).toBe('month');
    expect(stopReason(PLANS.free, 2 * HOUR, 0, { ...idle, meetingSeconds: 3600 })).toBe('meeting_time');
    expect(stopReason(PLANS.free, 2 * HOUR, 0, { ...idle, ordinal: 6 })).toBe('meetings');
  });

  it("stops the free plan at the operator's pool, when there is one, and no paid plan ever", () => {
    expect(stopReason(PLANS.free, 0, 100, { ...idle, systemSeconds: 99 })).toBe('');
    expect(stopReason(PLANS.free, 0, 100, { ...idle, systemSeconds: 100 })).toBe('system');
    expect(stopReason(PLANS.free, 0, 100, { ...idle, systemSeconds: 101 })).toBe('system');
    for (const plan of ['personal', 'team', 'business'] as const) expect(stopReason(PLANS[plan], 0, 100, { ...idle, systemSeconds: 999_999_999 })).toBe('');
    // No pool (0): no total stops anybody; not even none at all.
    expect(stopReason(PLANS.free, 0, 0, { ...idle, systemSeconds: 0 })).toBe('');
    expect(stopReason(PLANS.free, 0, 0, { ...idle, systemSeconds: 999_999_999 })).toBe('');
  });

  it("names the account's own limit before the system's", () => {
    const all: UsageNow = { ordinal: 6, meetingSeconds: 3600, usedSeconds: 10 * HOUR, systemSeconds: 100 };
    expect(stopReason(PLANS.free, 0, 100, all)).toBe('meetings');
    expect(stopReason(PLANS.free, 0, 100, { ...all, ordinal: 5 })).toBe('meeting_time');
    expect(stopReason(PLANS.personal, 0, 100, all)).toBe('month');
    expect(stopReason(PLANS.free, 0, 100, { ...all, ordinal: 5, meetingSeconds: 0 })).toBe('system');
  });
});

describe('usageView: what an account is told', () => {
  it('free: the meetings used of five, the time used, and when the month ends; no limit of time', () => {
    expect(usageView(PLANS.free, 0, '2026-01', 120, 2)).toEqual({ usedSeconds: 120, meetingsUsed: 2, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' });
    expect(usageView(PLANS.free, 7 * HOUR, '2026-01', 0, 0)).toEqual({ usedSeconds: 0, meetingsUsed: 0, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' });
  });

  it('free: never more meetings used than there are (the ones beyond the limit got no AI)', () => {
    expect(usageView(PLANS.free, 0, '2026-01', 0, 5).meetingsUsed).toBe(5);
    expect(usageView(PLANS.free, 0, '2026-01', 0, 9).meetingsUsed).toBe(5);
  });

  it('paid: the time used of the limit (with the extra allowance), and when the month ends; nothing of meetings', () => {
    expect(usageView(PLANS.personal, 0, '2026-02', 3600, 12)).toEqual({ usedSeconds: 3600, limitSeconds: 10 * HOUR, periodEnd: '2026-02-28T15:00:00.000Z' });
    expect(usageView(PLANS.team, 5 * HOUR, '2026-02', 0, 0)).toEqual({ usedSeconds: 0, limitSeconds: 45 * HOUR, periodEnd: '2026-02-28T15:00:00.000Z' });
    expect(usageView(PLANS.business, 0, '2026-12', 150 * HOUR + 59, 0)).toEqual({ usedSeconds: 150 * HOUR + 59, limitSeconds: 150 * HOUR, periodEnd: '2026-12-31T15:00:00.000Z' });
  });
});

describe('usageWarning: what is said shortly before a limit', () => {
  const at = (ordinal: number, usedSeconds = 0): Pick<UsageNow, 'ordinal' | 'usedSeconds'> => ({ ordinal, usedSeconds });

  it('free: nothing far from the limit, "one left" with the meeting before the last, "the last one" with the last, nothing beyond', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 9].map((ordinal) => usageWarning(PLANS.free, 0, at(ordinal, 99 * HOUR)))).toEqual(['', '', '', '', 'one_left', 'last_one', '', '']);
  });

  it('by the hour: from 80% of the month (with the extra allowance) up to the limit, where the stop takes over', () => {
    const of = (used: number, extra = 0): string => usageWarning(PLANS.personal, extra, at(4, used));
    expect([0, 8 * HOUR - 1, 8 * HOUR, 9 * HOUR, 10 * HOUR - 1, 10 * HOUR, 11 * HOUR].map((used) => of(used))).toEqual(['', '', 'hours', 'hours', 'hours', '', '']);
    // The allowance is part of the month's hours: 80% of 20 hours is 16.
    expect([of(8 * HOUR, 10 * HOUR), of(16 * HOUR - 1, 10 * HOUR), of(16 * HOUR, 10 * HOUR), of(20 * HOUR - 1, 10 * HOUR), of(20 * HOUR, 10 * HOUR)]).toEqual(['', '', 'hours', 'hours', '']);
  });

  it('a plan without either limit is never warned', () => {
    expect(usageWarning({}, 0, at(4, 10 ** 9))).toBe('');
    expect(usageWarning({ liveMeetings: 2 }, 5, at(5, 0))).toBe('');
  });

  it('is part of what an account is told, only when there is one', () => {
    expect(usageView(PLANS.free, 0, '2026-01', 0, 4).warning).toBe('one_left');
    expect(usageView(PLANS.free, 0, '2026-01', 0, 5).warning).toBe('last_one');
    expect('warning' in usageView(PLANS.free, 0, '2026-01', 0, 3)).toBe(false);
    expect('warning' in usageView(PLANS.free, 0, '2026-01', 0, 7)).toBe(false);
    expect(usageView(PLANS.personal, 0, '2026-01', 8 * HOUR, 0).warning).toBe('hours');
    expect(usageView(PLANS.personal, 2 * HOUR, '2026-01', 8 * HOUR, 0)).toEqual({ usedSeconds: 8 * HOUR, limitSeconds: 12 * HOUR, periodEnd: '2026-01-31T15:00:00.000Z' });
  });
});

describe('the planned prices', () => {
  it('are these, in yen per month, and are said to be planned', () => {
    expect(PLAN_PRICES_YEN).toEqual({ free: 0, personal: 980, team: 4980, business: 14800 });
    expect(PLAN_PRICE_NOTE).toBe('予定価格・ベータ期間中は無料でお試しいただけます（変更の可能性があります）');
  });
});

describe('checkAdvance: a step of a counter', () => {
  it('accepts whole numbers that go up from zero or more', () => {
    for (const [from, to] of [[0, 1], [1, 2], [0, 540_000], [59, 60]] as const) expect(() => checkAdvance(from, to)).not.toThrow();
  });

  it.each([
    [1, 1],
    [2, 1],
    [0, 0],
    [-1, 1],
    [0.5, 2],
    [0, 1.5],
    [Number.NaN, 1],
    [0, Number.NaN],
    [0, Number.POSITIVE_INFINITY],
  ])('refuses %d -> %d', (from, to) => {
    expect(() => checkAdvance(from, to)).toThrow(InvalidAdvanceError);
    expect(new InvalidAdvanceError()).toMatchObject({ name: 'InvalidAdvanceError', message: 'Invalid counter step' });
  });
});
