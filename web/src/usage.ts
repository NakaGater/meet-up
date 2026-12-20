/**
 * What a board and the account screen say about the limits of an account's plan (pure): shortly before a
 * limit, at a limit, and where 「プランを見る」 leads. The tone is the point: first what still works, then,
 * in one calm line, that there is a way on. Nothing here is urgent, and nothing is said twice.
 */
import { USAGE_LIMIT_NOTICE } from '../../src/core/plans.js';
import type { StopReason, UsageWarning } from '../../src/core/plans.js';

export const PLANS_LINK = 'プランを見る';

/** The one address 「プランを見る」 leads to (the server counts where from, and sends the browser on). */
export function plansHref(apiBaseUrl: string, from: 'board' | 'account'): string {
  return `${apiBaseUrl}/api/go/plans?from=${from}`;
}

/** What is said shortly before a limit ('' = nothing). */
export function warningText(warning: UsageWarning | undefined): string {
  if (warning === 'one_left') return '今月の無料枠はあと 1 件です';
  if (warning === 'last_one') return 'この会議が今月最後の 1 件です';
  return warning === 'hours' ? '今月の AI 利用時間の 80% を使いました' : '';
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

const STILL = '手作業での編集は続けられます。止まったのは AI による整理だけで、会議の結果はこれまでどおり Notion のページに書き込まれます。';

/** `paidPlans`: paid plans can be bought in this deployment (until then they are "in preparation"). */
export function stopNotice(cause: StopReason | undefined, paidPlans = false): StopNotice {
  const paid = paidPlans ? '有料プラン' : '有料プラン（準備中）';
  if (cause === 'meeting_time') {
    return { what: 'この会議の AI 利用時間が、無料プランの 1 件あたりの上限（60 分）に達したため、AI による整理を停止しました。', still: STILL, offer: `${paid}には、1 件あたりの上限がありません。` };
  }
  if (cause === 'system') {
    // Not the customer's doing, and not theirs to change: said as a state of the service.
    return { what: '現在、無料プラン全体の利用が上限に達しています。そのため、この会議では AI による整理を停止しています。', still: STILL, offer: `${paid}は、この上限の対象になりません。` };
  }
  return { what: `${USAGE_LIMIT_NOTICE}。`, still: STILL, offer: `${paid}では、AI による整理を続けて使えます。` };
}
