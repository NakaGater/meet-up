/**
 * The account screen's pure rules: which links may be shown, what a refusal says in words, what the screen
 * shows after an answer. No browser, no network.
 */
import { entitles, isOver } from '../../../src/core/billing.js';
import type { BillingView } from '../../../src/core/billing.js';
import { PLANS, PLAN_IDS, PLAN_PRICES_YEN } from '../../../src/core/plans.js';
import type { UsageWarning } from '../../../src/core/plans.js';
import { PRODUCT_NAME } from '../ui/brand.js';
import { warningText } from '../usage.js';
import type { Result } from './client.js';

/** Only addresses at the Notion web app are rendered as links; anything else the API says is shown as text. */
const NOTION_URL = /^https:\/\/www\.notion\.so\/[^\s<>"'\\]*$/;

/** `url` when it is a plain address at https://www.notion.so/, else undefined. */
export function notionHref(url: unknown): string | undefined {
  return typeof url === 'string' && NOTION_URL.test(url) ? url : undefined;
}

/** The word a person types to delete the account (a fixed word, so that a stray click cannot do it). */
export const DELETE_WORD = '削除';

/** Typed with the spaces around it that a keyboard or an input method may add. */
export function isDeleteWord(typed: string): boolean {
  return typed.trim() === DELETE_WORD;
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

const TRY_LATER = 'しばらくしてから、もう一度お試しください。';

const BY_ACTION: Record<Action, string> = {
  load: '読み込めませんでした。',
  add: 'ページを登録できませんでした。',
  remove: '登録を外せませんでした。',
  meetings: '会議の一覧を読み込めませんでした。',
  signOut: 'サインアウトできませんでした。',
  disconnect: 'Notion との接続を外せませんでした。',
  deleteAccount: 'アカウントを削除できませんでした。',
  reader: '読み取り担当を変更できませんでした。',
  members: 'メンバーの一覧を読み込めませんでした。',
  role: '役割を変更できませんでした。',
  removeMember: 'メンバーを外せませんでした。',
  leave: 'アカウントから退出できませんでした。',
  invite: '招待リンクを作れませんでした。',
  revoke: '招待リンクを取り消せませんでした。',
  join: '参加の手続きを始められませんでした。',
  cancel: '削除を取り消せませんでした。',
  rotate: '会議ボードのリンクを更新できませんでした。',
  interest: 'お知らせの登録ができませんでした。',
  withdraw: 'お知らせの登録を取り消せませんでした。',
  checkout: 'お申し込みの手続きを始められませんでした。',
  portal: 'お支払いの管理画面を開けませんでした。',
};

/** What the e-mail field says when the server did not take the address. */
export const EMAIL_INVALID = 'メールアドレスの形式を確認してください（例：name@example.com）。';
const OWNER_NEEDED = 'アカウントにはオーナーが 1 人以上必要です。先にほかのメンバーをオーナーにしてください（1 人だけのアカウントは、アカウントの削除をご利用ください）。';
const INVITE_UNUSABLE = 'この招待リンクは使えません（使用済み・期限切れ・取り消し済みのいずれかです）。招待した人に、新しいリンクを依頼してください。';

/**
 * The words for a refusal. `status` is the HTTP status (0: no usable answer, e.g. no connection) and `code`
 * the `error` the server named, which tells the two 409 apart. A 401 is not worded here: it ends the session
 * on the screen (`viewAfter`).
 */
export function failureText(action: Action, status: number, code?: string): string {
  if (action === 'add') {
    if (status === 400) return 'Notion のページの URL かページ ID を入力してください。';
    if (status === 404) {
      return `このページは、いまの Notion 接続では読み取れませんでした。Notion でそのページを開き、「共有」から ${PRODUCT_NAME} の接続を招待してから、もう一度お試しください。`;
    }
    if (status === 409) {
      return code === 'full'
        ? `登録できるページは ${PAGE_LIMIT} 件までです。使わないページの登録を外してから、もう一度お試しください。`
        : 'このページは登録できません。';
    }
  }
  if (action === 'remove' && status === 404) return 'このページはすでに登録されていません。';
  if (action === 'reader') {
    if (status === 409) {
      return `その人の Notion 接続では、このページを読み取れません。その人が Notion でこのページを開ける状態で、ページの「共有」から ${PRODUCT_NAME} の接続を招待してから、もう一度お試しください。`;
    }
    if (status === 404) return 'ページまたはメンバーが見つかりません。画面を読み込み直してください。';
  }
  if ((action === 'role' || action === 'leave' || action === 'removeMember') && status === 409) return OWNER_NEEDED;
  if ((action === 'role' || action === 'removeMember') && status === 404) return 'このメンバーはすでにアカウントにいません。';
  if (action === 'invite' && status === 409) return `有効な招待リンクは ${INVITE_LIMIT} 件までです。使わないリンクを取り消してから、もう一度お試しください。`;
  if (action === 'revoke' && status === 404) return 'この招待リンクはすでに無効です。';
  if (action === 'join' && (status === 404 || status === 400)) return INVITE_UNUSABLE;
  if (action === 'interest' && status === 400) return EMAIL_INVALID;
  if (action === 'checkout' && status === 409) return `すでに契約中のプランがあります。画面を読み込み直してください。${PLAN_CHANGE_NOTE}`;
  if ((action === 'checkout' || action === 'portal') && status === 503) return `${BY_ACTION[action]}決済サービスに接続できませんでした。${TRY_LATER}`;
  if (status === 403) return `${BY_ACTION[action]}この操作ができるのは、アカウントのオーナーだけです。`;
  if (status === 503) return `${BY_ACTION[action]}Notion かサーバーが混み合っています。${TRY_LATER}`;
  if (status === 429) return `${BY_ACTION[action]}操作が続いたため受け付けられませんでした。${TRY_LATER}`;
  if (status === 0) return `${BY_ACTION[action]}通信状況を確認して、もう一度お試しください。`;
  return `${BY_ACTION[action]}${TRY_LATER}`;
}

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
  return role === 'owner' ? 'オーナー' : 'メンバー';
}

/** `12 件`, or `1000 件以上` when there are more than were counted. */
export function boardsLabel(count: BoardCount): string {
  return `${count.boards} 件${count.more ? '以上' : ''}`;
}

/** The fragment of an invite link: `#join=` and a token as the server makes them. */
const INVITE_LINK = /^#join=([A-Za-z0-9_-]{1,128})$/;

/** The invite token in the fragment of the address an invite link leads to (`#join=<token>`); undefined when there is none. */
export function inviteFrom(hash: string): string | undefined {
  return INVITE_LINK.exec(hash)?.[1];
}

/** What the person is told after a sign-in that began with an invite link, by the outcome the server named. */
const JOIN_NOTICES = new Map([
  ['joined', 'チームのアカウントに参加しました。'],
  ['invite', INVITE_UNUSABLE],
  [
    'account',
    'すでにお持ちのアカウントに、登録したページ・会議・ほかのメンバーのいずれかがあるため、参加できませんでした。データがアカウントをまたいで移されることはありません。先にそのアカウントでサインインし、アカウントを削除してから、もう一度招待リンクを開いてください。',
  ],
  ['plan', 'すでにお持ちのアカウントに有料プランまたは追加の利用時間があるため、参加できませんでした。参加するとそのアカウントは消去されます。先に運用者に連絡して、プランを解約してください。'],
  ['full', `参加先のアカウントは、メンバー数の上限（${MEMBER_LIMIT} 人）に達しています。`],
]);

/** The notice for the outcome in the address a join ends on (`?join=<outcome>`); undefined for any other address. */
export function joinNotice(search: string): string | undefined {
  // (No outcome reads as the word "null", which is none of them.)
  return JOIN_NOTICES.get(String(new URLSearchParams(search).get('join')));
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

/** `2026年1月31日`: a day in Japan; '' for a time that cannot be read. */
export function dayLabel(iso: string): string {
  const at = new Date(Date.parse(iso) + JAPAN_OFFSET_MS);
  if (Number.isNaN(at.getTime())) return '';
  return `${at.getUTCFullYear()}年${at.getUTCMonth() + 1}月${at.getUTCDate()}日`;
}

/** What the person is told once the deletion is scheduled. */
export function scheduledNotice(deletion: BoardCount & { purgeAt: string }): string {
  return `アカウントの削除を予約しました。${dayLabel(deletion.purgeAt)}（日本時間）に、会議ボード ${boardsLabel(deletion)} を含むすべてが削除されます。それまでは、オーナーがサインインすれば取り消せます。`;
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
export const SESSION_OVER_NOTICE = 'サインインの有効期限が切れました。もう一度サインインしてください。';

const PLAN_LABELS = new Map([
  ['free', '無料プラン'],
  ['personal', 'パーソナルプラン'],
  ['team', 'チームプラン'],
  ['business', 'ビジネスプラン'],
]);

/** The plan as a person reads it (a plan this screen does not know yet by its own name). */
export function planLabel(plan: string): string {
  return PLAN_LABELS.get(plan) ?? plan;
}

/** A time used or allowed: `45分`, `10時間`, `1時間20分` (whole minutes; what is under a minute is not shown). */
export function durationLabel(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}分`;
  return rest === 0 ? `${hours}時間` : `${hours}時間${rest}分`;
}

/** Usage is counted by the calendar month in Japan: the day the next month begins there, whatever zone the device is in. */
const JAPAN_OFFSET_MS = 9 * 3600 * 1000;

/** `2月1日`: the day (in Japan) on which the counts start again; '' for a time that cannot be read. */
export function resetLabel(periodEnd: string): string {
  const at = new Date(Date.parse(periodEnd) + JAPAN_OFFSET_MS);
  if (Number.isNaN(at.getTime())) return '';
  return `${at.getUTCMonth() + 1}月${at.getUTCDate()}日`;
}

/** The lines of the usage of this month: what was used, of what limit where the plan has one, and when it starts again. */
export function usageFacts(usage: Usage): Array<{ term: string; text: string }> {
  const facts: Array<{ term: string; text: string }> = [];
  if (usage.meetingsLimit !== undefined) facts.push({ term: '今月の会議', text: `${usage.meetingsUsed ?? 0} / ${usage.meetingsLimit} 回` });
  const used = durationLabel(usage.usedSeconds);
  facts.push({ term: '今月の AI 利用時間', text: usage.limitSeconds === undefined ? used : `${used} / ${durationLabel(usage.limitSeconds)}` });
  const reset = resetLabel(usage.periodEnd);
  if (reset !== '') facts.push({ term: '次のリセット', text: `${reset}（日本時間）` });
  return facts;
}

export const TIME_LIMIT_NOTICE = '今月の利用上限に達しました。次のリセットまで、AI による整理は行われません（ボードの作成と手作業での編集は続けられます）。';
export const MEETING_LIMIT_NOTICE = '今月の会議数の上限に達しました。次のリセットまで、新しい会議にもボードは作られますが、AI による整理は行われません。';

/** What the person is told when a limit of the month is reached ('' while none is). */
export function usageNotice(usage: Usage): string {
  // (A limit the plan does not have is never reached.)
  if (usage.usedSeconds >= (usage.limitSeconds ?? Infinity)) return TIME_LIMIT_NOTICE;
  if ((usage.meetingsUsed ?? 0) >= (usage.meetingsLimit ?? Infinity)) return MEETING_LIMIT_NOTICE;
  return '';
}

/** What the person is told shortly before a limit ('' = nothing; nothing either where the limit itself is what is said). */
export function usageWarningNotice(usage: Usage): string {
  const text = usageNotice(usage) === '' ? warningText(usage.warning) : '';
  return text === '' ? '' : `${text}。`;
}

/** The bars of the usage of this month: one for each count that has a limit, under the term of its line (`usageFacts`). */
export function usageMeters(usage: Usage): Array<{ term: string; value: number; max: number }> {
  const meters: Array<{ term: string; value: number; max: number }> = [];
  if (usage.meetingsLimit !== undefined) meters.push({ term: '今月の会議', value: Math.min(usage.meetingsUsed ?? 0, usage.meetingsLimit), max: usage.meetingsLimit });
  if (usage.limitSeconds !== undefined) meters.push({ term: '今月の AI 利用時間', value: Math.min(usage.usedSeconds, usage.limitSeconds), max: usage.limitSeconds });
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
  return PLAN_IDS.map((id) => {
    const { monthlyMeetings, meetingSeconds, monthlySeconds } = PLANS[id];
    const allows = monthlySeconds === undefined ? `AI が整理する会議は月 ${monthlyMeetings} 件まで（1 件あたり ${(meetingSeconds as number) / 60} 分まで）` : `AI の利用時間 月 ${monthlySeconds / 3600} 時間`;
    return { id, name: planLabel(id), price: `${yen(PLAN_PRICES_YEN[id])} / 月`, allows, current: id === current };
  });
}

/** What the person consents to when they leave an address. */
export const INTEREST_CONSENT = '入力したメールアドレスは、有料プランの開始をお知らせするためだけに保存します。いつでも取り消せます。';

/** The state of a meeting as a person reads it. */
export function stateLabel(state: string): string {
  if (state === 'live') return '進行中';
  if (state === 'ended') return '終了';
  return state;
}

/** What an owner is told after the links of all boards were renewed. */
export function rotateNotice({ rotated, pending }: { rotated: number; pending: number }): string {
  // (Every board has its new key, also one whose new link is not in its page yet: the old links open nothing.)
  const done = `${rotated + pending} 件の会議ボードのリンクを新しくしました。古いリンクでは開けません。`;
  if (pending === 0) return done;
  return `${done}このうち ${pending} 件は、新しいリンクをまだ Notion のページに書けていません（ページに読み取り担当がいないか、Notion に書き込めなかったためです）。読み取り担当を決めると、新しいリンクが書き込まれます。終了した会議で 1 時間たっても書き込まれないときは、もう一度実行してください。`;
}

/** What an owner is told after a member was removed: the links are not renewed by themselves. */
export const REMOVED_NOTICE = '外した人は、これまでに見た会議ボードのリンクを知っています。その人に見せたくない場合は、下の「すべての会議ボードのリンクを新しくする」を実行してください。';

/** The button that leads to the payment service's own screen (card, invoices, cancellation). */
export const MANAGE_BILLING = 'お支払いと契約の管理';
/** How a plan is changed: there is no switching of a running subscription, here or at the payment service. */
export const PLAN_CHANGE_NOTE = `プランを変えるときは、「${MANAGE_BILLING}」でいまの契約を解約し、契約が終了してから、新しいプランをお申し込みください。`;
/** What is said before somebody leaves the account or is removed from it, while it has a subscription: that goes on, whoever paid for it. */
export const SUBSCRIPTION_STAYS = `このアカウントには有料プランの契約があります。契約はアカウントのもので、申し込んだ人がアカウントを離れても続き、支払いに使ったカードへの請求も続きます。請求を止めるときは、オーナーが「${MANAGE_BILLING}」から解約してください。`;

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
  return [{ term: cancelAtPeriodEnd === true ? '契約の終了日' : '次回の更新日', text: `${day}（日本時間）` }];
}

/** What an owner is told of a subscription that needs a look (undefined: nothing). Quiet: a state and what to do, never an alarm. */
export function billingNotice(billing: Billing | undefined): { tone: 'info' | 'warning'; text: string } | undefined {
  const { status, currentPeriodEnd, cancelAtPeriodEnd } = billing ?? {};
  if (status === undefined || isOver(status)) return undefined;
  if (status === 'past_due') {
    return { tone: 'warning', text: `お支払いを確認できませんでした。「${MANAGE_BILLING}」から、お支払い方法をご確認ください。再度のお支払いを試みている間は、いまのプランをそのままお使いいただけます。` };
  }
  if (!entitles(status)) return { tone: 'warning', text: `お支払いが完了していないため、有料プランは有効になっていません。「${MANAGE_BILLING}」からご確認ください。` };
  if (cancelAtPeriodEnd !== true) return undefined;
  return { tone: 'info', text: `いまのプランは ${dayLabel(currentPeriodEnd as string)}（日本時間）に終了し、そのあとは無料プランに戻ります。続ける場合は、「${MANAGE_BILLING}」から解約を取り消せます。` };
}

export const CHECKOUT_DONE = 'お申し込みを受け付けました。お支払いの確認が済むと、プランが切り替わります（数秒かかることがあります。切り替わらないときは、画面を読み込み直してください）。';
export const CHECKOUT_CANCELLED = 'お申し込みは完了していません。料金は発生していません。';
const CHECKOUT_NOTICES = new Map([
  ['success', CHECKOUT_DONE],
  ['cancelled', CHECKOUT_CANCELLED],
]);

/** The notice for the outcome in the address the payment page sends the browser back to (`?checkout=<outcome>`); undefined for any other address. */
export function checkoutNotice(search: string): string | undefined {
  return CHECKOUT_NOTICES.get(String(new URLSearchParams(search).get('checkout')));
}
