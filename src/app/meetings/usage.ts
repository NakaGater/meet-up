/**
 * Usage metering as the meetings see it (metering.ts keeps the totals): whether a meeting is metered,
 * counting it against its account's month, and settling whether its AI may be called.
 */
import { meteredSpan, usagePeriod } from '../../core/plans.js';
import { DEFAULT_ORG_ID } from '../../core/org.js';
import type { Meeting } from '../../core/types.js';
import { METER_MAX_GAP_SECONDS } from '../config.js';
import type { Funnel } from '../funnel.js';
import type { Metering } from '../metering.js';
import type { Kernel } from './kernel.js';

export function createUsage(k: Kernel, metering: Metering, funnel: Pick<Funnel, 'count'>) {
  const { config, log, ref, transact, quietly } = k;
  /**
   * The accounts are metered; the default org, the deployment itself, is not: it has no plan, nothing is
   * counted for it and nothing ever stops its AI but the limits it always had.
   */
  const isMetered = (meeting: Pick<Meeting, 'orgId'>): boolean => meeting.orgId !== DEFAULT_ORG_ID;
  /** The longest time one stored summarizer result counts: never less than the calls are apart by configuration. */
  const meterGapSeconds = Math.max(METER_MAX_GAP_SECONDS, config.pollIntervalSeconds + config.summarize.maxWaitSeconds);

  /**
   * Metering: whether the AI may be called for a metered meeting NOW, by its account's plan and usage and
   * the operator's cap (`Metering.standingOf`: read afresh each time, so a changed plan, a new month and
   * what the account's other meetings used all take effect with the next call). What it finds is stored on
   * the meeting (`usageLimited`, with the cause in `usageStop`, and what is said shortly before a limit in
   * `usageWarning`) whenever it changed, which tells the board (see `prepare`). Returns the meeting afterwards.
   * A meeting that a limit stops is counted in the funnel of the month, once per stop (the stop is stored
   * under the meeting's lock; the count follows it).
   */
  async function settleLimit(meeting: Meeting): Promise<Meeting> {
    const { stop: usageStop, warning: usageWarning } = await metering.standingOf(meeting);
    const usageLimited = usageStop !== '';
    if (usageLimited === meeting.usageLimited && usageStop === meeting.usageStop && usageWarning === meeting.usageWarning) return meeting;
    const { meeting: after } = await transact(meeting.id, async () => ({ value: undefined, change: quietly({ usageLimited, usageStop, usageWarning }) }), 'ai');
    if (usageLimited === meeting.usageLimited) return after;
    // Stryker disable next-line StringLiteral: log text
    log.info(usageLimited ? 'usage limit reached: the AI is stopped for the meeting' : 'usage limit no longer reached: the AI goes on', ref(meeting));
    if (usageLimited) await funnel.count(`stopped.${usageStop as Exclude<typeof usageStop, ''>}`);
    return after;
  }

  /**
   * Metering: counts a new meeting of a metered account as one of its month's (`planOrdinal`) and settles
   * whether the AI may work on it. A meeting is counted when it is created, or by its first tick when that
   * did not get this far. (A function that dies between counting and storing the number counts the meeting
   * a second time later: like the LLM budget, the count errs on the side of the operator's money.)
   */
  async function admit(meeting: Meeting): Promise<Meeting> {
    const planOrdinal = await metering.countMeeting(meeting.orgId, meeting.createdAt);
    const { meeting: counted } = await transact(meeting.id, async () => ({ value: undefined, change: quietly({ planOrdinal }) }), 'ai');
    return settleLimit(counted);
  }

  /** Metering: the meeting's usage after one more stored summarizer result at `now`. */
  function metered(current: Meeting, now: string): Pick<Meeting, 'usage' | 'meteredAt'> {
    const period = usagePeriod(now);
    const seconds = meteredSpan({ now, meteredAt: current.meteredAt, createdAt: current.createdAt }, meterGapSeconds);
    return { usage: { ...current.usage, [period]: (current.usage[period] ?? 0) + seconds }, meteredAt: now };
  }

  return { isMetered, settleLimit, admit, metered };
}

export type Usage = ReturnType<typeof createUsage>;
