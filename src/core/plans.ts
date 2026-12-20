/**
 * Plans and usage (pure): what an account's plan allows per month, how the time the AI spent on a meeting
 * is measured, and when the AI must stop for a meeting. No payment here: a plan is a row of this table,
 * set for an account by an operator.
 *
 * What is measured ("metered seconds"). Every summarizer call whose result was stored on the board counts
 * the wall-clock time since the previous such call of the same meeting (since the board was created, for
 * the first), but never more than a fixed longest gap. So:
 *  - a meeting in which nobody speaks costs nothing, however long it stays open (no transcript, no call);
 *  - continuous speech costs its own duration (calls follow each other within the gap);
 *  - after a silence, the first call counts one gap at most, not the silence.
 * It is measured where the result is stored, in the very commit that stores it, so it is counted exactly
 * once per digested batch whatever is retried, and it needs nothing the meeting record does not hold.
 *
 * The month is the calendar month in USAGE_TIME_ZONE. That zone has no daylight saving time, so its
 * offset is a constant too (a zone with one would need more than these two constants).
 */

/** The zone whose calendar months usage is counted in, and its (fixed) offset from UTC. */
export const USAGE_TIME_ZONE = 'Asia/Tokyo';
export const USAGE_UTC_OFFSET_MINUTES = 9 * 60;

const HOUR = 3600;

export const PLAN_IDS = ['free', 'personal', 'team', 'business'] as const;
export type PlanId = (typeof PLAN_IDS)[number];
/** What an account is on until an operator says otherwise. */
export const DEFAULT_PLAN: PlanId = 'free';

/** What a plan allows. An absent limit does not apply to the plan. */
export interface PlanLimits {
  /** Metered seconds per month, over all the account's meetings. */
  monthlySeconds?: number;
  /** Meetings per month that the AI works on (the ones after them get a board, but no AI). */
  monthlyMeetings?: number;
  /** Metered seconds of ONE meeting. */
  meetingSeconds?: number;
  /** Boards of the account that may be live at once (a meeting beyond them gets its board when one of the others ended). */
  liveMeetings?: number;
  /**
   * The plan draws on the operator's pool: what its accounts use counts toward the system-wide cap, and
   * only they are stopped by it. A plan that is paid for is bounded by its own limits and by nothing
   * anybody else uses.
   */
  pooled?: true;
}

export const PLANS: Record<PlanId, PlanLimits> = {
  free: { monthlyMeetings: 5, meetingSeconds: HOUR, liveMeetings: 2, pooled: true },
  personal: { monthlySeconds: 10 * HOUR },
  team: { monthlySeconds: 40 * HOUR },
  business: { monthlySeconds: 150 * HOUR },
};

/**
 * What each plan is planned to cost per month, in yen. A DRAFT: nothing is charged yet (no payment exists),
 * and wherever a price is shown it is shown with PLAN_PRICE_NOTE.
 */
export const PLAN_PRICES_YEN: Record<PlanId, number> = { free: 0, personal: 980, team: 4980, business: 14800 };
export const PLAN_PRICE_NOTE = '予定価格・ベータ期間中は無料でお試しいただけます（変更の可能性があります）';

export function isPlanId(value: unknown): value is PlanId {
  return PLAN_IDS.some((id) => id === value);
}

/** What people are told where the AI stopped at a usage limit (the board's notice, the results section of the page). */
export const USAGE_LIMIT_NOTICE = 'このアカウントの今月の利用上限に達したため、AI による整理を停止しました';

const OFFSET_MS = USAGE_UTC_OFFSET_MINUTES * 60_000;

/** The usage period (`YYYY-MM`, a calendar month in USAGE_TIME_ZONE) that ISO time `iso` lies in. */
export function usagePeriod(iso: string): string {
  return new Date(Date.parse(iso) + OFFSET_MS).toISOString().slice(0, 7);
}

/** The day (`YYYY-MM-DD`, of USAGE_TIME_ZONE) that ISO time `iso` lies in. */
export function usageDay(iso: string): string {
  return new Date(Date.parse(iso) + OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant (ISO, UTC) at which period `period` ends and the next one begins. */
export function periodEnd(period: string): string {
  const [year, month] = period.split('-').map(Number) as [number, number];
  // (Month numbers start at 1, Date.UTC's at 0: `month` is the month after.)
  return new Date(Date.UTC(year, month, 1) - OFFSET_MS).toISOString();
}

/**
 * The seconds one stored summarizer result counts: the time from `meteredAt` (the previous one; '' =
 * none yet, then from `createdAt`) to `now`, at most `maxGapSeconds`, in whole seconds. Never negative;
 * 0 when a time cannot be read.
 */
export function meteredSpan(args: { now: string; meteredAt: string; createdAt: string }, maxGapSeconds: number): number {
  const seconds = Math.round((Date.parse(args.now) - Date.parse(args.meteredAt || args.createdAt)) / 1000);
  // Stryker disable next-line EqualityOperator: equivalent, a span of 0 seconds counts 0 either way
  return seconds > 0 ? Math.min(seconds, maxGapSeconds) : 0;
}

/** The metered seconds of one meeting, over all the periods it ran in. */
export function totalSeconds(usage: Record<string, number>): number {
  return Object.values(usage).reduce((sum, seconds) => sum + seconds, 0);
}

/**
 * Why the AI must not be called (again) for a meeting; '' = it may.
 *  - `meetings`: the meeting is beyond the meetings its plan allows per month;
 *  - `meeting_time`: the meeting itself used the time its plan allows one meeting;
 *  - `month`: the account used the time its plan (plus its extra allowance) allows per month;
 *  - `system`: the accounts on a pooled plan (the free one) together used the operator's cap for the month
 *    (0 = no cap); never the reason for a plan that is not pooled.
 * A limit is reached when what was used EQUALS it.
 */
export type StopReason = '' | 'meetings' | 'meeting_time' | 'month' | 'system';

export interface UsageNow {
  /** Which of its account's meetings of the month the meeting is (1 = the first). */
  ordinal: number;
  /** Metered seconds of the meeting. */
  meetingSeconds: number;
  /** Metered seconds of the account in the current period. */
  usedSeconds: number;
  /** Metered seconds of all accounts on a pooled plan in the current period. */
  systemSeconds: number;
}

export function stopReason(limits: PlanLimits, extraSeconds: number, systemCapSeconds: number, now: UsageNow): StopReason {
  // (A limit a plan does not have is never reached.)
  if (now.ordinal > (limits.monthlyMeetings ?? Infinity)) return 'meetings';
  if (now.meetingSeconds >= (limits.meetingSeconds ?? Infinity)) return 'meeting_time';
  if (now.usedSeconds >= (limits.monthlySeconds ?? Infinity) + extraSeconds) return 'month';
  return limits.pooled === true && systemCapSeconds > 0 && now.systemSeconds >= systemCapSeconds ? 'system' : '';
}

/**
 * What is said shortly BEFORE a limit of the month ('' = nothing: the account is far from it, or beyond it,
 * where the stop is what is said):
 *  - `one_left`: the plan counts meetings, and one is left after this one (`ordinal` is the one before the last);
 *  - `last_one`: this meeting is the last one of the month the AI works on;
 *  - `hours`: the plan counts time, and WARN_RATIO of the month's (with the extra allowance) is used.
 */
export type UsageWarning = '' | 'one_left' | 'last_one' | 'hours';
export const WARN_RATIO = 0.8;

export function usageWarning(limits: PlanLimits, extraSeconds: number, now: Pick<UsageNow, 'ordinal' | 'usedSeconds'>): UsageWarning {
  if (now.ordinal === limits.monthlyMeetings) return 'last_one';
  // (A plan without the limit: `undefined - 1` is no number, and equals none.)
  if (now.ordinal === (limits.monthlyMeetings as number) - 1) return 'one_left';
  const limit = (limits.monthlySeconds ?? Infinity) + extraSeconds;
  return now.usedSeconds >= limit * WARN_RATIO && now.usedSeconds < limit ? 'hours' : '';
}

/** What an account is told of its usage: only the limits its plan has. */
export interface UsageView {
  usedSeconds: number;
  limitSeconds?: number;
  meetingsUsed?: number;
  meetingsLimit?: number;
  /** Only when there is something to say: `ordinal` is the number of the account's meetings of the month. */
  warning?: Exclude<UsageWarning, ''>;
  /** When the period ends and the counts start again (ISO). */
  periodEnd: string;
}

export function usageView(limits: PlanLimits, extraSeconds: number, period: string, usedSeconds: number, meetingsCounted: number): UsageView {
  const view: UsageView = { usedSeconds, periodEnd: periodEnd(period) };
  if (limits.monthlySeconds !== undefined) view.limitSeconds = limits.monthlySeconds + extraSeconds;
  if (limits.monthlyMeetings !== undefined) {
    view.meetingsLimit = limits.monthlyMeetings;
    // Meetings beyond the limit were counted too (each got a board, without the AI): they did not use a meeting.
    view.meetingsUsed = Math.min(meetingsCounted, limits.monthlyMeetings);
  }
  const warning = usageWarning(limits, extraSeconds, { ordinal: meetingsCounted, usedSeconds });
  if (warning !== '') view.warning = warning;
  return view;
}

/** A counter was to be advanced by a step that is not one (see `ConfigStore.advance`). */
export class InvalidAdvanceError extends Error {
  constructor() {
    super('Invalid counter step');
    this.name = 'InvalidAdvanceError';
  }
}

/** The rule of `ConfigStore.advance`, one for every adapter: whole numbers, `0 <= from < to`. */
export function checkAdvance(from: number, to: number): void {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from) throw new InvalidAdvanceError();
}
