/**
 * Usage metering of the accounts (the rules are core/plans.ts; this is where they meet the store).
 *
 * What is stored, and where (config.ts: PLAN_KEY, USAGE_PREFIX):
 *  - the account's plan, in its own key space; absent = the default plan;
 *  - per account and month: the metered seconds, and the meetings counted (atomic counters);
 *  - per meeting: its seconds per month, on the meeting record itself (`Meeting.usage`, written in the
 *    very commit that stores the summarizer's result), and how many of them are in the totals (a counter
 *    per meeting and month, next to each total);
 *  - system-wide per month: the metered seconds of the accounts on a pooled plan (the free one) together:
 *    the operator's pool. What a paid plan uses is counted for its account, and system-wide in a total of
 *    its own that no cap looks at: the counter per meeting says how many of its seconds are in either, so
 *    a change of plan moves nothing that was counted before it from one to the other.
 *
 * No lost update, no double count. The meeting record is the truth for the meeting (it is committed under
 * the meeting's optimistic lock: a result is stored, and counted, once). `sync` then moves the meeting's
 * counter up to what the record says and adds the difference to the total in ONE atomic step
 * (`ConfigStore.advance`): repeating it changes nothing, two functions doing it at once add it once, and
 * meetings that add to the same total at the same moment are all counted.
 *
 * The default org is not metered: nothing here is ever called for it (see `App`).
 *
 * Where payment will hook in: `planOf` is the one place that says what an account is allowed (a payment
 * provider's webhook would write the same record `setPlan` writes), and `standingOf` is the one place
 * that says "stop": overage billing would let a paid plan pass its `month` limit there and bill the
 * seconds beyond it, which the account's counter already holds.
 */
import type { ConfigStore } from '../core/ports.js';
import { PLANS, DEFAULT_PLAN, stopReason, totalSeconds, usagePeriod, usageView, usageWarning } from '../core/plans.js';
import type { PlanId, StopReason, UsageView, UsageWarning } from '../core/plans.js';
import type { Meeting } from '../core/types.js';
import type { Deps } from './app.js';
import { ORG_PURGE_PREFIX, PLAN_KEY, USAGE_CAP_LOGGED_PREFIX, USAGE_CARRY_PREFIX, USAGE_CARRY_SECONDS, USAGE_PREFIX, USAGE_SYNC_ATTEMPTS, USAGE_TTL_SECONDS } from './config.js';
import type { AppConfig } from './config.js';

/** What an operator set for an account. */
export interface AccountPlan {
  plan: PlanId;
  /** Metered seconds the account may use per month on top of its plan's (0 = none). */
  extraSeconds: number;
}

export interface Metering {
  planOf(orgId: string): Promise<AccountPlan>;
  setPlan(orgId: string, plan: AccountPlan): Promise<void>;
  /** The account's plan, and what it used of it in the current month. */
  usageOf(orgId: string): Promise<{ plan: PlanId; usage: UsageView }>;
  /**
   * Counts one more meeting of the account in the month of `createdAt` and returns which one it is (1 =
   * the first). Atomic: meetings created at the same moment get different numbers.
   */
  countMeeting(orgId: string, createdAt: string): Promise<number>;
  /** Adds what the meeting record says the meeting used to the totals, as far as it is not in them yet. */
  sync(meeting: Pick<Meeting, 'id' | 'orgId' | 'usage'>): Promise<void>;
  /**
   * Where the meeting stands with the limits of its account now. `stop`: why the AI must not be called for
   * it ('' = it may). `warning`: what is said shortly before a limit ('' = nothing; nothing either where
   * the AI is stopped: the stop is what is said then).
   */
  standingOf(meeting: Pick<Meeting, 'orgId' | 'planOrdinal' | 'usage'>): Promise<{ stop: StopReason; warning: UsageWarning }>;
  /** The account is being deleted: what it used this month is remembered for each of its users (`carryIn`). */
  carryOut(orgId: string, userIds: string[]): Promise<void>;
  /** A person signed in to account `orgId`: what an account they deleted this month had used counts here. */
  carryIn(orgId: string, userId: string): Promise<void>;
  /** Removes the account's plan (the account is being deleted). */
  forget(orgId: string): Promise<void>;
  /** A meeting of a deleted account is being removed: what is counted for it system-wide goes with it (the totals stay). */
  forgetMeeting(meeting: Pick<Meeting, 'id' | 'usage'>): Promise<void>;
}

const secondsKey = (period: string): string => `${USAGE_PREFIX}${period}:seconds`;
/** System-wide: the metered seconds of the accounts on a plan that is not pooled (they count toward no cap). */
const paidSecondsKey = (period: string): string => `${USAGE_PREFIX}${period}:seconds.paid`;
const meetingsKey = (period: string): string => `${USAGE_PREFIX}${period}:meetings`;
const partKey = (period: string, part: string): string => `${USAGE_PREFIX}${period}:m:${part}`;
/** The parts of an account's totals that came from an account its user deleted (no meeting id reads like them). */
const CARRIED_SECONDS = 'carried.seconds';
const CARRIED_MEETINGS = 'carried.meetings';

export function createMetering(deps: Pick<Deps, 'config' | 'clock' | 'log'>, config: Pick<AppConfig, 'monthlyAiHoursCap'>): Metering {
  const { clock, log } = deps;
  const system = deps.config;
  const spaceOf = (orgId: string): ConfigStore => system.forOrg(orgId);
  const capSeconds = config.monthlyAiHoursCap * 3600;

  /**
   * Moves counter `part` up to `to` and its `total` with it. Returns whether the total holds it now:
   * false when other writers kept moving the part (they are adding the same seconds: see the file header).
   */
  async function raise(space: ConfigStore, part: string, to: number, total: string): Promise<boolean> {
    for (let attempt = 0; attempt < USAGE_SYNC_ATTEMPTS; attempt += 1) {
      const from = await space.counter(part);
      if (from >= to || (await space.advance(part, from, to, total, USAGE_TTL_SECONDS))) return true;
    }
    return false;
  }

  async function planOf(orgId: string): Promise<AccountPlan> {
    const stored = await spaceOf(orgId).get(PLAN_KEY);
    return stored === undefined ? { plan: DEFAULT_PLAN, extraSeconds: 0 } : (JSON.parse(stored) as AccountPlan);
  }

  return {
    planOf,

    async setPlan(orgId, { plan, extraSeconds }) {
      await spaceOf(orgId).set(PLAN_KEY, JSON.stringify({ plan, extraSeconds }));
    },

    async usageOf(orgId) {
      const space = spaceOf(orgId);
      const period = usagePeriod(clock.now());
      const { plan, extraSeconds } = await planOf(orgId);
      const usage = usageView(PLANS[plan], extraSeconds, period, await space.counter(secondsKey(period)), await space.counter(meetingsKey(period)));
      return { plan, usage };
    },

    countMeeting(orgId, createdAt) {
      return spaceOf(orgId).increment(meetingsKey(usagePeriod(createdAt)), USAGE_TTL_SECONDS);
    },

    async sync({ id, orgId, usage }) {
      // The pool is what the accounts use WHILE they are on a pooled plan. System-wide, too, every second
      // of the meeting is counted once, and goes to the total the account's plan says at that moment: an
      // account that pays adds nothing to the pool, and brings nothing into it when its plan is changed.
      const pooled = PLANS[(await planOf(orgId)).plan].pooled === true;
      // Third review, L4: nothing is counted for an account that is erased (its plan is forgotten: what a
      // tick that was under way still counted would all go to the pool, a second time once the sweep has
      // removed the meeting's counters). Asked after the plan was read: the mark is written before the
      // plan is forgotten, so a plan that was read without the mark being there was the account's.
      if ((await system.get(ORG_PURGE_PREFIX + orgId)) !== undefined) return;
      for (const [period, seconds] of Object.entries(usage)) {
        const part = partKey(period, id);
        const totals: Array<[ConfigStore, string]> = [[spaceOf(orgId), secondsKey(period)], [system, pooled ? secondsKey(period) : paidSecondsKey(period)]];
        for (const [space, total] of totals) {
          if (await raise(space, part, seconds, total)) continue;
          // The next tick tries again: the meeting record still says what is to be added.
          // Stryker disable next-line StringLiteral: log text
          log.error('usage of a meeting could not be added to its total', { meetingId: id, orgId, period });
        }
      }
    },

    async standingOf({ orgId, planOrdinal, usage }) {
      const now = clock.now();
      const period = usagePeriod(now);
      const { plan, extraSeconds } = await planOf(orgId);
      const used = {
        ordinal: planOrdinal,
        meetingSeconds: totalSeconds(usage),
        usedSeconds: await spaceOf(orgId).counter(secondsKey(period)),
        systemSeconds: await system.counter(secondsKey(period)),
      };
      const reason = stopReason(PLANS[plan], extraSeconds, capSeconds, used);
      // Once per month, whoever notices first: an operator must hear of it. (No account, no meeting: nothing of a customer.)
      if (reason === 'system' && (await system.setIfAbsent(USAGE_CAP_LOGGED_PREFIX + period, now, USAGE_TTL_SECONDS))) {
        // Stryker disable next-line StringLiteral: log text
        log.error('the monthly pool of AI time of the free plan is used up: the AI is stopped for every account on the free plan', { period, capHours: config.monthlyAiHoursCap });
      }
      return { stop: reason, warning: reason === '' ? usageWarning(PLANS[plan], extraSeconds, used) : '' };
    },

    async carryOut(orgId, userIds) {
      const space = spaceOf(orgId);
      const period = usagePeriod(clock.now());
      const used = { period, seconds: await space.counter(secondsKey(period)), meetings: await space.counter(meetingsKey(period)) };
      if (used.seconds === 0 && used.meetings === 0) return;
      for (const userId of userIds) await system.set(USAGE_CARRY_PREFIX + userId, JSON.stringify(used), USAGE_CARRY_SECONDS);
    },

    async carryIn(orgId, userId) {
      const stored = await system.get(USAGE_CARRY_PREFIX + userId);
      if (stored === undefined) return;
      const { period, seconds, meetings } = JSON.parse(stored) as { period: string; seconds: number; meetings: number };
      // What was used in an earlier month is over. (Each total gets its part once, however often this runs.)
      if (period === usagePeriod(clock.now())) {
        const space = spaceOf(orgId);
        await raise(space, partKey(period, CARRIED_SECONDS), seconds, secondsKey(period));
        await raise(space, partKey(period, CARRIED_MEETINGS), meetings, meetingsKey(period));
      }
      await system.delete(USAGE_CARRY_PREFIX + userId);
    },

    async forget(orgId) {
      await spaceOf(orgId).delete(PLAN_KEY);
    },

    async forgetMeeting({ id, usage }) {
      for (const period of Object.keys(usage)) await system.delete(partKey(period, id));
    },
  };
}
