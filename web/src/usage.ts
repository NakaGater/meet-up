/**
 * What a board and the account screen say about the limits of an account's plan (pure): shortly before a
 * limit, at a limit, and where 「プランを見る」 leads. The tone is the point: first what still works, then,
 * in one calm line, that there is a way on. Nothing here is urgent, and nothing is said twice.
 */
import type { StopReason, UsageWarning } from '../../src/core/plans.js';
import { ja } from './i18n/ja.js';
import { language, t } from './i18n/lang.js';

/** The link's words in Japanese, for the pages that are only in Japanese. */
export const PLANS_LINK = ja.usage.plansLink;

/** The one address 「プランを見る」 leads to (the server counts where from, and sends the browser on, to the page in the screen's language). */
export function plansHref(apiBaseUrl: string, from: 'board' | 'account'): string {
  return `${apiBaseUrl}/api/go/plans?from=${from}${language.getState() === 'en' ? '&lang=en' : ''}`;
}

/** What is said shortly before a limit ('' = nothing). */
export function warningText(warning: UsageWarning | undefined): string {
  if (warning === 'one_left') return t().usage.oneLeft;
  if (warning === 'last_one') return t().usage.lastOne;
  return warning === 'hours' ? t().usage.hours : '';
}

/** What a board says where a limit stopped the AI: what stopped and what did not, then the way on. */
export interface StopNotice {
  /** What stopped, and why. */
  what: string;
  /** What goes on as before. */
  still: string;
  /** One line about the paid plans; the link follows it. */
  offer: string;
}

/** `paidPlans`: paid plans can be bought in this deployment (until then they are "in preparation"). */
export function stopNotice(cause: StopReason | undefined, paidPlans = false): StopNotice {
  const words = t().usage;
  const paid = paidPlans ? words.paid : words.paidPending;
  const still = words.still;
  if (cause === 'meeting_time') return { what: words.meetingWhat, still, offer: words.meetingOffer(paid) };
  // Not the customer's doing, and not theirs to change: said as a state of the service.
  if (cause === 'system') return { what: words.systemWhat, still, offer: words.systemOffer(paid) };
  return { what: words.monthWhat, still, offer: words.monthOffer(paid) };
}
