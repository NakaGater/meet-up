/**
 * The funnel from a usage limit to the plans, counted on the server (no third-party analytics, no cookie,
 * nothing of a person or an account): per calendar month in the usage time zone, how many meetings a limit
 * stopped (by cause), how often 「プランを見る」 was opened (by where from), and how many people asked to
 * be told when paid plans begin, or took that back.
 */
import { usagePeriod } from '../core/plans.js';
import type { StopReason } from '../core/plans.js';
import type { Deps } from './app.js';
import { FUNNEL_PREFIX, USAGE_TTL_SECONDS } from './config.js';
import type { PlansFrom } from './config.js';

export type FunnelEvent = `stopped.${Exclude<StopReason, ''>}` | `plans.${PlansFrom}` | 'interest.registered' | 'interest.withdrawn';

/** The counts of one month (`YYYY-MM`). */
export interface FunnelView {
  month: string;
  stopped: Record<Exclude<StopReason, ''>, number>;
  plansOpened: Record<PlansFrom, number>;
  interest: { registered: number; withdrawn: number };
}

export function createFunnel(deps: Pick<Deps, 'config' | 'clock'>) {
  const { config: system, clock } = deps;
  const key = (month: string, event: FunnelEvent): string => `${FUNNEL_PREFIX}${month}:${event}`;

  return {
    /** One more of `event`, in the month it is now. */
    async count(event: FunnelEvent): Promise<void> {
      await system.increment(key(usagePeriod(clock.now()), event), USAGE_TTL_SECONDS);
    },

    /** The counts of `month`; the current month when none is named. */
    async of(month = usagePeriod(clock.now())): Promise<FunnelView> {
      const read = (event: FunnelEvent): Promise<number> => system.counter(key(month, event));
      return {
        month,
        stopped: { meetings: await read('stopped.meetings'), meeting_time: await read('stopped.meeting_time'), month: await read('stopped.month'), system: await read('stopped.system') },
        plansOpened: { board: await read('plans.board'), notion: await read('plans.notion'), account: await read('plans.account') },
        interest: { registered: await read('interest.registered'), withdrawn: await read('interest.withdrawn') },
      };
    },
  };
}

export type Funnel = ReturnType<typeof createFunnel>;
