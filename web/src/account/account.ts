/**
 * The account screen's pure rules: which links may be shown, what a refusal says in words, what the screen
 * shows after an answer. No browser, no network.
 */
import { entitles, isOver } from '../../../src/core/billing.js';
import type { BillingView } from '../../../src/core/billing.js';
import { PLANS, PLAN_IDS, PLAN_PRICES_YEN } from '../../../src/core/plans.js';
import type { UsageWarning } from '../../../src/core/plans.js';
import { ja } from '../i18n/ja.js';
import { t } from '../i18n/lang.js';
import { PRODUCT_NAME } from '../ui/brand.js';
import { warningText } from '../usage.js';
import type { Result } from './client.js';

/** Only addresses at the Notion web app are rendered as links; anything else the API says is shown as text. */
const NOTION_URL = /^https:\/\/www\.notion\.so\/[^\s<>"'\\]*$/;

/** `url` when it is a plain address at https://www.notion.so/, else undefined. */
export function notionHref(url: unknown): string | undefined {
  return typeof url === 'string' && NOTION_URL.test(url) ? url : undefined;
}

/** The word a person types to delete the account (a fixed word of the page's language, so that a stray click cannot do it). */
export const DELETE_WORD = ja.account.deleteWord;

/** Typed with the spaces around it, or the capital first letter, that a keyboard or an input method may add. */
export function isDeleteWord(typed: string): boolean {
  return typed.trim().toLowerCase() === t().account.deleteWord;
}

/** The number of pages an account may watch (the server's limit; the server decides, this is for the words). */
export const PAGE_LIMIT = 20;

/** Where signing in begins: a fixed path of this site. */
export const SIGN_IN_PATH = '/oauth/notion/start';

/** What the person asked for, as far as the words of a failure are concerned. */
export type Action =
  | 'load'
  | 'add'
  | 'remove'
  | 'meetings'
  | 'signOut'
  | 'disconnect'
  | 'deleteAccount'
  | 'reader'
  | 'members'
  | 'role'
  | 'removeMember'
  | 'leave'
  | 'invite'
  | 'revoke'
  | 'join'
  | 'cancel'
  | 'rotate'
  | 'interest'
  | 'withdraw'
  | 'checkout'
  | 'portal';

/** The number of members an account may have, and of invite links that may be outstanding (the server's limits; this is for the words). */
export const MEMBER_LIMIT = 50;
export const INVITE_LIMIT = 20;

/**
 * The words for a refusal. `status` is the HTTP status (0: no usable answer, e.g. no connection) and `code`
 * the `error` the server named, which tells the two 409 apart. A 401 is not worded here: it ends the session
 * on the screen (`viewAfter`).
 */
export function failureText(action: Action, status: number, code?: string): string {
  const { failed, refusal } = t().account;
  /** What was asked for could not be done, then why. */
  const why = (reason: string): string => t().usage.sentences(failed[action], reason);
  const later = (reason: string): string => why(t().usage.sentences(reason, refusal.later));
  if (action === 'add') {
    if (status === 400) return refusal.pageAddress;
    if (status === 404) return refusal.pageUnreadable(PRODUCT_NAME);
    if (status === 409) return code === 'full' ? refusal.pagesFull(PAGE_LIMIT) : refusal.pageRefused;
  }
  if (action === 'remove' && status === 404) return refusal.pageGone;
  if (action === 'reader') {
    if (status === 409) return refusal.readerUnreadable(PRODUCT_NAME);
    if (status === 404) return refusal.readerGone;
  }
  if ((action === 'role' || action === 'leave' || action === 'removeMember') && status === 409) return refusal.ownerNeeded;
  if ((action === 'role' || action === 'removeMember') && status === 404) return refusal.memberGone;
  if (action === 'invite' && status === 409) return refusal.invitesFull(INVITE_LIMIT);
  if (action === 'revoke' && status === 404) return refusal.inviteGone;
  if (action === 'join' && (status === 404 || status === 400)) return t().account.invited.unusable;
  if (action === 'interest' && status === 400) return t().account.interest.invalid;
  if (action === 'checkout' && status === 409) return t().account.billing.hasPlan(planChangeNote());
  if ((action === 'checkout' || action === 'portal') && status === 503) return later(refusal.paymentDown);
  if (status === 403) return why(refusal.ownerOnly);
  if (status === 503) return later(refusal.busy);
  if (status === 429) return later(refusal.tooMany);
  if (status === 0) return why(refusal.offline);
  return why(refusal.later);
}

/** What the e-mail field says when the server did not take the address. */
export const EMAIL_INVALID = ja.account.interest.invalid;

/** What the account used of its plan this month (the server sends only the limits the plan has). */
export interface Usage {
  usedSeconds: number;
  limitSeconds?: number;
  meetingsUsed?: number;
  meetingsLimit?: number;
  /** What the server says shortly before a limit of the month (absent = nothing). */
  warning?: Exclude<UsageWarning, ''>;
  /** ISO time at which the month ends and the counts start again. */
  periodEnd: string;
}

/** The address the person left to be told when paid plans begin, as the server shows it: masked. */
export interface PlanInterest {
  email: string;
  /** The plan they asked about, when they named one. */
  plan?: string;
  registeredAt: string;
}

export type Role = 'owner' | 'member';

/** How many boards an account holds. `more`: there are more than were counted. */
export interface BoardCount {
  boards: number;
  more: boolean;
}

export interface Me {
  /** The person's id (as the member list names them). */
  id: string;
  name: string;
  plan: string;
  role: Role;
  notionConnected: boolean;
  /** Absent when the server said nothing usable of it: the screen shows the rest. */
  usage?: Usage;
  /** Present while the deletion of the account is scheduled: when it is erased, and what that loses. */
  deletion?: BoardCount & { purgeAt: string };
  /** Present when the person asked to be told when paid plans begin. */
  planInterest?: PlanInterest;
  /** Present where payments are taken: the state of the account's subscription (empty while it never had one). */
  billing?: Billing;
}

/** The state of the account's subscription, as the server shows it. */
export type Billing = BillingView;

/** `オーナー` / `メンバー`. */
export function roleLabel(role: Role): string {
  return t().account.role[role];
}

/** `12 件`, or `1000 件以上` when there are more than were counted. */
export function boardsLabel(count: BoardCount): string {
  return t().account.boards(count.boards, count.more);
}

/** The fragment of an invite link: `#join=` and a token as the server makes them. */
const INVITE_LINK = /^#join=([A-Za-z0-9_-]{1,128})$/;

/** The invite token in the fragment of the address an invite link leads to (`#join=<token>`); undefined when there is none. */
export function inviteFrom(hash: string): string | undefined {
  return INVITE_LINK.exec(hash)?.[1];
}

/** The notice for the outcome in the address a join ends on (`?join=<outcome>`); undefined for any other address. */
export function joinNotice(search: string): string | undefined {
  const words = t().account.invited;
  const notices = new Map([
    ['joined', words.joined],
    ['invite', words.unusable],
    ['account', words.hasData],
    ['plan', words.hasPlan],
    ['full', words.full(MEMBER_LIMIT)],
  ]);
  // (No outcome reads as the word "null", which is none of them.)
  return notices.get(String(new URLSearchParams(search).get('join')));
}

/**
 * Where the server says to go at Notion, when it is an address a browser may be sent to: an https address,
 * or an http address of this site itself. Anything else (a script address, text that is no address) is undefined.
 */
export function authorizeHref(url: string, origin: string | undefined): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  // (An http address only of this site itself: the local development server. A script address has the origin "null", which a page may have too.)
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && parsed.origin === origin) ? parsed.href : undefined;
}

/** `2026年1月31日` / `Jan 31, 2026`: a day in Japan; '' for a time that cannot be read. */
export function dayLabel(iso: string): string {
  const at = new Date(Date.parse(iso) + JAPAN_OFFSET_MS);
  return Number.isNaN(at.getTime()) ? '' : t().jstDay(at);
}

/** What the person is told once the deletion is scheduled. */
export function scheduledNotice(deletion: BoardCount & { purgeAt: string }): string {
  return t().account.leaving.scheduled(dayLabel(deletion.purgeAt), boardsLabel(deletion));
}

/** What the whole screen shows. */
export type View =
  | { kind: 'loading' }
  /** Not signed in; `notice` says why or what just happened (session over, account deleted, signed out). */
  | { kind: 'out'; notice?: string | undefined }
  /** The API answers 404: the feature is off in this deployment. */
  | { kind: 'off' }
  | { kind: 'failed'; text: string }
  | { kind: 'in'; me: Me };

/** The screen once `GET /api/me` answered. */
export function viewAfterMe(result: Result<Me>): View {
  if (result.ok) return { kind: 'in', me: result.data };
  if (result.status === 401) return { kind: 'out' };
  if (result.status === 404) return { kind: 'off' };
  return { kind: 'failed', text: failureText('load', result.status, result.code) };
}

/** What a 401 on any other request says: the session is over, and the screen goes back to the signed-out view. */
export const SESSION_OVER_NOTICE = ja.account.sessionOver;

/** The plan as a person reads it (a plan this screen does not know yet by its own name). */
export function planLabel(plan: string): string {
  return new Map(Object.entries(t().account.planName)).get(plan) ?? plan;
}

/** A time used or allowed: `45分`, `10時間`, `1時間20分` (whole minutes; what is under a minute is not shown). */
export function durationLabel(seconds: number): string {
  const words = t().account.usage;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return words.minutes(rest);
  return rest === 0 ? words.hours(hours) : words.hoursMinutes(hours, rest);
}

/** Usage is counted by the calendar month in Japan: the day the next month begins there, whatever zone the device is in. */
const JAPAN_OFFSET_MS = 9 * 3600 * 1000;

/** `2月1日` / `Feb 1`: the day (in Japan) on which the counts start again; '' for a time that cannot be read. */
export function resetLabel(periodEnd: string): string {
  const at = new Date(Date.parse(periodEnd) + JAPAN_OFFSET_MS);
  return Number.isNaN(at.getTime()) ? '' : t().jstMonthDay(at);
}

/** The lines of the usage of this month: what was used, of what limit where the plan has one, and when it starts again. */
export function usageFacts(usage: Usage): Array<{ term: string; text: string }> {
  const words = t().account;
  const facts: Array<{ term: string; text: string }> = [];
  if (usage.meetingsLimit !== undefined) facts.push({ term: words.usage.meetings, text: words.usage.meetingsOf(usage.meetingsUsed ?? 0, usage.meetingsLimit) });
  const used = durationLabel(usage.usedSeconds);
  facts.push({ term: words.usage.time, text: usage.limitSeconds === undefined ? used : `${used} / ${durationLabel(usage.limitSeconds)}` });
  const reset = resetLabel(usage.periodEnd);
  if (reset !== '') facts.push({ term: words.usage.reset, text: words.deleting.japanTime(reset) });
  return facts;
}

export const TIME_LIMIT_NOTICE = ja.account.usage.timeLimit;
export const MEETING_LIMIT_NOTICE = ja.account.usage.meetingLimit;

/** What the person is told when a limit of the month is reached ('' while none is). */
export function usageNotice(usage: Usage): string {
  // (A limit the plan does not have is never reached.)
  if (usage.usedSeconds >= (usage.limitSeconds ?? Infinity)) return t().account.usage.timeLimit;
  if ((usage.meetingsUsed ?? 0) >= (usage.meetingsLimit ?? Infinity)) return t().account.usage.meetingLimit;
  return '';
}

/** What the person is told shortly before a limit ('' = nothing; nothing either where the limit itself is what is said). */
export function usageWarningNotice(usage: Usage): string {
  const text = usageNotice(usage) === '' ? warningText(usage.warning) : '';
  return text === '' ? '' : t().account.usage.sentence(text);
}

/** The bars of the usage of this month: one for each count that has a limit, under the term of its line (`usageFacts`). */
export function usageMeters(usage: Usage): Array<{ term: string; value: number; max: number }> {
  const words = t().account.usage;
  const meters: Array<{ term: string; value: number; max: number }> = [];
  if (usage.meetingsLimit !== undefined) meters.push({ term: words.meetings, value: Math.min(usage.meetingsUsed ?? 0, usage.meetingsLimit), max: usage.meetingsLimit });
  if (usage.limitSeconds !== undefined) meters.push({ term: words.time, value: Math.min(usage.usedSeconds, usage.limitSeconds), max: usage.limitSeconds });
  return meters;
}

/** The plans somebody can ask to hear about: the ones that are paid for. */
export const PAID_PLANS = PLAN_IDS.filter((id) => id !== 'free');

/** `¥4,980`. */
export function yen(amount: number): string {
  return `¥${amount.toLocaleString('en-US')}`;
}

/** The plan table, from the one place that says what a plan allows and is planned to cost (core/plans.ts). */
export function planRows(current: string): Array<{ id: string; name: string; price: string; allows: string; current: boolean }> {
  const words = t().account.plan;
  return PLAN_IDS.map((id) => {
    const { monthlyMeetings, meetingSeconds, monthlySeconds } = PLANS[id];
    const allows = monthlySeconds === undefined ? words.meetingsAllowed(monthlyMeetings as number, (meetingSeconds as number) / 60) : words.hoursAllowed(monthlySeconds / 3600);
    return { id, name: planLabel(id), price: words.perMonth(yen(PLAN_PRICES_YEN[id])), allows, current: id === current };
  });
}

/** What the person consents to when they leave an address. */
export const INTEREST_CONSENT = ja.account.interest.consent;

/** The state of a meeting as a person reads it. */
export function stateLabel(state: string): string {
  return new Map(Object.entries(t().account.meetingState)).get(state) ?? state;
}

/** What an owner is told after the links of all boards were renewed. */
export function rotateNotice({ rotated, pending }: { rotated: number; pending: number }): string {
  const words = t().account.rotate;
  // (Every board has its new key, also one whose new link is not in its page yet: the old links open nothing.)
  const done = words.done(rotated + pending);
  return pending === 0 ? done : words.pending(done, pending);
}

/** How a plan is changed: there is no switching of a running subscription, here or at the payment service. */
export function planChangeNote(): string {
  return t().account.plan.change(t().account.plan.manage);
}

/** What is said before somebody leaves the account or is removed from it, while it has a subscription: that goes on, whoever paid for it. */
export function subscriptionStays(): string {
  return t().account.plan.stays(t().account.plan.manage);
}

/** Whether the account has a subscription that is not over. */
export function subscribed(me: Me): boolean {
  const { status } = me.billing ?? {};
  return status !== undefined && !isOver(status);
}

/** Whether the person can buy a plan here: an owner, where payments are taken, of an account without a subscription that is not over. */
export function canSubscribe(me: Me): boolean {
  return me.role === 'owner' && me.billing !== undefined && !subscribed(me);
}

/** Whether the person can go to the payment service's screen: an owner of an account that has, or had, a subscription. */
export function canManageBilling(me: Me): boolean {
  return me.role === 'owner' && me.billing?.status !== undefined;
}

/** The day the subscription is renewed, or ends instead, while it gives its plan. */
export function billingFacts(billing: Billing | undefined): Array<{ term: string; text: string }> {
  const { status, currentPeriodEnd, cancelAtPeriodEnd } = billing ?? {};
  const day = dayLabel(String(currentPeriodEnd));
  if (!entitles(status) || day === '') return [];
  const words = t().account;
  return [{ term: cancelAtPeriodEnd === true ? words.billing.ends : words.billing.renews, text: words.deleting.japanTime(day) }];
}

/** What an owner is told of a subscription that needs a look (undefined: nothing). Quiet: a state and what to do, never an alarm. */
export function billingNotice(billing: Billing | undefined): { tone: 'info' | 'warning'; text: string } | undefined {
  const { status, currentPeriodEnd, cancelAtPeriodEnd } = billing ?? {};
  if (status === undefined || isOver(status)) return undefined;
  const words = t().account.billing;
  const manage = t().account.plan.manage;
  if (status === 'past_due') return { tone: 'warning', text: words.pastDue(manage) };
  if (!entitles(status)) return { tone: 'warning', text: words.incomplete(manage) };
  if (cancelAtPeriodEnd !== true) return undefined;
  return { tone: 'info', text: words.ending(dayLabel(currentPeriodEnd as string), manage) };
}

export const CHECKOUT_DONE = ja.account.billing.checkoutDone;
export const CHECKOUT_CANCELLED = ja.account.billing.checkoutCancelled;

/** The notice for the outcome in the address the payment page sends the browser back to (`?checkout=<outcome>`); undefined for any other address. */
export function checkoutNotice(search: string): string | undefined {
  const words = t().account.billing;
  const notices = new Map([
    ['success', words.checkoutDone],
    ['cancelled', words.checkoutCancelled],
  ]);
  return notices.get(String(new URLSearchParams(search).get('checkout')));
}
