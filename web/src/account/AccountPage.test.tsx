// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountPage } from './AccountPage.js';
import type { AccountClient, Invite, Member, MyMeeting, Result, WatchedPage } from './client.js';
import { CHECKOUT_CANCELLED, CHECKOUT_DONE, MEETING_LIMIT_NOTICE, TIME_LIMIT_NOTICE, scheduledNotice } from './account.js';
import type { Billing, BoardCount, Me, PlanInterest } from './account.js';

afterEach(cleanup);

const ME: Me = { id: 'u1', name: '田中 花子', plan: 'free', role: 'owner', notionConnected: true };
const page = (n: number, url = `https://www.notion.so/${String(n).padStart(32, '0')}`): WatchedPage => ({
  pageId: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  notionUrl: url,
  createdAt: '2026-12-01T00:00:00.000Z',
  readerId: 'u1',
  readerName: '田中 花子',
  needsReader: false,
});
const MEMBER: Member = { id: 'u1', name: '田中 花子', role: 'owner', joinedAt: '2026-11-01T00:00:00.000Z' };
const COLLEAGUE: Member = { id: 'u2', name: '佐藤 次郎', role: 'member', joinedAt: '2026-11-02T00:00:00.000Z' };
const INVITE: Invite = { id: 'i1', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-08T00:00:00.000Z' };
const LINK = 'https://board.example/account.html#join=TOKEN-ONLY-SHOWN-ONCE';
const meeting = (n: number, extra: Partial<MyMeeting> = {}): MyMeeting => ({
  id: `m${n}`,
  title: `定例 ${n}`,
  state: 'ended',
  createdAt: '2026-12-02T01:00:00.000Z',
  notionUrl: `https://www.notion.so/${String(n).padStart(32, '0')}`,
  ...extra,
});

/** A fake of the API: what each call answers is a field to set; every call is recorded. */
function fake(initial: { me?: Result<Me>; pages?: Result<WatchedPage[]>; meetings?: Array<Result<{ meetings: MyMeeting[]; next?: string }>>; members?: Result<Member[]>; invites?: Result<Invite[]> } = {}) {
  const calls: string[] = [];
  const state = {
    me: initial.me ?? ({ ok: true, data: ME } as Result<Me>),
    pages: initial.pages ?? ({ ok: true, data: [] } as Result<WatchedPage[]>),
    meetings: initial.meetings ?? [{ ok: true, data: { meetings: [] } } as Result<{ meetings: MyMeeting[] }>],
    add: undefined as Result<WatchedPage[]> | undefined,
    remove: undefined as Result<WatchedPage[]> | undefined,
    out: { ok: true, data: null } as Result<null>,
    disconnect: { ok: true, data: null } as Result<null>,
    del: { ok: true, data: { purgeAt: '2027-01-18T03:00:00.000Z', boards: 12, more: false } } as Result<BoardCount & { purgeAt: string }>,
    preview: { ok: true, data: { boards: 12, more: false } } as Result<BoardCount>,
    members: initial.members ?? ({ ok: true, data: [MEMBER] } as Result<Member[]>),
    role: undefined as Result<Member[]> | undefined,
    removeMember: undefined as Result<Member[]> | undefined,
    leave: { ok: true, data: null } as Result<null>,
    invites: initial.invites ?? ({ ok: true, data: [] } as Result<Invite[]>),
    createInvite: { ok: true, data: { invite: INVITE, url: LINK } } as Result<{ invite: Invite; url: string }>,
    revoke: { ok: true, data: [] } as Result<Invite[]>,
    reader: undefined as Result<WatchedPage[]> | undefined,
    join: { ok: true, data: 'https://api.notion.com/v1/oauth/authorize?state=s' } as Result<string>,
    rotate: { ok: true, data: { rotated: 4, pending: 0 } } as Result<{ rotated: number; pending: number }>,
    cancel: { ok: true, data: null } as Result<null>,
    now: { ok: true, data: null } as Result<null>,
    interest: { ok: true, data: { email: 'h***@example.com', registeredAt: '2026-12-10T00:00:00.000Z' } } as Result<PlanInterest>,
    withdraw: { ok: true, data: null } as Result<null>,
    checkout: { ok: true, data: 'https://checkout.stripe.com/c/pay/cs_1' } as Result<string>,
    portal: { ok: true, data: 'https://billing.stripe.com/p/session/1' } as Result<string>,
  };
  let meetingCall = 0;
  /** While held, the answers of the calls named (all when none is named) wait for `release()`. */
  let gate: Promise<void> | undefined;
  let heldCalls: string[] | undefined;
  let release = (): void => undefined;
  const hold = (...only: string[]): void => {
    heldCalls = only.length === 0 ? undefined : only;
    gate = new Promise((resolve) => (release = () => resolve()));
  };
  const answer = async <T,>(call: string, value: () => T): Promise<T> => {
    if (heldCalls === undefined || heldCalls.includes(call)) await gate;
    return value();
  };
  const client: AccountClient = {
    me: () => answer('me', () => (calls.push('me'), state.me)),
    watchedPages: () => answer('pages', () => (calls.push('pages'), state.pages)),
    addPage: (typed) => answer('add', () => (calls.push(`add ${typed}`), state.add ?? { ok: true, data: [page(1)] })),
    removePage: (id) => answer('remove', () => (calls.push(`remove ${id}`), state.remove ?? { ok: true, data: [] })),
    meetings: (cursor) => answer('meetings', () => (calls.push(`meetings ${cursor ?? ''}`.trim()), state.meetings[Math.min(meetingCall++, state.meetings.length - 1)] as Result<{ meetings: MyMeeting[]; next?: string }>)),
    signOut: () => answer('signOut', () => (calls.push('signOut'), state.out)),
    disconnectNotion: () => answer('disconnect', () => (calls.push('disconnect'), state.disconnect)),
    deleteAccount: () => answer('delete', () => (calls.push('delete'), state.del)),
    deletionPreview: () => answer('preview', () => (calls.push('preview'), state.preview)),
    members: () => answer('members', () => (calls.push('members'), state.members)),
    setRole: (id, role) => answer('role', () => (calls.push(`role ${id} ${role}`), state.role ?? state.members)),
    removeMember: (id) => answer('removeMember', () => (calls.push(`removeMember ${id}`), state.removeMember ?? { ok: true, data: [MEMBER] })),
    leave: () => answer('leave', () => (calls.push('leave'), state.leave)),
    invites: () => answer('invites', () => (calls.push('invites'), state.invites)),
    createInvite: () => answer('createInvite', () => (calls.push('createInvite'), state.createInvite)),
    revokeInvite: (id) => answer('revoke', () => (calls.push(`revoke ${id}`), state.revoke)),
    setReader: (pageId, userId) => answer('reader', () => (calls.push(`reader ${pageId} ${userId}`), state.reader ?? { ok: true, data: [{ ...page(1), readerId: userId, readerName: '引き継いだ人' }] })),
    beginJoin: (invite) => answer('join', () => (calls.push(`join ${invite}`), state.join)),
    rotateLinks: () => answer('rotate', () => (calls.push('rotate'), state.rotate)),
    cancelDeletion: () => answer('cancel', () => (calls.push('cancel'), state.cancel)),
    deleteNow: () => answer('now', () => (calls.push('now'), state.now)),
    setPlanInterest: (email, plan) => answer('interest', () => (calls.push(`interest ${email} ${plan}`.trim()), state.interest)),
    removePlanInterest: () => answer('withdraw', () => (calls.push('withdraw'), state.withdraw)),
    checkout: (plan) => answer('checkout', () => (calls.push(`checkout ${plan}`), state.checkout)),
    billingPortal: () => answer('portal', () => (calls.push('portal'), state.portal)),
  };
  return {
    client,
    calls,
    state,
    hold,
    release: async (): Promise<void> => {
      release();
      await settle();
      gate = undefined;
      heldCalls = undefined;
    },
  };
}

/** Lets the answers of the fake arrive and the screen draw them: effects of what appeared run when an `act` ends, and their answers need another. */
async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }
}

async function open(f = fake(), ...held: string[] | ['all']) {
  const user = userEvent.setup();
  if (held.length > 0) f.hold(...held.filter((call) => call !== 'all'));
  render(<AccountPage client={f.client} />);
  await settle();
  return { ...f, user };
}
/** Opens the screen as the page does: with what the address said, a way to go elsewhere and a clipboard. */
async function openWith(props: { invite?: string; notice?: string; checkout?: string; origin?: string; copy?(text: string): Promise<void> }, f = fake()) {
  const user = userEvent.setup();
  const went: string[] = [];
  render(<AccountPage client={f.client} origin="https://board.example" go={(url) => void went.push(url)} {...props} />);
  await settle();
  return { ...f, user, went };
}
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const section = (name: string): HTMLElement => screen.getByRole('region', { name });

describe('not signed in', () => {
  it('explains what signing in does and offers the way in', async () => {
    const h = await open(fake({ me: { ok: false, status: 401 } }));
    expect(screen.getByRole('heading', { level: 1, name: 'アカウント' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.queryByText('読み込み中…')).toBeNull();
    expect(screen.queryByText(/使えません/)).toBeNull();
    expect((screen.getByRole('link', { name: 'Notion でサインイン' }) as HTMLAnchorElement).getAttribute('href')).toBe('/oauth/notion/start');
    expect(screen.queryByRole('status')).toBeNull();
    expect(h.calls).toEqual(['me']);
  });
  it('says the feature is not available when the API answers 404', async () => {
    await open(fake({ me: { ok: false, status: 404 } }));
    expect(screen.getByText(/使えません/)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('読み込み中…')).toBeNull();
  });
  it('says what went wrong and tries again on request', async () => {
    const h = await open(fake({ me: { ok: false, status: 503, code: 'busy' } }));
    expect(screen.getByRole('alert').textContent).toContain('混み合って');
    h.state.me = { ok: false, status: 401 };
    await h.user.click(button('もう一度試す'));
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('shows that it is loading until /api/me answers, and nothing of the other views', async () => {
    const h = await open(fake(), 'all');
    expect(screen.getByText('読み込み中…')).toBeTruthy();
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    await h.release();
    expect(screen.queryByText('読み込み中…')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
  });
  it('shows loading again while a retry is on its way', async () => {
    const h = await open(fake({ me: { ok: false, status: 500 } }));
    h.hold();
    await h.user.click(button('もう一度試す'));
    expect(screen.getByText('読み込み中…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    await h.release();
  });
});

describe('signed in: the plan and the usage of the month', () => {
  const END = '2026-01-31T15:00:00.000Z';
  const PLAN = 'プランと利用状況';
  const facts = (): string[] => [...section(PLAN).querySelectorAll('dt, dd')].map((node) => node.textContent ?? '');
  const statuses = (): string[] => within(section(PLAN)).queryAllByRole('status').map((node) => node.textContent ?? '');
  const meters = (): Array<[string | null, number, number]> => [...section(PLAN).querySelectorAll('progress')].map((bar) => [bar.getAttribute('aria-label'), bar.value, bar.max]);

  it('the card of who is signed in says the name and the plan, and nothing of usage', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, usage: { usedSeconds: 4800, meetingsUsed: 3, meetingsLimit: 5, periodEnd: END } } } }));
    expect([...section('サインイン中').querySelectorAll('dt, dd')].map((node) => node.textContent)).toEqual(['名前', '田中 花子', 'プラン', '無料プラン']);
    expect(within(section('サインイン中')).queryByRole('status')).toBeNull();
  });

  it('shows nothing of usage when the server said nothing of it', async () => {
    await open();
    expect(facts()).toEqual(['現在のプラン', '無料プラン']);
    expect(statuses()).toEqual([]);
    expect(meters()).toEqual([]);
  });

  it('free plan: the meetings used of five (in words and as a bar), the time used, and the day the counts start again', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, usage: { usedSeconds: 4800, meetingsUsed: 3, meetingsLimit: 5, periodEnd: END } } } }));
    expect(facts()).toEqual(['現在のプラン', '無料プラン', '今月の会議', '3 / 5 回', '今月の AI 利用時間', '1時間20分', '次のリセット', '2月1日（日本時間）']);
    // The bar says in words what it shows: it is never the only carrier.
    expect(meters()).toEqual([['今月の会議 3 / 5 回', 3, 5]]);
    expect(statuses()).toEqual([]);
  });

  it('paid plan: the time used of the limit', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, plan: 'team', usage: { usedSeconds: 3600, limitSeconds: 144_000, periodEnd: END } } } }));
    expect(facts()).toEqual(['現在のプラン', 'チームプラン', '今月の AI 利用時間', '1時間 / 40時間', '次のリセット', '2月1日（日本時間）']);
    expect(meters()).toEqual([['今月の AI 利用時間 1時間 / 40時間', 3600, 144_000]]);
    expect(statuses()).toEqual([]);
  });

  it('says in the section when the limit of the month is reached: a state, not an alarm', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, plan: 'personal', usage: { usedSeconds: 36_000, limitSeconds: 36_000, periodEnd: END } } } }));
    expect(statuses()).toEqual([TIME_LIMIT_NOTICE]);
    expect(within(section(PLAN)).getByRole('status').dataset.tone).toBe('warning');
    cleanup();
    await open(fake({ me: { ok: true, data: { ...ME, usage: { usedSeconds: 0, meetingsUsed: 5, meetingsLimit: 5, warning: 'last_one', periodEnd: END } } } }));
    expect(statuses()).toEqual([MEETING_LIMIT_NOTICE]);
  });

  it('says shortly before the limit how much is left, quietly', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, usage: { usedSeconds: 0, meetingsUsed: 4, meetingsLimit: 5, warning: 'one_left', periodEnd: END } } } }));
    expect(statuses()).toEqual(['今月の無料枠はあと 1 件です。']);
    expect(within(section(PLAN)).getByRole('status').dataset.tone).toBe('info');
    cleanup();
    await open(fake({ me: { ok: true, data: { ...ME, plan: 'personal', usage: { usedSeconds: 30_000, limitSeconds: 36_000, warning: 'hours', periodEnd: END } } } }));
    expect(statuses()).toEqual(['今月の AI 利用時間の 80% を使いました。']);
  });

  it('lists the plans with their planned prices, marks the one the account is on, and says that the prices are planned', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, plan: 'team' } } }));
    const table = within(section(PLAN)).getByRole('table', { name: 'プランの一覧' });
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['プラン', '予定価格', 'AI による整理']);
    const rows = within(table).getAllByRole('row').slice(1).map((row) => [...row.children].map((cell) => cell.textContent));
    expect(rows).toEqual([
      ['無料プラン', '¥0 / 月', 'AI が整理する会議は月 5 件まで（1 件あたり 60 分まで）'],
      ['パーソナルプラン', '¥980 / 月', 'AI の利用時間 月 10 時間'],
      ['チームプラン現在のプラン', '¥4,980 / 月', 'AI の利用時間 月 40 時間'],
      ['ビジネスプラン', '¥14,800 / 月', 'AI の利用時間 月 150 時間'],
    ]);
    expect(within(table).getAllByRole('rowheader')).toHaveLength(4);
    expect(document.getElementById(table.getAttribute('aria-describedby') as string)?.textContent).toBe('予定価格・ベータ期間中は無料でお試しいただけます（変更の可能性があります）');
    expect(within(section(PLAN)).getByText(/有料プランのお申し込みは、まだできません。/)).toBeTruthy();
    expect(within(section(PLAN)).getByRole('link', { name: '料金のページを見る' }).getAttribute('href')).toBe('/api/go/plans?from=account');
  });

  it('is the section an address with #plan leads to: brought into view once, and only when asked', async () => {
    const shown: string[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element): void {
      shown.push(this.id);
    };
    await open();
    expect(shown).toEqual([]);
    cleanup();
    render(<AccountPage client={fake().client} revealPlan />);
    await settle();
    expect(shown).toEqual(['plan']);
    expect(section(PLAN).id).toBe('plan');
  });
});

describe('signed in: paying for a plan (where payments are taken)', () => {
  const PLAN = 'プランと利用状況';
  const END = '2026-02-14T15:00:00.000Z';
  const ACTIVE: Billing = { status: 'active', currentPeriodEnd: END, cancelAtPeriodEnd: false };
  const inPlan = () => within(section(PLAN));
  const withBilling = (billing: Billing, more: Partial<Me> = {}) => fake({ me: { ok: true, data: { ...ME, billing, ...more } } });
  const rows = (): Array<Array<string | null>> => inPlan().getAllByRole('row').slice(1).map((row) => [...row.children].map((cell) => cell.textContent));
  const facts = (): string[] => [...section(PLAN).querySelectorAll('dt, dd')].map((node) => node.textContent ?? '');
  const statuses = (): string[] => inPlan().queryAllByRole('status').map((node) => node.textContent ?? '');
  const MANAGE = 'お支払いと契約の管理';

  it('the plans carry their monthly price with tax, and a button each to choose one: none for the free plan', async () => {
    await openWith({}, withBilling({}));
    const table = inPlan().getByRole('table', { name: 'プランの一覧' });
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['プラン', '月額（税込）', 'AI による整理', 'お申し込み']);
    expect(rows()).toEqual([
      ['無料プラン現在のプラン', '¥0 / 月', 'AI が整理する会議は月 5 件まで（1 件あたり 60 分まで）', ''],
      ['パーソナルプラン', '¥980 / 月', 'AI の利用時間 月 10 時間', 'このプランにする'],
      ['チームプラン', '¥4,980 / 月', 'AI の利用時間 月 40 時間', 'このプランにする'],
      ['ビジネスプラン', '¥14,800 / 月', 'AI の利用時間 月 150 時間', 'このプランにする'],
    ]);
    // Each button says which plan it is, also to somebody who does not see the row.
    expect(inPlan().getAllByRole('button', { name: /このプランにする/ }).map((entry) => entry.getAttribute('aria-label'))).toEqual(['パーソナルプラン：このプランにする', 'チームプラン：このプランにする', 'ビジネスプラン：このプランにする']);
    // Nothing is "planned" any more, and nothing asks for an address.
    expect(table.hasAttribute('aria-describedby')).toBe(false);
    expect(section(PLAN).textContent).not.toContain('予定価格');
    expect(section(PLAN).textContent).not.toContain('まだできません');
    expect(inPlan().queryByLabelText('メールアドレス')).toBeNull();
    expect(inPlan().queryByRole('heading', { name: '有料プランが始まったら知らせる' })).toBeNull();
    expect(inPlan().getByText(/お支払いはクレジットカードで、Stripe の決済ページで行います。毎月自動で更新され、いつでも解約できます。/)).toBeTruthy();
    expect(inPlan().getByRole('link', { name: '料金のページを見る' }).getAttribute('href')).toBe('/api/go/plans?from=account');
    expect(inPlan().queryByRole('button', { name: MANAGE })).toBeNull();
    expect(statuses()).toEqual([]);
  });

  it('choosing a plan asks the server for its payment page and sends the browser there', async () => {
    const h = await openWith({}, withBilling({}));
    await h.user.click(button('チームプラン：このプランにする'));
    await settle();
    expect(h.calls).toContain('checkout team');
    expect(h.went).toEqual(['https://checkout.stripe.com/c/pay/cs_1']);
    expect(inPlan().queryByRole('alert')).toBeNull();
  });

  it('while the request is on its way nothing can be chosen twice', async () => {
    const h = await openWith({}, withBilling({}));
    h.hold('checkout');
    await h.user.click(button('ビジネスプラン：このプランにする'));
    expect(inPlan().getAllByRole('button', { name: /このプランにする/ }).map((entry) => (entry as HTMLButtonElement).disabled)).toEqual([true, true, true]);
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('checkout'))).toEqual(['checkout business']);
    expect(h.went).toHaveLength(1);
  });

  it('goes nowhere but to an https address, or one of this site: anything else the server answers is a failure', async () => {
    for (const url of ['javascript:alert(1)', 'http://evil.example/pay', 'not an address']) {
      const h = await openWith({}, withBilling(ACTIVE));
      h.state.portal = { ok: true, data: url };
      await h.user.click(button(MANAGE));
      await settle();
      expect(h.went).toEqual([]);
      expect(inPlan().getByRole('alert').textContent).toBe('お支払いの管理画面を開けませんでした。通信状況を確認して、もう一度お試しください。');
      cleanup();
    }
    const h = await openWith({}, withBilling({}));
    h.state.checkout = { ok: true, data: 'javascript:alert(1)' };
    await h.user.click(button('チームプラン：このプランにする'));
    await settle();
    expect(h.went).toEqual([]);
    expect(inPlan().getByRole('alert').textContent).toBe('お申し込みの手続きを始められませんでした。通信状況を確認して、もう一度お試しください。');
    cleanup();
    // (The local development server's own pages.)
    const local = await openWith({ origin: 'http://127.0.0.1:8787' }, withBilling({}));
    local.state.checkout = { ok: true, data: 'http://127.0.0.1:8787/dev/stripe/checkout/cs_sim1' };
    await local.user.click(button('チームプラン：このプランにする'));
    await settle();
    expect(local.went).toEqual(['http://127.0.0.1:8787/dev/stripe/checkout/cs_sim1']);
  });

  it('says in words why a payment page could not be opened, and the next try clears it', async () => {
    const h = await openWith({}, withBilling({}));
    h.state.checkout = { ok: false, status: 503, code: 'busy' };
    await h.user.click(button('チームプラン：このプランにする'));
    await settle();
    expect(inPlan().getByRole('alert').textContent).toBe('お申し込みの手続きを始められませんでした。決済サービスに接続できませんでした。しばらくしてから、もう一度お試しください。');
    expect(h.went).toEqual([]);
    h.state.checkout = { ok: true, data: 'https://checkout.stripe.com/c/pay/cs_2' };
    await h.user.click(button('チームプラン：このプランにする'));
    await settle();
    expect(inPlan().queryByRole('alert')).toBeNull();
    expect(h.went).toEqual(['https://checkout.stripe.com/c/pay/cs_2']);
  });

  it('a session that ended meanwhile ends the screen', async () => {
    const h = await openWith({}, withBilling({}));
    h.state.checkout = { ok: false, status: 401 };
    await h.user.click(button('チームプラン：このプランにする'));
    await settle();
    expect(screen.getByRole('heading', { name: 'サインインしていません' })).toBeTruthy();
  });

  it('with a subscription: the day it is renewed, one button to manage it at the payment service, and no plan to choose here', async () => {
    const h = await openWith({}, withBilling(ACTIVE, { plan: 'team' }));
    expect(facts()).toEqual(['現在のプラン', 'チームプラン', '次回の更新日', '2026年2月15日（日本時間）']);
    expect(inPlan().queryByRole('button', { name: /このプランにする/ })).toBeNull();
    expect(within(inPlan().getByRole('table')).getAllByRole('columnheader')).toHaveLength(3);
    // Nothing promises a change of plan at the payment service: how a plan is changed is said instead.
    expect(inPlan().getByText('カードの変更・領収書の確認・解約は、決済サービス（Stripe）の画面で行えます。プランを変えるときは、「お支払いと契約の管理」でいまの契約を解約し、契約が終了してから、新しいプランをお申し込みください。')).toBeTruthy();
    expect(inPlan().queryByText(/プランの変更/)).toBeNull();
    expect(statuses()).toEqual([]);
    await h.user.click(button(MANAGE));
    await settle();
    expect(h.calls).toContain('portal');
    expect(h.went).toEqual(['https://billing.stripe.com/p/session/1']);
  });

  it('a failed payment is a quiet notice with what to do; the plan is still the paid one', async () => {
    await openWith({}, withBilling({ ...ACTIVE, status: 'past_due' }, { plan: 'team' }));
    expect(statuses()).toEqual(['お支払いを確認できませんでした。「お支払いと契約の管理」から、お支払い方法をご確認ください。再度のお支払いを試みている間は、いまのプランをそのままお使いいただけます。']);
    expect(inPlan().getByRole('status').dataset.tone).toBe('warning');
    expect(inPlan().queryByRole('alert')).toBeNull();
    expect(facts().slice(0, 2)).toEqual(['現在のプラン', 'チームプラン']);
    expect(button(MANAGE)).toBeTruthy();
  });

  it('a subscription that ends with the period says the day it ends', async () => {
    await openWith({}, withBilling({ ...ACTIVE, cancelAtPeriodEnd: true }, { plan: 'team' }));
    expect(facts()).toEqual(['現在のプラン', 'チームプラン', '契約の終了日', '2026年2月15日（日本時間）']);
    expect(statuses()).toEqual(['いまのプランは 2026年2月15日（日本時間）に終了し、そのあとは無料プランに戻ります。続ける場合は、「お支払いと契約の管理」から解約を取り消せます。']);
    expect(inPlan().getByRole('status').dataset.tone).toBe('info');
  });

  it('after the end: the plans can be chosen again, and the invoices are still a button away', async () => {
    await openWith({}, withBilling({ ...ACTIVE, status: 'canceled' }));
    expect(inPlan().getAllByRole('button', { name: /このプランにする/ })).toHaveLength(3);
    expect(button(MANAGE)).toBeTruthy();
    expect(facts()).toEqual(['現在のプラン', '無料プラン']);
    expect(statuses()).toEqual([]);
  });

  it('the plan the account is on by the operator\'s word has no button either', async () => {
    await openWith({}, withBilling({}, { plan: 'team' }));
    expect(inPlan().getAllByRole('button', { name: /このプランにする/ }).map((entry) => entry.getAttribute('aria-label'))).toEqual(['パーソナルプラン：このプランにする', 'ビジネスプラン：このプランにする']);
  });

  it('a member is told who can do it, and is offered nothing to press', async () => {
    await openWith({}, withBilling({ ...ACTIVE, status: 'past_due' }, { role: 'member', plan: 'team' }));
    expect(inPlan().queryByRole('button', { name: /このプランにする/ })).toBeNull();
    expect(inPlan().queryByRole('button', { name: MANAGE })).toBeNull();
    expect(inPlan().getByText('プランの申し込み・解約は、アカウントのオーナーが行えます。')).toBeTruthy();
    // The owner's business stays the owner's: no notice about the payment.
    expect(statuses()).toEqual([]);
    expect(within(inPlan().getByRole('table')).getAllByRole('columnheader')).toHaveLength(3);
    cleanup();
    // (An owner is not told so.)
    await openWith({}, withBilling({}));
    expect(inPlan().queryByText(/アカウントのオーナーが行えます/)).toBeNull();
  });

  it('coming back from the payment page says what happened there, once, in the section', async () => {
    await openWith({ checkout: CHECKOUT_DONE }, withBilling({}));
    expect(statuses()).toEqual([CHECKOUT_DONE]);
    cleanup();
    await openWith({ checkout: CHECKOUT_CANCELLED }, withBilling({}));
    expect(statuses()).toEqual([CHECKOUT_CANCELLED]);
  });

  it('somebody who left an address before payments began still sees it, and can take it back', async () => {
    const h = await openWith({}, withBilling({}, { planInterest: { email: 'h***@example.com', registeredAt: '2026-12-10T00:00:00.000Z' } }));
    expect(inPlan().getByText(/h\*\*\*@example.com/)).toBeTruthy();
    await h.user.click(button('取り消す'));
    await settle();
    expect(h.calls).toContain('withdraw');
    // Taken back, there is no form to leave one again.
    expect(inPlan().queryByLabelText('メールアドレス')).toBeNull();
    expect(inPlan().queryByRole('button', { name: '取り消す' })).toBeNull();
    expect(statuses()).toEqual(['お知らせの登録を取り消しました。保存していたメールアドレスは削除しました。']);
  });

  it('where no payment is taken nothing of this is there', async () => {
    await openWith({ checkout: CHECKOUT_DONE });
    expect(inPlan().queryByRole('button', { name: /このプランにする/ })).toBeNull();
    expect(inPlan().queryByRole('button', { name: MANAGE })).toBeNull();
    expect(inPlan().queryByText(/アカウントのオーナーが行えます/)).toBeNull();
    expect(section(PLAN).textContent).toContain('予定価格');
    expect(inPlan().getByLabelText('メールアドレス')).toBeTruthy();
    expect(statuses()).toEqual([]);
  });
});

describe('signed in: asking to be told when paid plans begin', () => {
  const PLAN = 'プランと利用状況';
  const inPlan = () => within(section(PLAN));
  const emailBox = (): HTMLInputElement => inPlan().getByLabelText('メールアドレス') as HTMLInputElement;
  const REGISTERED: PlanInterest = { email: 'h***@example.com', plan: 'team', registeredAt: '2026-12-10T00:00:00.000Z' };

  it('offers a small form: an e-mail field, an optional plan, what the address is used for, and one button', async () => {
    await open();
    expect(inPlan().getByRole('heading', { level: 3, name: '有料プランが始まったら知らせる' })).toBeTruthy();
    const box = emailBox();
    expect([box.type, box.required, box.maxLength, box.autocomplete]).toEqual(['email', true, 254, 'email']);
    const select = inPlan().getByLabelText('関心のあるプラン（任意）') as HTMLSelectElement;
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([['', 'まだ決めていない'], ['personal', 'パーソナルプラン'], ['team', 'チームプラン'], ['business', 'ビジネスプラン']]);
    expect(inPlan().getByText('入力したメールアドレスは、有料プランの開始をお知らせするためだけに保存します。いつでも取り消せます。')).toBeTruthy();
    // Nothing to send yet.
    expect((button('知らせてもらう') as HTMLButtonElement).disabled).toBe(true);
    expect(inPlan().queryByRole('status')).toBeNull();
    expect(inPlan().queryByRole('alert')).toBeNull();
  });

  it('sends the address and the plan, and then shows the address masked, as the server answered, with the way to take it back', async () => {
    const h = await open();
    h.state.interest = { ok: true, data: REGISTERED };
    await h.user.type(emailBox(), 'hanako@example.com');
    await h.user.selectOptions(inPlan().getByLabelText('関心のあるプラン（任意）'), 'team');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(h.calls).toContain('interest hanako@example.com team');
    expect(inPlan().getByRole('status').textContent).toBe('h***@example.com に、有料プランの開始をお知らせします。関心のあるプラン：チームプラン。');
    expect(inPlan().queryByLabelText('メールアドレス')).toBeNull();
    expect(section(PLAN).textContent).not.toContain('hanako');
    expect(button('取り消す')).toBeTruthy();
  });

  it('is sent by the form itself (Enter in the field), without the page being loaded anew', async () => {
    const h = await open();
    await h.user.type(emailBox(), 'hanako@example.com');
    expect(fireEvent.submit(emailBox().closest('form') as HTMLFormElement)).toBe(false);
    await settle();
    expect(h.calls).toContain('interest hanako@example.com');
  });

  it('sends no plan when none was chosen, and says nothing of one afterwards', async () => {
    const h = await open();
    await h.user.type(emailBox(), 'hanako@example.com');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(h.calls).toContain('interest hanako@example.com');
    expect(inPlan().getByRole('status').textContent).toBe('h***@example.com に、有料プランの開始をお知らせします。');
  });

  it('shows what is registered when the screen opens, and takes it back at once on request', async () => {
    const h = await open(fake({ me: { ok: true, data: { ...ME, planInterest: REGISTERED } } }));
    expect(inPlan().getByRole('status').textContent).toContain('h***@example.com');
    expect(inPlan().queryByLabelText('メールアドレス')).toBeNull();
    await h.user.click(button('取り消す'));
    await settle();
    expect(h.calls).toContain('withdraw');
    expect(inPlan().getByRole('status').textContent).toBe('お知らせの登録を取り消しました。保存していたメールアドレスは削除しました。');
    expect(emailBox().value).toBe('');
    expect(section(PLAN).textContent).not.toContain('h***@example.com');
    // An address the server does not take: that is what is said now, and no longer that something was taken back.
    h.state.interest = { ok: false, status: 400, code: 'invalid' };
    await h.user.type(emailBox(), 'hanako');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(inPlan().queryByRole('status')).toBeNull();
    expect(inPlan().getByRole('alert').textContent).toContain('形式を確認');
    h.state.interest = { ok: true, data: { email: 'h***@example.com', registeredAt: REGISTERED.registeredAt } };
    await h.user.clear(emailBox());
    await h.user.type(emailBox(), 'hanako@example.com');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(inPlan().getAllByRole('status').map((node) => node.textContent)).toEqual(['h***@example.com に、有料プランの開始をお知らせします。']);
  });

  it('says at the field when the server did not take the address, keeps what was typed, and clears the message when it is taken', async () => {
    const h = await open();
    h.state.interest = { ok: false, status: 400, code: 'invalid' };
    await h.user.type(emailBox(), 'hanako@example');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(inPlan().getByRole('alert').textContent).toBe('メールアドレスの形式を確認してください（例：name@example.com）。');
    expect([emailBox().getAttribute('aria-invalid'), emailBox().value]).toEqual(['true', 'hanako@example']);
    expect(document.getElementById(emailBox().getAttribute('aria-describedby') as string)?.textContent).toContain('形式を確認');
    h.state.interest = { ok: true, data: REGISTERED };
    await h.user.type(emailBox(), '.com');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(inPlan().queryByRole('alert')).toBeNull();
    expect(inPlan().getByRole('status').textContent).toContain('h***@example.com');
  });

  it('says under the form when the request failed for another reason, and that is gone after one that worked', async () => {
    const h = await open();
    h.state.interest = { ok: false, status: 503 };
    await h.user.type(emailBox(), 'hanako@example.com');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(inPlan().getByRole('alert').textContent).toBe('お知らせの登録ができませんでした。Notion かサーバーが混み合っています。しばらくしてから、もう一度お試しください。');
    expect(emailBox().getAttribute('aria-invalid')).toBeNull();
    expect(emailBox().value).toBe('hanako@example.com');
    h.state.interest = { ok: false, status: 400 };
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(inPlan().getAllByRole('alert').map((node) => node.textContent)).toEqual(['メールアドレスの形式を確認してください（例：name@example.com）。']);
    h.state.interest = { ok: true, data: REGISTERED };
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(inPlan().queryByRole('alert')).toBeNull();
  });

  it('says when taking it back failed, and what is registered stays shown; a later success clears the message', async () => {
    const h = await open(fake({ me: { ok: true, data: { ...ME, planInterest: REGISTERED } } }));
    h.state.withdraw = { ok: false, status: 0 };
    await h.user.click(button('取り消す'));
    await settle();
    expect(inPlan().getByRole('alert').textContent).toBe('お知らせの登録を取り消せませんでした。通信状況を確認して、もう一度お試しください。');
    expect(inPlan().getByRole('status').textContent).toContain('h***@example.com');
    h.state.withdraw = { ok: true, data: null };
    await h.user.click(button('取り消す'));
    await settle();
    expect(inPlan().queryByRole('alert')).toBeNull();
  });

  it('ends the screen when the session is over', async () => {
    const h = await open();
    h.state.interest = { ok: false, status: 401 };
    await h.user.type(emailBox(), 'hanako@example.com');
    await h.user.click(button('知らせてもらう'));
    await settle();
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
  });

  it('cannot be sent twice while a request is on its way, for the form and for taking it back', async () => {
    const h = await open();
    await h.user.type(emailBox(), 'hanako@example.com');
    h.hold('interest');
    await h.user.click(button('知らせてもらう'));
    expect((button('知らせてもらう') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    h.hold('withdraw');
    await h.user.click(button('取り消す'));
    expect((button('取り消す') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect((button('知らせてもらう') as HTMLButtonElement).disabled).toBe(true);
    expect(h.calls.filter((call) => call.startsWith('interest') || call === 'withdraw')).toEqual(['interest hanako@example.com', 'withdraw']);
  });
});

describe('signed in', () => {
  it('shows the name, the plan and the connection', async () => {
    await open();
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
    expect(within(section('サインイン中')).getByText('田中 花子')).toBeTruthy();
    expect(within(section('サインイン中')).getByText('無料プラン')).toBeTruthy();
    const connection = section('Notion との接続');
    expect(within(connection).getByText('接続されています')).toBeTruthy();
    expect(within(connection).getByRole('link', { name: 'Notion に接続し直す' }).getAttribute('href')).toBe('/oauth/notion/start');
    expect(screen.queryByText(/使えません/)).toBeNull();
    expect((button('サインアウト') as HTMLButtonElement).disabled).toBe(false);
  });
  it('says so when the name is empty', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, name: '' } } }));
    expect(within(section('サインイン中')).getByText('（名前なし）')).toBeTruthy();
  });
  it('offers to connect when Notion is not connected, and has nothing to disconnect', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, notionConnected: false } } }));
    const connection = section('Notion との接続');
    expect(within(connection).getByText('接続されていません')).toBeTruthy();
    expect(within(connection).getByRole('link', { name: 'Notion に接続する' }).getAttribute('href')).toBe('/oauth/notion/start');
    expect(within(connection).queryByRole('button')).toBeNull();
    expect(connection.textContent).toContain('接続し直すまで読み取れません');
  });
  it('leaves the signed-out view when any request answers 401, with the reason', async () => {
    const h = await open();
    h.state.add = { ok: false, status: 401, code: 'unauthorized' };
    await h.user.type(screen.getByLabelText('Notion ページの URL または ID'), 'x');
    await h.user.click(button('登録'));
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('有効期限が切れました');
    expect(screen.queryByRole('region', { name: '登録したページ' })).toBeNull();
  });
  it.each([
    ['the list of pages', { pages: { ok: false, status: 401 } }],
    ['the list of meetings', { meetings: [{ ok: false, status: 401 }] }],
  ] as const)('leaves the signed-in view when %s answers 401', async (_name, change) => {
    await open(fake(change as never));
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
  });
});

describe('watched pages', () => {
  it('lists them with a link to Notion and the day they were added', async () => {
    await open(fake({ pages: { ok: true, data: [page(1), page(2)] } }));
    const pages = section('登録したページ');
    const links = within(pages).getAllByRole('link', { name: 'Notion のページを開く' }) as HTMLAnchorElement[];
    expect(links.map((link) => link.href)).toEqual([page(1).notionUrl, page(2).notionUrl]);
    for (const link of links) expect([link.target, link.rel]).toEqual(['_blank', 'noopener noreferrer']);
    expect(within(pages).getAllByText('12月1日（火）', { exact: false })).toHaveLength(2);
    expect(pages.textContent).toContain(page(1).pageId);
  });
  it('names the link after the title of a page that has one, as text, and keeps the generic name for one that has none', async () => {
    await open(fake({ pages: { ok: true, data: [{ ...page(1), title: '週次の定例' }, { ...page(2), title: '<img src=x onerror=alert(1)>' }, page(3)] } }));
    const pages = section('登録したページ');
    const links = within(pages).getAllByRole('link') as HTMLAnchorElement[];
    expect(links.map((link) => [link.textContent, link.href])).toEqual([
      ['週次の定例', page(1).notionUrl],
      ['<img src=x onerror=alert(1)>', page(2).notionUrl],
      ['Notion のページを開く', page(3).notionUrl],
    ]);
    expect(within(pages).getByRole('link', { name: '週次の定例' })).toBeTruthy();
    expect(pages.querySelector('img')).toBeNull();
    expect(pages.textContent).toContain(page(1).pageId);
  });
  it('shows an empty state', async () => {
    await open();
    expect(within(section('登録したページ')).getByText('登録したページはまだありません。')).toBeTruthy();
  });
  it('renders an address that is not Notion\'s as text, never as a link', async () => {
    await open(fake({ pages: { ok: true, data: [page(1, 'https://evil.example/x'), page(2, 'javascript:alert(1)')] } }));
    expect(within(section('登録したページ')).queryByRole('link')).toBeNull();
    expect(section('登録したページ').querySelector('a')).toBeNull();
    expect(within(section('登録したページ')).getAllByText('Notion のページを開く')).toHaveLength(2);
  });
  it('registers what was pasted and shows it, emptying the box', async () => {
    const h = await open();
    const box = screen.getByLabelText('Notion ページの URL または ID') as HTMLInputElement;
    expect((button('登録') as HTMLButtonElement).disabled).toBe(true);
    await h.user.type(box, '  https://www.notion.so/x ');
    expect((button('登録') as HTMLButtonElement).disabled).toBe(false);
    await h.user.click(button('登録'));
    expect(h.calls).toContain('add   https://www.notion.so/x ');
    expect(within(section('登録したページ')).getByRole('link', { name: 'Notion のページを開く' })).toBeTruthy();
    expect(box.value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('submits with the Enter key', async () => {
    const h = await open();
    await h.user.type(screen.getByLabelText('Notion ページの URL または ID'), 'abc{Enter}');
    expect(h.calls).toContain('add abc');
  });
  it('does not let the browser send the form itself', async () => {
    await open();
    const form = screen.getByLabelText('Notion ページの URL または ID').closest('form') as HTMLFormElement;
    expect(fireEvent.submit(form)).toBe(false);
  });
  it('cannot be sent twice while the request is on its way', async () => {
    const h = await open();
    h.hold();
    await h.user.type(screen.getByLabelText('Notion ページの URL または ID'), 'abc');
    await h.user.click(button('登録'));
    expect((button('登録') as HTMLButtonElement).disabled).toBe(true);
    await h.user.type(screen.getByLabelText('Notion ページの URL または ID'), '{Enter}');
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('add'))).toEqual(['add abc']);
  });
  it('can be sent again once a request failed', async () => {
    const h = await open();
    h.state.add = { ok: false, status: 503 };
    await h.user.type(screen.getByLabelText('Notion ページの URL または ID'), 'abc');
    await h.user.click(button('登録'));
    expect((button('登録') as HTMLButtonElement).disabled).toBe(false);
  });
  it('shows that the list is loading while it is on its way', async () => {
    const h = await open(fake(), 'pages');
    expect(within(section('登録したページ')).getByText('読み込み中…')).toBeTruthy();
    expect(within(section('登録したページ')).queryByText('登録したページはまだありません。')).toBeNull();
    await h.release();
    expect(within(section('登録したページ')).queryByText('読み込み中…')).toBeNull();
    expect(within(section('登録したページ')).getByText('登録したページはまだありません。')).toBeTruthy();
  });
  it('does not submit a box with only spaces', async () => {
    const h = await open();
    await h.user.type(screen.getByLabelText('Notion ページの URL または ID'), '   {Enter}');
    expect(h.calls.some((call) => call.startsWith('add'))).toBe(false);
  });
  it.each([
    [{ status: 400, code: 'invalid' }, 'URL かページ ID'],
    [{ status: 404, code: 'not_found' }, '「共有」'],
    [{ status: 409, code: 'conflict' }, 'このページは登録できません'],
    [{ status: 409, code: 'full' }, '20 件まで'],
    [{ status: 503, code: 'busy' }, 'もう一度'],
    [{ status: 0 }, '通信状況'],
  ])('words the refusal %j and keeps what was typed', async (refusal, text) => {
    const h = await open();
    h.state.add = { ok: false, ...refusal };
    const box = screen.getByLabelText('Notion ページの URL または ID') as HTMLInputElement;
    await h.user.type(box, 'abc');
    await h.user.click(button('登録'));
    expect(screen.getByRole('alert').textContent).toContain(text);
    expect(box.value).toBe('abc');
    expect(screen.queryByRole('region', { name: '登録したページ' })).toBeTruthy();
  });
  it('clears the message once a later try works', async () => {
    const h = await open();
    h.state.add = { ok: false, status: 400 };
    await h.user.type(screen.getByLabelText('Notion ページの URL または ID'), 'abc');
    await h.user.click(button('登録'));
    expect(screen.getByRole('alert')).toBeTruthy();
    h.state.add = undefined;
    await h.user.click(button('登録'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('says the list could not be loaded, instead of loading for ever', async () => {
    await open(fake({ pages: { ok: false, status: 500 } }));
    expect(within(section('登録したページ')).getByRole('alert').textContent).toContain('読み込めませんでした');
    expect(within(section('登録したページ')).queryByText('読み込み中…')).toBeNull();
  });
  it('asks before removing, and removing is cancelled by "やめる"', async () => {
    const h = await open(fake({ pages: { ok: true, data: [page(1)] } }));
    await h.user.click(button(/登録を外す/));
    const ask = screen.getByRole('group', { name: '登録を外す確認' });
    expect(ask.textContent).toContain('会議ボードが作られなくなります');
    expect(h.calls.some((call) => call.startsWith('remove'))).toBe(false);
    await h.user.click(within(ask).getByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('group', { name: '登録を外す確認' })).toBeNull();
    expect(h.calls.some((call) => call.startsWith('remove'))).toBe(false);
    expect(button(/登録を外す/)).toBeTruthy();
  });
  it('removes the page once confirmed', async () => {
    const h = await open(fake({ pages: { ok: true, data: [page(1)] } }));
    await h.user.click(button(/登録を外す/));
    await h.user.click(within(screen.getByRole('group', { name: '登録を外す確認' })).getByRole('button', { name: '外す' }));
    expect(h.calls).toContain(`remove ${page(1).pageId}`);
    expect(within(section('登録したページ')).getByText('登録したページはまだありません。')).toBeTruthy();
    expect(screen.queryByRole('group', { name: '登録を外す確認' })).toBeNull();
  });
  it('cannot be sent twice while the removal is on its way', async () => {
    const h = await open(fake({ pages: { ok: true, data: [page(1)] } }));
    await h.user.click(button(/登録を外す/));
    h.hold();
    await h.user.click(button('外す'));
    expect((button('外す') as HTMLButtonElement).disabled).toBe(true);
    expect((button('やめる') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('remove'))).toHaveLength(1);
  });
  it('confirms for the page asked about only', async () => {
    const h = await open(fake({ pages: { ok: true, data: [page(1), page(2)] } }));
    await h.user.click(screen.getByRole('button', { name: `ページ ${page(2).pageId} の登録を外す` }));
    expect(screen.getAllByRole('group', { name: '登録を外す確認' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /の登録を外す/ })).toHaveLength(1);
    await h.user.click(screen.getByRole('button', { name: '外す' }));
    expect(h.calls).toContain(`remove ${page(2).pageId}`);
  });
  it('says so when removing fails, and reloads the list when the page was not there', async () => {
    const h = await open(fake({ pages: { ok: true, data: [page(1)] } }));
    h.state.remove = { ok: false, status: 503 };
    await h.user.click(button(/登録を外す/));
    await h.user.click(button('外す'));
    expect(within(section('登録したページ')).getByRole('alert').textContent).toContain('混み合って');
    expect(screen.queryByRole('group', { name: '登録を外す確認' })).toBeNull();
    expect(h.calls.filter((call) => call === 'pages')).toHaveLength(1);
    h.state.remove = { ok: false, status: 404 };
    h.state.pages = { ok: true, data: [] };
    await h.user.click(button(/登録を外す/));
    await h.user.click(button('外す'));
    expect(within(section('登録したページ')).getByRole('alert').textContent).toContain('すでに登録されていません');
    expect(h.calls.filter((call) => call === 'pages')).toHaveLength(2);
    expect(within(section('登録したページ')).getByText('登録したページはまだありません。')).toBeTruthy();
  });
  it('keeps the list as it is when the page was gone and the list cannot be read again', async () => {
    const h = await open(fake({ pages: { ok: true, data: [page(1)] } }));
    h.state.remove = { ok: false, status: 404 };
    h.state.pages = { ok: false, status: 500 };
    await h.user.click(button(/登録を外す/));
    await h.user.click(button('外す'));
    expect(within(section('登録したページ')).getAllByRole('link')).toHaveLength(1);
    expect(within(section('登録したページ')).getByRole('alert').textContent).toContain('すでに登録されていません');
  });
});

describe('my meetings', () => {
  it('says once that the board link is in the Notion page, and shows an empty state', async () => {
    await open();
    const meetings = section('自分の会議');
    expect(meetings.textContent).toContain('会議ボードへのリンクは、その Notion ページの中にあります');
    expect(within(meetings).getByText(/まだ会議がありません/)).toBeTruthy();
    expect(within(meetings).queryByRole('button')).toBeNull();
    expect(within(meetings).queryByRole('list')).toBeNull();
  });
  it('lists the meetings with links to their Notion pages, their state and date', async () => {
    await open(fake({ meetings: [{ ok: true, data: { meetings: [meeting(1), meeting(2, { state: 'live', title: '' })] } }] }));
    const meetings = section('自分の会議');
    const link = within(meetings).getByRole('link', { name: '定例 1' }) as HTMLAnchorElement;
    expect([link.href, link.target, link.rel]).toEqual([meeting(1).notionUrl, '_blank', 'noopener noreferrer']);
    expect(within(meetings).getByRole('link', { name: '（無題の会議）' })).toBeTruthy();
    expect(within(meetings).queryByText(/まだ会議がありません/)).toBeNull();
    expect(meetings.textContent).toContain('終了 ・ 12月2日（水）');
    expect(meetings.textContent).toContain('進行中 ・');
    expect(within(meetings).queryByRole('button')).toBeNull();
  });
  it('shows a title as text, never as markup, and a bad address not as a link', async () => {
    await open(fake({ meetings: [{ ok: true, data: { meetings: [meeting(1, { title: '<img src=x onerror=alert(1)>', notionUrl: 'https://evil.example/' })] } }] }));
    const meetings = section('自分の会議');
    expect(within(meetings).getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(meetings.querySelector('img')).toBeNull();
    expect(within(meetings).queryByRole('link')).toBeNull();
    expect(meetings.querySelector('a')).toBeNull();
  });
  it('pages on with "もっと見る" until the last page', async () => {
    const h = await open(fake({ meetings: [{ ok: true, data: { meetings: [meeting(1)], next: 'c2' } }, { ok: true, data: { meetings: [meeting(2)], next: 'c3' } }, { ok: true, data: { meetings: [meeting(3)] } }] }));
    expect(h.calls.filter((call) => call.startsWith('meetings'))).toEqual(['meetings']);
    await h.user.click(button('もっと見る'));
    expect(within(section('自分の会議')).getAllByRole('link').map((link) => link.textContent)).toEqual(['定例 1', '定例 2']);
    await h.user.click(button('もっと見る'));
    expect(h.calls.filter((call) => call.startsWith('meetings'))).toEqual(['meetings', 'meetings c2', 'meetings c3']);
    expect(within(section('自分の会議')).getAllByRole('link').map((link) => link.textContent)).toEqual(['定例 1', '定例 2', '定例 3']);
    expect(within(section('自分の会議')).queryByRole('button')).toBeNull();
  });
  it('keeps what is shown when the next page fails, and tries again', async () => {
    const h = await open(fake({ meetings: [{ ok: true, data: { meetings: [meeting(1)], next: 'c2' } }, { ok: false, status: 503 }, { ok: true, data: { meetings: [meeting(2)] } }] }));
    await h.user.click(button('もっと見る'));
    expect(within(section('自分の会議')).getByRole('alert').textContent).toContain('混み合って');
    expect(within(section('自分の会議')).getAllByRole('link')).toHaveLength(1);
    expect(within(section('自分の会議')).queryByRole('button', { name: 'もう一度試す' })).toBeNull();
    await h.user.click(button('もっと見る'));
    expect(within(section('自分の会議')).queryByRole('alert')).toBeNull();
    expect(within(section('自分の会議')).getAllByRole('link')).toHaveLength(2);
  });
  it('says the first page could not be loaded and tries again on request', async () => {
    const h = await open(fake({ meetings: [{ ok: false, status: 500 }, { ok: true, data: { meetings: [meeting(1)] } }] }));
    expect(within(section('自分の会議')).getByRole('alert').textContent).toContain('会議の一覧を読み込めませんでした');
    expect(within(section('自分の会議')).queryByText('読み込み中…')).toBeNull();
    await h.user.click(button('もう一度試す'));
    expect(within(section('自分の会議')).getAllByRole('link')).toHaveLength(1);
    expect(h.calls.filter((call) => call === 'meetings')).toHaveLength(2);
  });
  it('shows loading while the first page is on its way, with no empty state and no button', async () => {
    const h = await open(fake({ meetings: [{ ok: true, data: { meetings: [meeting(1)], next: 'c2' } }] }), 'meetings');
    expect(within(section('自分の会議')).getByText('読み込み中…')).toBeTruthy();
    expect(within(section('自分の会議')).queryByText(/まだ会議がありません/)).toBeNull();
    expect(within(section('自分の会議')).queryByRole('button')).toBeNull();
    await h.release();
    expect(within(section('自分の会議')).queryByText('読み込み中…')).toBeNull();
    expect(within(section('自分の会議')).getByRole('button', { name: 'もっと見る' })).toBeTruthy();
  });
  it('does not ask for the next page twice while one is on its way', async () => {
    const h = await open(fake({ meetings: [{ ok: true, data: { meetings: [meeting(1)], next: 'c2' } }, { ok: true, data: { meetings: [meeting(2)] } }] }));
    h.hold('meetings');
    await h.user.click(button('もっと見る'));
    expect((button('もっと見る') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'meetings c2')).toHaveLength(1);
  });
  it('does not ask for the first page twice while it is on its way', async () => {
    const h = await open(fake({ meetings: [{ ok: false, status: 500 }, { ok: true, data: { meetings: [meeting(1)] } }] }));
    h.hold('meetings');
    await h.user.click(button('もう一度試す'));
    expect((button('もう一度試す') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
  });
});

describe('leaving', () => {
  it('signs out and shows the signed-out view with a word on it', async () => {
    const h = await open();
    await h.user.click(button('サインアウト'));
    expect(h.calls).toContain('signOut');
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('サインアウトしました。');
    expect(screen.getByRole('link', { name: 'Notion でサインイン' })).toBeTruthy();
  });
  it('cannot sign out twice, or delete while signing out', async () => {
    const h = await open();
    h.hold('signOut');
    await h.user.click(button('サインアウト'));
    expect((button('サインアウト') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'signOut')).toHaveLength(1);
  });
  it('says so when signing out failed, and stays signed in', async () => {
    const h = await open();
    h.state.out = { ok: false, status: 0 };
    await h.user.click(button('サインアウト'));
    expect(within(section('サインアウトと削除')).getByRole('alert').textContent).toContain('サインアウトできませんでした');
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
  });
  it('asks before disconnecting Notion, saying that the pages stay registered but are no longer read', async () => {
    const h = await open();
    await h.user.click(button('接続を外す'));
    const ask = screen.getByRole('group', { name: 'Notion との接続を外しますか？' });
    expect(ask.textContent).toContain('あなたが読み取り担当のページはそのまま残りますが');
    expect(ask.textContent).toContain('ほかのメンバーが担当を引き継ぐまで');
    expect(ask.textContent).toContain('読み取られません');
    expect(h.calls).not.toContain('disconnect');
    await h.user.click(within(ask).getByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('group', { name: 'Notion との接続を外しますか？' })).toBeNull();
    expect(h.calls).not.toContain('disconnect');
  });
  it('disconnects Notion once confirmed, and shows the connection as gone', async () => {
    const h = await open();
    await h.user.click(button('接続を外す'));
    await h.user.click(within(screen.getByRole('group', { name: 'Notion との接続を外しますか？' })).getByRole('button', { name: '接続を外す' }));
    expect(h.calls).toContain('disconnect');
    expect(within(section('Notion との接続')).getByText('接続されていません')).toBeTruthy();
    expect(within(section('Notion との接続')).queryByRole('button')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
    expect(within(section('サインイン中')).getByText('田中 花子')).toBeTruthy();
    expect(within(section('サインイン中')).getByText('無料プラン')).toBeTruthy();
  });
  it('cannot be confirmed twice while disconnecting', async () => {
    const h = await open();
    await h.user.click(button('接続を外す'));
    h.hold('disconnect');
    const ask = screen.getByRole('group', { name: 'Notion との接続を外しますか？' });
    await h.user.click(within(ask).getByRole('button', { name: '接続を外す' }));
    expect((within(ask).getByRole('button', { name: '接続を外す' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(ask).getByRole('button', { name: 'やめる' }) as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'disconnect')).toHaveLength(1);
  });
  it('says so when disconnecting failed', async () => {
    const h = await open();
    h.state.disconnect = { ok: false, status: 500 };
    await h.user.click(button('接続を外す'));
    await h.user.click(within(screen.getByRole('group', { name: 'Notion との接続を外しますか？' })).getByRole('button', { name: '接続を外す' }));
    expect(within(section('Notion との接続')).getByRole('alert').textContent).toContain('Notion との接続を外せませんでした');
    expect(within(section('Notion との接続')).getByText('接続されています')).toBeTruthy();
  });
  it('schedules the deletion only after the word is typed, having said what goes, how many boards, and that it can be cancelled', async () => {
    const h = await open();
    expect(h.calls).not.toContain('preview');
    await h.user.click(button('アカウントを削除する'));
    const ask = screen.getByRole('group', { name: 'アカウントの削除を予約しますか？' });
    expect(ask.textContent).toContain('30 日後');
    expect(ask.textContent).toContain('元に戻せなくなります');
    expect(ask.textContent).toContain('登録ページ');
    expect(ask.textContent).toContain('取り消せます');
    expect(ask.textContent).toContain('失われる会議ボード：12 件');
    expect(h.calls.filter((call) => call === 'preview')).toHaveLength(1);
    const confirm = within(ask).getByRole('button', { name: '削除を予約する' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    const box = within(ask).getByLabelText('確認のため「削除」と入力してください');
    await h.user.type(box, '削');
    expect(confirm.disabled).toBe(true);
    await h.user.type(box, '除');
    expect(confirm.disabled).toBe(false);
    expect(h.calls).not.toContain('delete');
    await h.user.click(confirm);
    expect(h.calls).toContain('delete');
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe(scheduledNotice({ purgeAt: '2027-01-18T03:00:00.000Z', boards: 12, more: false }));
  });
  it('asks without the number of boards while the server has not said it, or cannot', async () => {
    const h = await open();
    h.state.preview = { ok: false, status: 500 };
    await h.user.click(button('アカウントを削除する'));
    const ask = screen.getByRole('group', { name: 'アカウントの削除を予約しますか？' });
    expect(ask.textContent).toContain('失われる会議ボードの件数は、いま確認できませんでした。');
    expect(ask.textContent).not.toContain('件 ');
    expect(within(section('サインアウトと削除')).queryByRole('alert')).toBeNull();
    cleanup();
    const waiting = await open();
    waiting.hold('preview');
    await waiting.user.click(button('アカウントを削除する'));
    expect(screen.getByRole('group', { name: 'アカウントの削除を予約しますか？' }).textContent).not.toContain('失われる会議ボード');
    await waiting.release();
    expect(screen.getByRole('group', { name: 'アカウントの削除を予約しますか？' }).textContent).not.toContain('確認できませんでした');
  });
  it('cannot be scheduled twice while the request is on its way', async () => {
    const h = await open();
    await h.user.click(button('アカウントを削除する'));
    await h.user.type(screen.getByLabelText('確認のため「削除」と入力してください'), '削除');
    h.hold('delete');
    await h.user.click(button('削除を予約する'));
    expect((button('削除を予約する') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'delete')).toHaveLength(1);
  });
  it('can be called off, and says so when scheduling failed', async () => {
    const h = await open();
    await h.user.click(button('アカウントを削除する'));
    await h.user.click(within(screen.getByRole('group', { name: 'アカウントの削除を予約しますか？' })).getByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('group', { name: 'アカウントの削除を予約しますか？' })).toBeNull();
    h.state.del = { ok: false, status: 503 };
    await h.user.click(button('アカウントを削除する'));
    await h.user.type(screen.getByLabelText('確認のため「削除」と入力してください'), ' 削除 ');
    await h.user.click(button('削除を予約する'));
    expect(within(section('サインアウトと削除')).getByRole('alert').textContent).toContain('アカウントを削除できませんでした');
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
  });
  it('offers the deletion to an owner only', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, role: 'member' } } }));
    const leave = section('サインアウトと削除');
    expect(within(leave).queryByRole('button', { name: 'アカウントを削除する' })).toBeNull();
    expect(leave.textContent).toContain('アカウントの削除は、オーナーだけができます。');
    expect(within(leave).getByRole('button', { name: 'サインアウト' })).toBeTruthy();
  });
  it('does not tell an owner that only owners may delete', async () => {
    await open();
    expect(section('サインアウトと削除').textContent).not.toContain('オーナーだけ');
  });
});

const AS_MEMBER: Me = { ...ME, id: 'u2', name: '佐藤 次郎', role: 'member' };
const TEAM = { ok: true, data: [MEMBER, COLLEAGUE] } as Result<Member[]>;

describe('the members of the account', () => {
  const card = (): HTMLElement => section('メンバー');
  it('lists them with their role and the day they joined, marking the person, and says what the roles may do', async () => {
    const h = await open(fake({ members: TEAM }));
    const items = within(card()).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([expect.stringContaining('田中 花子（あなた）'), expect.stringContaining('佐藤 次郎')]);
    expect(items[1]?.textContent).not.toContain('（あなた）');
    expect(items[0]?.textContent).toContain('オーナー ・ 11月1日（日）');
    expect(items[0]?.textContent).toContain('に参加');
    expect(items[1]?.textContent).toContain('メンバー ・ 11月2日（月）');
    expect(card().textContent).toContain('最大 50 人まで');
    expect(within(card()).queryByText('読み込み中…')).toBeNull();
    expect(within(card()).queryByRole('alert')).toBeNull();
    expect(h.calls.filter((call) => call === 'members')).toHaveLength(1);
    expect(h.calls.filter((call) => call === 'invites')).toHaveLength(1);
  });
  it('shows a member without a name or a day as such', async () => {
    await open(fake({ members: { ok: true, data: [MEMBER, { ...COLLEAGUE, name: '', joinedAt: '' }] } }));
    const item = within(card()).getAllByRole('listitem')[1] as HTMLElement;
    expect(item.textContent).toContain('（名前なし）');
    expect(item.textContent).not.toContain('に参加');
    expect(item.textContent).not.toContain('・');
    expect(within(item).getByRole('button', { name: '（名前なし） をオーナーにする' })).toBeTruthy();
    await userEvent.setup().click(within(item).getByRole('button', { name: '外す' }));
    expect(screen.getByRole('group', { name: '（名前なし） をアカウントから外しますか？' })).toBeTruthy();
  });
  it('shows that the list is loading, and says so when it cannot be loaded', async () => {
    const h = await open(fake(), 'members');
    expect(within(card()).getByText('読み込み中…')).toBeTruthy();
    expect(within(card()).queryByRole('list')).toBeNull();
    h.state.members = { ok: false, status: 500 };
    await h.release();
    expect(within(card()).queryByText('読み込み中…')).toBeNull();
    expect(within(card()).getByRole('alert').textContent).toContain('メンバーの一覧を読み込めませんでした');
    expect(within(card()).queryByRole('button', { name: 'このアカウントから退出する' })).toBeNull();
  });
  it('leaves the signed-in view when the list answers 401', async () => {
    await open(fake({ members: { ok: false, status: 401 } }));
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('有効期限が切れました');
  });
  it('lets an owner change a role, either way, and shows the list the server answers', async () => {
    const h = await open(fake({ members: TEAM }));
    h.state.role = { ok: true, data: [MEMBER, { ...COLLEAGUE, role: 'owner' }] };
    expect(within(card()).getByRole('button', { name: '田中 花子 をメンバーにする' }).textContent).toBe('メンバーにする');
    const promote = within(card()).getByRole('button', { name: '佐藤 次郎 をオーナーにする' });
    expect(promote.textContent).toBe('オーナーにする');
    await h.user.click(promote);
    expect(h.calls).toContain('role u2 owner');
    h.state.role = TEAM;
    await h.user.click(within(card()).getByRole('button', { name: '佐藤 次郎 をメンバーにする' }));
    expect(h.calls).toContain('role u2 member');
    expect(within(card()).getByRole('button', { name: '佐藤 次郎 をオーナーにする' })).toBeTruthy();
  });
  it('says that an owner is needed when the last one would be demoted, and clears it once a change works', async () => {
    const h = await open(fake({ members: TEAM }));
    h.state.role = { ok: false, status: 409, code: 'conflict' };
    await h.user.click(within(card()).getByRole('button', { name: '田中 花子 をメンバーにする' }));
    expect(h.calls).toContain('role u1 member');
    expect(within(card()).getByRole('alert').textContent).toContain('オーナーが 1 人以上必要です');
    expect(within(card()).getAllByRole('listitem')).toHaveLength(2);
    h.state.role = TEAM;
    await h.user.click(within(card()).getByRole('button', { name: '佐藤 次郎 をオーナーにする' }));
    expect(within(card()).queryByRole('alert')).toBeNull();
  });
  it('cannot change a role twice while the request is on its way', async () => {
    const h = await open(fake({ members: TEAM }));
    h.hold('role');
    await h.user.click(within(card()).getByRole('button', { name: '佐藤 次郎 をオーナーにする' }));
    for (const name of ['佐藤 次郎 をオーナーにする', '田中 花子 をメンバーにする', '招待リンクを作る']) expect((within(card()).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect((within(card()).getByRole('button', { name: '佐藤 次郎 をオーナーにする' }) as HTMLButtonElement).disabled).toBe(false);
    expect(h.calls.filter((call) => call.startsWith('role'))).toHaveLength(1);
  });
  it('removes another member only after asking, saying what happens to their pages', async () => {
    const h = await open(fake({ members: TEAM }));
    const items = within(card()).getAllByRole('listitem');
    expect(within(items[0] as HTMLElement).queryByRole('button', { name: '外す' })).toBeNull();
    await h.user.click(within(items[1] as HTMLElement).getByRole('button', { name: '外す' }));
    const ask = screen.getByRole('group', { name: '佐藤 次郎 をアカウントから外しますか？' });
    expect(ask.textContent).toContain('すぐにサインアウトされ');
    expect(ask.textContent).toContain('ほかのメンバーが担当を引き継ぐまで読み取られません');
    expect(ask.textContent).toContain('14 日');
    // (No subscription: nothing is said of one.)
    expect(ask.textContent).not.toContain('契約');
    expect(h.calls.some((call) => call.startsWith('removeMember'))).toBe(false);
    await h.user.click(within(ask).getByRole('button', { name: 'アカウントから外す' }));
    expect(h.calls).toContain('removeMember u2');
    expect(within(card()).getAllByRole('listitem')).toHaveLength(1);
    expect(within(card()).queryByRole('button', { name: 'このアカウントから退出する' })).toBeNull();
  });
  it('while the account has a subscription, whoever removes a member or leaves is told first that it goes on, and who can end it', async () => {
    const billing = { status: 'past_due', currentPeriodEnd: '2026-02-15T03:00:00.000Z', cancelAtPeriodEnd: false } as const;
    const stays = 'このアカウントには有料プランの契約があります。契約はアカウントのもので、申し込んだ人がアカウントを離れても続き、支払いに使ったカードへの請求も続きます。請求を止めるときは、オーナーが「お支払いと契約の管理」から解約してください。';
    const h = await open(fake({ me: { ok: true, data: { ...ME, billing } }, members: TEAM }));
    await h.user.click(within(within(card()).getAllByRole('listitem')[1] as HTMLElement).getByRole('button', { name: '外す' }));
    expect(within(screen.getByRole('group', { name: '佐藤 次郎 をアカウントから外しますか？' })).getByText(stays)).toBeTruthy();
    await h.user.click(button('このアカウントから退出する'));
    expect(within(screen.getByRole('group', { name: 'このアカウントから退出しますか？' })).getByText(stays)).toBeTruthy();
    cleanup();
    // One that is over is nobody's business any more.
    const over = await open(fake({ me: { ok: true, data: { ...ME, billing: { ...billing, status: 'canceled' } } }, members: TEAM }));
    await over.user.click(button('このアカウントから退出する'));
    expect(screen.getByRole('group', { name: 'このアカウントから退出しますか？' }).textContent).not.toContain('契約');
  });
  it('says so when removing failed, and cannot remove twice while it is on its way', async () => {
    const h = await open(fake({ members: TEAM }));
    h.state.removeMember = { ok: false, status: 404, code: 'not_found' };
    await h.user.click(within(card()).getByRole('button', { name: '外す' }));
    h.hold('removeMember');
    await h.user.click(button('アカウントから外す'));
    expect((button('アカウントから外す') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('removeMember'))).toHaveLength(1);
    expect(within(card()).getByRole('alert').textContent).toBe('このメンバーはすでにアカウントにいません。');
    expect(within(card()).getAllByRole('listitem')).toHaveLength(2);
  });
  it('after a member was removed, says that they still know the board links and points to renewing them; nothing is renewed by itself', async () => {
    const h = await open(fake({ members: TEAM }));
    expect(within(card()).queryByText(/外した人は/)).toBeNull();
    await h.user.click(within(card()).getByRole('button', { name: '外す' }));
    await h.user.click(button('アカウントから外す'));
    expect(within(card()).getByRole('status').textContent).toBe('外した人は、これまでに見た会議ボードのリンクを知っています。その人に見せたくない場合は、下の「すべての会議ボードのリンクを新しくする」を実行してください。');
    expect(h.calls).not.toContain('rotate');
  });
  it('says nothing of the kind when removing failed', async () => {
    const h = await open(fake({ members: TEAM }));
    h.state.removeMember = { ok: false, status: 500 };
    await h.user.click(within(card()).getByRole('button', { name: '外す' }));
    await h.user.click(button('アカウントから外す'));
    expect(within(card()).queryByRole('status')).toBeNull();
  });
  it('an owner renews the links of all boards only after asking, with what it means in plain words, and is told what was done', async () => {
    const h = await open(fake({ members: TEAM }));
    await h.user.click(within(card()).getByRole('button', { name: 'すべての会議ボードのリンクを新しくする' }));
    const ask = screen.getByRole('group', { name: 'すべての会議ボードのリンクを新しくしますか？' });
    expect(ask.textContent).toContain('Notion のページにあるリンクは、新しいものに書き換えられます');
    expect(ask.textContent).toContain('古いリンクでは開けなくなります');
    expect(ask.textContent).toContain('読み取り担当がいないページの会議ボードも、古いリンクでは開けなくなります。新しいリンクは、読み取り担当が決まってから Notion のページに書き込まれます。');
    expect(h.calls).not.toContain('rotate');
    h.hold('rotate');
    await h.user.click(within(ask).getByRole('button', { name: 'リンクを新しくする' }));
    expect((button('リンクを新しくする') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'rotate')).toHaveLength(1);
    expect(within(card()).getByRole('status').textContent).toBe('4 件の会議ボードのリンクを新しくしました。古いリンクでは開けません。');
    expect(within(card()).queryByRole('alert')).toBeNull();
  });
  it('says so when renewing the links failed, and what was said before is gone', async () => {
    const h = await open(fake({ members: TEAM }));
    await h.user.click(within(card()).getByRole('button', { name: '外す' }));
    await h.user.click(button('アカウントから外す'));
    h.state.rotate = { ok: false, status: 503 };
    await h.user.click(within(card()).getByRole('button', { name: 'すべての会議ボードのリンクを新しくする' }));
    await h.user.click(button('リンクを新しくする'));
    expect(within(card()).getByRole('alert').textContent).toContain('会議ボードのリンクを更新できませんでした。');
    expect(within(card()).queryByRole('status')).toBeNull();
    // The next one that works says what it did, and the complaint is gone.
    h.state.rotate = { ok: true, data: { rotated: 1, pending: 1 } };
    await h.user.click(button('リンクを新しくする'));
    expect(within(card()).getByRole('status').textContent).toContain('2 件の会議ボードのリンクを新しくしました。古いリンクでは開けません。このうち 1 件は、新しいリンクをまだ Notion のページに書けていません');
    expect(within(card()).queryByRole('alert')).toBeNull();
  });
  it('shows a member the list, and nothing that only an owner may do', async () => {
    const h = await open(fake({ me: { ok: true, data: AS_MEMBER }, members: TEAM, invites: { ok: true, data: [INVITE] } }));
    const items = within(card()).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[1]?.textContent).toContain('佐藤 次郎（あなた）');
    expect(items[0]?.textContent).not.toContain('（あなた）');
    expect(within(card()).getAllByRole('button').map((found) => found.textContent)).toEqual(['このアカウントから退出する']);
    expect(card().textContent).not.toContain('招待リンク');
    expect(h.calls).not.toContain('invites');
  });
  it('lets a person leave only after asking, and ends on the signed-out view', async () => {
    const h = await open(fake({ me: { ok: true, data: AS_MEMBER }, members: TEAM }));
    await h.user.click(button('このアカウントから退出する'));
    const ask = screen.getByRole('group', { name: 'このアカウントから退出しますか？' });
    expect(ask.textContent).toContain('ほかのメンバーが引き継ぐまで読み取られません');
    expect(ask.textContent).toContain('新しいアカウント');
    expect(ask.textContent).not.toContain('契約');
    expect(h.calls).not.toContain('leave');
    h.hold('leave');
    await h.user.click(within(ask).getByRole('button', { name: '退出する' }));
    expect((within(ask).getByRole('button', { name: '退出する' }) as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'leave')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('アカウントから退出しました。');
  });
  it('says that an owner is needed when the last owner would leave, and stays', async () => {
    const h = await open(fake({ members: TEAM }));
    h.state.leave = { ok: false, status: 409, code: 'conflict' };
    await h.user.click(button('このアカウントから退出する'));
    await h.user.click(button('退出する'));
    expect(within(card()).getByRole('alert').textContent).toContain('オーナーが 1 人以上必要です');
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
  });
  it('does not offer leaving to the only member (that is deleting the account)', async () => {
    await open();
    expect(within(card()).getAllByRole('listitem')).toHaveLength(1);
    expect(within(card()).queryByRole('button', { name: 'このアカウントから退出する' })).toBeNull();
  });
});

describe('invite links', () => {
  const card = (): HTMLElement => section('メンバー');
  const copies = (): { texts: string[]; copy(text: string): Promise<void>; fail: boolean } => {
    const kept = { texts: [] as string[], fail: false, copy: (text: string) => (kept.fail ? Promise.reject(new Error('denied')) : (kept.texts.push(text), Promise.resolve())) };
    return kept;
  };
  it('says how a link works, and lists the outstanding ones by the day they end', async () => {
    await open(fake({ invites: { ok: true, data: [INVITE, { ...INVITE, id: 'i2', expiresAt: '2026-12-09T00:00:00.000Z' }] } }));
    expect(within(card()).getByRole('heading', { level: 3, name: '招待リンク' })).toBeTruthy();
    expect(card().textContent).toContain('1 人が 1 回だけ使え、7 日で無効になります');
    expect(card().textContent).toContain('メールは送られません');
    const list = within(card()).getByRole('list', { name: '有効な招待リンク' });
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual([expect.stringContaining('12月8日（火）'), expect.stringContaining('12月9日（水）')]);
    expect(within(list).getAllByRole('listitem')[0]?.textContent).toContain('まで有効');
    expect(screen.queryByRole('group', { name: '作成した招待リンク' })).toBeNull();
  });
  it('shows no list while there is none, also when the list cannot be read', async () => {
    await open();
    expect(within(card()).queryByRole('list', { name: '有効な招待リンク' })).toBeNull();
    cleanup();
    await open(fake({ invites: { ok: false, status: 500 } }));
    expect(within(card()).queryByRole('list', { name: '有効な招待リンク' })).toBeNull();
    expect(within(card()).queryByRole('alert')).toBeNull();
  });
  it('makes a link, shows it once in the page, and copies it on request', async () => {
    const clipboard = copies();
    const h = await openWith({ copy: clipboard.copy });
    await h.user.click(button('招待リンクを作る'));
    expect(h.calls.filter((call) => call === 'createInvite')).toHaveLength(1);
    const made = screen.getByRole('group', { name: '作成した招待リンク' });
    const box = within(made).getByLabelText('このリンクは、いまだけ表示されます（保存されません）') as HTMLInputElement;
    expect([box.value, box.readOnly, box.type]).toEqual([LINK, true, 'text']);
    expect(within(card()).getByRole('list', { name: '有効な招待リンク' }).textContent).toContain('12月8日（火）');
    expect(within(made).queryByRole('status')).toBeNull();
    expect(clipboard.texts).toEqual([]);
    await h.user.click(within(made).getByRole('button', { name: 'コピー' }));
    await settle();
    expect(clipboard.texts).toEqual([LINK]);
    expect(within(made).getByRole('status').textContent).toBe('コピーしました。');
    clipboard.fail = true;
    await h.user.click(within(made).getByRole('button', { name: 'コピー' }));
    await settle();
    expect(within(made).getByRole('status').textContent).toBe('コピーできませんでした。リンクを選択してコピーしてください。');
  });
  it('says that copying failed where there is no clipboard, and keeps the link nowhere in the browser', async () => {
    const h = await open();
    await h.user.click(button('招待リンクを作る'));
    await h.user.click(button('コピー'));
    await settle();
    expect(screen.getByRole('status').textContent).toContain('コピーできませんでした');
    expect([localStorage.length, sessionStorage.length, document.cookie]).toEqual([0, 0, '']);
    expect(document.querySelector('a[href*="join"]')).toBeNull();
  });
  it('forgets "copied" when another link is made, and adds each link to the list', async () => {
    const clipboard = copies();
    const h = await openWith({ copy: clipboard.copy });
    await h.user.click(button('招待リンクを作る'));
    await h.user.click(button('コピー'));
    await settle();
    h.state.createInvite = { ok: true, data: { invite: { ...INVITE, id: 'i2' }, url: `${LINK}2` } };
    await h.user.click(button('招待リンクを作る'));
    expect(screen.queryByText('コピーしました。')).toBeNull();
    expect((screen.getByLabelText(/いまだけ表示/) as HTMLInputElement).value).toBe(`${LINK}2`);
    expect(within(within(card()).getByRole('list', { name: '有効な招待リンク' })).getAllByRole('listitem')).toHaveLength(2);
  });
  it('says so when no link can be made, clears that once one is, and cannot ask twice at once', async () => {
    const h = await open();
    h.state.createInvite = { ok: false, status: 409, code: 'conflict' };
    h.hold('createInvite');
    await h.user.click(button('招待リンクを作る'));
    expect((button('招待リンクを作る') as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'createInvite')).toHaveLength(1);
    expect(within(card()).getByRole('alert').textContent).toContain('有効な招待リンクは 20 件までです');
    expect(screen.queryByRole('group', { name: '作成した招待リンク' })).toBeNull();
    h.state.createInvite = { ok: true, data: { invite: INVITE, url: LINK } };
    await h.user.click(button('招待リンクを作る'));
    expect(within(card()).queryByRole('alert')).toBeNull();
  });
  it('revokes a link, shows what is left, and takes the link that was shown away', async () => {
    const h = await open(fake({ invites: { ok: true, data: [{ ...INVITE, id: 'i0', expiresAt: '2026-12-07T00:00:00.000Z' }] } }));
    await h.user.click(button('招待リンクを作る'));
    h.state.revoke = { ok: true, data: [INVITE] };
    h.hold('revoke');
    const revoke = within(card()).getByRole('button', { name: /12月7日（月）.*まで有効な招待リンクを取り消す/ });
    expect(revoke.textContent).toBe('取り消す');
    await h.user.click(revoke);
    expect((within(card()).getAllByRole('button', { name: /取り消す$/ })[1] as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('revoke'))).toEqual(['revoke i0']);
    expect(within(within(card()).getByRole('list', { name: '有効な招待リンク' })).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByRole('group', { name: '作成した招待リンク' })).toBeNull();
  });
  it('says so when revoking failed, and keeps the list', async () => {
    const h = await open(fake({ invites: { ok: true, data: [INVITE] } }));
    h.state.revoke = { ok: false, status: 404, code: 'not_found' };
    await h.user.click(within(card()).getByRole('button', { name: /取り消す$/ }));
    expect(within(card()).getByRole('alert').textContent).toBe('この招待リンクはすでに無効です。');
    expect(within(card()).getByRole('list', { name: '有効な招待リンク' })).toBeTruthy();
  });
});

describe('who reads a watched page', () => {
  const pages = (): HTMLElement => section('登録したページ');
  const theirs: WatchedPage = { ...page(2), readerId: 'u2', readerName: '佐藤 次郎' };
  it('names the reader of each page: the person, another member, nobody', async () => {
    await open(fake({ pages: { ok: true, data: [page(1), theirs, { ...page(3), readerId: 'u3', readerName: '' }, { ...page(4), readerId: '', readerName: '', needsReader: true }] } }));
    const items = within(pages()).getAllByRole('listitem');
    expect(items.map((item) => /読み取り担当：(\S+)/.exec(item.textContent ?? '')?.[1])).toEqual(['あなた読み取り担当を変更登録を外す', '佐藤', '（名前なし）読み取り担当を変更登録を外す', expect.stringMatching(/^なし/)]);
    expect(items[1]?.textContent).toContain('読み取り担当：佐藤 次郎');
    expect(pages().textContent).toContain('誰が担当かだけが見えます');
  });
  it('warns of a page that is not read, and of no other', async () => {
    await open(fake({ pages: { ok: true, data: [page(1), { ...theirs, needsReader: true }] } }));
    const items = within(pages()).getAllByRole('listitem');
    expect(within(items[0] as HTMLElement).queryByRole('status')).toBeNull();
    const warning = within(items[1] as HTMLElement).getByRole('status');
    expect(warning.textContent).toContain('いま読み取られていません');
    expect(warning.textContent).toContain('14 日');
  });
  it('lets an owner hand any page to a member chosen from the list, by that member', async () => {
    const h = await open(fake({ members: TEAM, pages: { ok: true, data: [page(1), theirs] } }));
    expect(screen.queryByRole('group', { name: '読み取り担当の変更' })).toBeNull();
    await h.user.click(button(`ページ ${page(1).pageId} の読み取り担当を変更`));
    expect(screen.getAllByRole('group', { name: '読み取り担当の変更' })).toHaveLength(1);
    const ask = screen.getByRole('group', { name: '読み取り担当の変更' });
    expect(within(pages()).getAllByRole('listitem')[0]?.contains(ask)).toBe(true);
    expect(ask.textContent).toContain('選んだメンバー自身の Notion 接続でこのページを読めることが必要です');
    const select = within(ask).getByLabelText('このページを読み取るメンバー') as HTMLSelectElement;
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([['u1', '田中 花子'], ['u2', '佐藤 次郎']]);
    expect(select.value).toBe('u1');
    await h.user.selectOptions(select, 'u2');
    expect(h.calls.some((call) => call.startsWith('reader'))).toBe(false);
    h.state.reader = { ok: true, data: [{ ...page(1), readerId: 'u2', readerName: '佐藤 次郎' }, theirs] };
    await h.user.click(within(ask).getByRole('button', { name: '変更する' }));
    expect(h.calls).toContain(`reader ${page(1).pageId} u2`);
    expect(screen.queryByRole('group', { name: '読み取り担当の変更' })).toBeNull();
    expect(within(pages()).getAllByRole('listitem')[0]?.textContent).toContain('読み取り担当：佐藤 次郎');
  });
  it('offers nobody while the members are not here yet', async () => {
    const h = await open(fake({ pages: { ok: true, data: [page(1)] } }), 'members');
    await h.user.click(button(/の読み取り担当を変更$/));
    expect((screen.getByLabelText('このページを読み取るメンバー') as HTMLSelectElement).options).toHaveLength(0);
    await h.release();
    expect((screen.getByLabelText('このページを読み取るメンバー') as HTMLSelectElement).options).toHaveLength(1);
  });
  it('names a member without a name in the choice, and can be called off', async () => {
    const h = await open(fake({ members: { ok: true, data: [MEMBER, { ...COLLEAGUE, name: '' }] }, pages: { ok: true, data: [page(1)] } }));
    await h.user.click(button(/の読み取り担当を変更$/));
    const ask = screen.getByRole('group', { name: '読み取り担当の変更' });
    expect([...(within(ask).getByRole('combobox') as HTMLSelectElement).options].map((option) => option.textContent)).toEqual(['田中 花子', '（名前なし）']);
    await h.user.click(within(ask).getByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('group', { name: '読み取り担当の変更' })).toBeNull();
    expect(h.calls.some((call) => call.startsWith('reader'))).toBe(false);
  });
  it('says so when the chosen member cannot read the page, keeps asking, and cannot be sent twice at once', async () => {
    const h = await open(fake({ members: TEAM, pages: { ok: true, data: [page(1)] } }));
    await h.user.click(button(/の読み取り担当を変更$/));
    h.state.reader = { ok: false, status: 409, code: 'conflict' };
    h.hold('reader');
    await h.user.click(button('変更する'));
    for (const name of ['変更する', 'やめる', /の読み取り担当を変更$/]) expect((within(pages()).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('reader'))).toHaveLength(1);
    expect(within(pages()).getByRole('alert').textContent).toContain('その人の Notion 接続では、このページを読み取れません');
    expect(screen.getByRole('group', { name: '読み取り担当の変更' })).toBeTruthy();
    expect(within(pages()).getAllByRole('listitem')[0]?.textContent).toContain('読み取り担当：あなた');
  });
  it('lets a member take over a page of another reader, and remove only the pages the member reads', async () => {
    const mine: WatchedPage = { ...page(1), readerId: 'u2', readerName: '佐藤 次郎' };
    const other: WatchedPage = { ...page(2), readerId: 'u1', readerName: '田中 花子' };
    const h = await open(fake({ me: { ok: true, data: AS_MEMBER }, members: TEAM, pages: { ok: true, data: [mine, other] } }));
    const items = within(pages()).getAllByRole('listitem') as HTMLElement[];
    expect(within(items[0] as HTMLElement).getAllByRole('button').map((found) => found.textContent)).toEqual(['登録を外す']);
    expect(within(items[1] as HTMLElement).getAllByRole('button').map((found) => found.textContent)).toEqual(['自分が担当する']);
    expect(within(pages()).queryByRole('button', { name: /読み取り担当を変更/ })).toBeNull();
    h.state.reader = { ok: true, data: [mine, { ...other, readerId: 'u2', readerName: '佐藤 次郎' }] };
    h.hold('reader');
    const takeOver = within(items[1] as HTMLElement).getByRole('button', { name: `ページ ${other.pageId} を自分が担当する` });
    await h.user.click(takeOver);
    expect((takeOver as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('reader'))).toEqual([`reader ${other.pageId} u2`]);
    expect(within(pages()).queryByRole('button', { name: /自分が担当する/ })).toBeNull();
    expect(within(pages()).getAllByRole('button', { name: /登録を外す/ })).toHaveLength(2);
  });
  it('lets an owner remove a page another member reads', async () => {
    await open(fake({ members: TEAM, pages: { ok: true, data: [theirs] } }));
    expect(within(pages()).getByRole('button', { name: `ページ ${theirs.pageId} の登録を外す` })).toBeTruthy();
    expect(within(pages()).queryByRole('button', { name: /自分が担当する/ })).toBeNull();
  });
});

describe('opened by an invite link', () => {
  const AUTHORIZE = 'https://api.notion.com/v1/oauth/authorize?state=s';
  it('says what joining means and offers it, showing nothing of an account', async () => {
    const h = await openWith({ invite: 'TOKEN' });
    const landing = section('チームへの招待');
    expect(landing.textContent).toContain('メンバーとして参加します');
    expect(landing.textContent).toContain('あなたに見えるのは、あなたが読み取り担当のページの会議だけです');
    expect(landing.textContent).toContain('そのアカウントは削除されます');
    expect(screen.queryByRole('region', { name: 'サインイン中' })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(landing.textContent).not.toContain('TOKEN');
    expect(h.calls).toEqual(['me']);
    expect(h.went).toEqual([]);
  });
  it('begins the join with the token and goes where the server says, at Notion', async () => {
    const h = await openWith({ invite: 'TOKEN' });
    h.hold('join');
    await h.user.click(button('Notion でサインインして参加する'));
    for (const name of ['Notion でサインインして参加する', '参加しない']) expect((button(name) as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call.startsWith('join'))).toEqual(['join TOKEN']);
    expect(h.went).toEqual([AUTHORIZE]);
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('goes to an address of the site itself (the local simulation), and nowhere else that is not https', async () => {
    const h = await openWith({ invite: 'TOKEN', origin: 'http://localhost:8787' });
    h.state.join = { ok: true, data: 'http://localhost:8787/dev/authorize?state=s' };
    await h.user.click(button('Notion でサインインして参加する'));
    expect(h.went).toEqual(['http://localhost:8787/dev/authorize?state=s']);
    h.state.join = { ok: true, data: 'javascript:alert(1)' };
    await h.user.click(button('Notion でサインインして参加する'));
    h.state.join = { ok: true, data: 'http://evil.example/' };
    await h.user.click(button('Notion でサインインして参加する'));
    expect(h.went).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toBe('参加の手続きを始められませんでした。通信状況を確認して、もう一度お試しください。');
  });
  it('says that the link cannot be used when the server refuses it', async () => {
    const h = await openWith({ invite: 'TOKEN' });
    h.state.join = { ok: false, status: 404, code: 'not_found' };
    await h.user.click(button('Notion でサインインして参加する'));
    expect(screen.getByRole('alert').textContent).toContain('この招待リンクは使えません');
    expect(h.went).toEqual([]);
    h.state.join = { ok: false, status: 429, code: 'rate_limited' };
    await h.user.click(button('Notion でサインインして参加する'));
    expect(screen.getByRole('alert').textContent).toContain('操作が続いた');
  });
  it('shows the account screen instead when the person does not want to join', async () => {
    const h = await openWith({ invite: 'TOKEN' });
    await h.user.click(button('参加しない'));
    await settle();
    expect(screen.queryByRole('region', { name: 'チームへの招待' })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
    expect(h.calls.some((call) => call.startsWith('join'))).toBe(false);
  });
  it('goes nowhere when the page was given no way to', async () => {
    const h = await open();
    cleanup();
    render(<AccountPage client={h.client} invite="TOKEN" />);
    await settle();
    await h.user.click(button('Notion でサインインして参加する'));
    expect(h.calls).toContain('join TOKEN');
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('shows how a join ended above whatever the screen shows, and nothing there otherwise', async () => {
    await openWith({ notice: 'チームのアカウントに参加しました。' });
    expect(screen.getAllByRole('status').map((found) => found.textContent)).toEqual(['チームのアカウントに参加しました。']);
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
    cleanup();
    await openWith({ notice: '参加できませんでした。' }, fake({ me: { ok: false, status: 401 } }));
    expect(screen.getByRole('status').textContent).toBe('参加できませんでした。');
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    cleanup();
    await open();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('while the deletion of the account is scheduled', () => {
  const DELETING: Me = { ...ME, deletion: { purgeAt: '2027-01-18T03:00:00.000Z', boards: 12, more: false } };
  const view = (): HTMLElement => section('アカウントの削除が予約されています');
  it('shows only when it is deleted, what is lost, and the ways on', async () => {
    const h = await open(fake({ me: { ok: true, data: DELETING } }));
    expect(view().textContent).toContain('削除される日2027年1月18日（日本時間）');
    expect(view().textContent).toContain('失われる会議ボード12 件');
    expect(view().textContent).toContain('会議の検出と AI による整理が止まっています');
    expect(view().textContent).toContain('リンクから開けます');
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(within(view()).getAllByRole('button').map((found) => found.textContent)).toEqual(['削除を取り消す', '今すぐ削除する', 'サインアウト']);
    expect(view().textContent).not.toContain('オーナーだけです');
    expect(within(view()).queryByRole('alert')).toBeNull();
    expect(h.calls).toEqual(['me']);
  });
  it('says when there are more boards than were counted', async () => {
    await open(fake({ me: { ok: true, data: { ...DELETING, deletion: { purgeAt: '2027-01-18T03:00:00.000Z', boards: 1000, more: true } } } }));
    expect(view().textContent).toContain('失われる会議ボード1000 件以上');
  });
  it('cancels the deletion and shows the account again', async () => {
    const h = await open(fake({ me: { ok: true, data: DELETING } }));
    h.hold('cancel');
    await h.user.click(button('削除を取り消す'));
    for (const name of ['削除を取り消す', 'サインアウト']) expect((button(name) as HTMLButtonElement).disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'cancel')).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'アカウントの削除が予約されています' })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
    expect(within(section('サインイン中')).getByText('田中 花子')).toBeTruthy();
    expect(section('登録したページ')).toBeTruthy();
  });
  it('says so when cancelling failed, and ends the screen when the session is over', async () => {
    const h = await open(fake({ me: { ok: true, data: DELETING } }));
    h.state.cancel = { ok: false, status: 500 };
    await h.user.click(button('削除を取り消す'));
    expect(within(view()).getByRole('alert').textContent).toContain('削除を取り消せませんでした');
    h.state.cancel = { ok: false, status: 401 };
    await h.user.click(button('削除を取り消す'));
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('有効期限が切れました');
  });
  it('deletes now only after the word is typed, saying that it cannot be undone', async () => {
    const h = await open(fake({ me: { ok: true, data: DELETING } }));
    await h.user.click(button('今すぐ削除する'));
    const ask = screen.getByRole('group', { name: 'いますぐ完全に削除しますか？' });
    expect(ask.textContent).toContain('会議ボード（12 件）がすべて消えます');
    expect(ask.textContent).toContain('元に戻すことはできません');
    const confirm = within(ask).getByRole('button', { name: '完全に削除する' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await h.user.type(within(ask).getByLabelText('確認のため「削除」と入力してください'), '削除');
    expect(confirm.disabled).toBe(false);
    expect(h.calls).not.toContain('now');
    h.hold('now');
    await h.user.click(confirm);
    expect(confirm.disabled).toBe(true);
    await h.release();
    expect(h.calls.filter((call) => call === 'now')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2, name: 'サインインしていません' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('アカウントを削除しました。');
  });
  it('says so when deleting now failed', async () => {
    const h = await open(fake({ me: { ok: true, data: DELETING } }));
    h.state.now = { ok: false, status: 503 };
    await h.user.click(button('今すぐ削除する'));
    await h.user.type(screen.getByLabelText('確認のため「削除」と入力してください'), '削除');
    await h.user.click(button('完全に削除する'));
    expect(within(view()).getByRole('alert').textContent).toContain('アカウントを削除できませんでした');
    expect(view()).toBeTruthy();
  });
  it('shows a member the notice and the way out only', async () => {
    const h = await open(fake({ me: { ok: true, data: { ...DELETING, role: 'member' } } }));
    expect(within(view()).getAllByRole('button').map((found) => found.textContent)).toEqual(['サインアウト']);
    expect(view().textContent).toContain('取り消しと、いますぐの削除ができるのは、アカウントのオーナーだけです。');
    expect(view().textContent).not.toContain('取り消すと、アカウントは元どおり使えます');
    await h.user.click(button('サインアウト'));
    expect(h.calls).toEqual(['me', 'signOut']);
    expect(screen.getByRole('status').textContent).toBe('サインアウトしました。');
  });
  it('says so when signing out failed', async () => {
    const h = await open(fake({ me: { ok: true, data: DELETING } }));
    h.state.out = { ok: false, status: 0 };
    await h.user.click(button('サインアウト'));
    expect(within(view()).getByRole('alert').textContent).toContain('サインアウトできませんでした');
  });
});
