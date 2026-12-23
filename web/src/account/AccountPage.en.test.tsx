// @vitest-environment jsdom
// The account screen in English, section by section: each shows English words and nothing in Japanese is left
// over. (The names and titles it is given are English here, so anything Japanese found would be the screen's.)
import { cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { expectNoJapanese } from '../harness.test.kit.js';
import { AccountPage } from './AccountPage.js';
import { checkoutNotice, isDeleteWord, joinNotice } from './account.js';
import type { Billing, Me } from './account.js';
import { COLLEAGUE, INVITE, LINK, ME, MEMBER, fake, meeting, page, settle } from './account.test.kit.js';
import type { Member, Result, WatchedPage } from './client.js';
import { language } from '../i18n/lang.js';

const SAM: Me = { ...ME, name: 'Sam' };
const OWNER: Member = { ...MEMBER, name: 'Sam' };
const ANN: Member = { ...COLLEAGUE, name: 'Ann' };
const TEAM = { ok: true, data: [OWNER, ANN] } as Result<Member[]>;
const END = '2026-01-31T15:00:00.000Z';
const ACTIVE: Billing = { status: 'active', currentPeriodEnd: END, cancelAtPeriodEnd: false };
const watched = (n: number, over: Partial<WatchedPage> = {}): WatchedPage => ({ ...page(n), readerName: 'Sam', ...over });
const signedIn = (more: Partial<Me> = {}, initial: Parameters<typeof fake>[0] = {}) => fake({ me: { ok: true, data: { ...SAM, ...more } }, members: { ok: true, data: [OWNER] }, ...initial });

interface Opened {
  f?: ReturnType<typeof fake>;
  languages?: string[];
  stored?: string;
  invite?: string;
  notice?: () => string | undefined;
  checkout?: () => string | undefined;
}

/** Opens the screen as the page does: the browser's languages and a storage for the choice. */
async function open({ f = signedIn(), languages = ['en-US'], stored, ...props }: Opened = {}) {
  const storage = new Map<string, string>(stored === undefined ? [] : [['meetup.lang', stored]]);
  const user = userEvent.setup();
  const view = render(
    <AccountPage
      client={f.client}
      origin="https://board.example"
      copy={async () => undefined}
      languages={() => languages}
      storage={{ getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value) }}
      {...props}
    />,
  );
  await settle();
  return { ...f, user, storage, view };
}

const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const section = (name: string): HTMLElement => screen.getByRole('region', { name });
const reads = (where: HTMLElement, ...words: string[]): void => {
  for (const word of words) expect(where.textContent, word).toContain(word);
};
const facts = (name: string): string[] => [...section(name).querySelectorAll('dt, dd')].map((node) => node.textContent ?? '');
const statuses = (name: string): string[] => within(section(name)).queryAllByRole('status').map((node) => node.textContent ?? '');
const choose = async (value: string): Promise<void> => {
  fireEvent.change(screen.getByRole('combobox', { name: /^(Language|言語)$/ }), { target: { value } });
  await settle();
};

describe('the account screen in English: signing in', () => {
  it('explains signing in, marks the page as English and offers the switch', async () => {
    await open({ f: fake({ me: { ok: false, status: 401 } }) });
    expect(screen.getByRole('heading', { level: 1, name: 'Account' })).toBeTruthy();
    reads(section('You are not signed in'), 'Signing in with Notion creates an account for you.', 'Signing in changes nothing');
    expect(screen.getByRole('link', { name: 'Sign in with Notion' })).toBeTruthy();
    const select = screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement;
    expect(select.value).toBe('en');
    expect([...select.options].map((option) => [option.value, option.lang, option.textContent])).toEqual([['ja', 'ja', '日本語'], ['en', 'en', 'English']]);
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('Account');
    expectNoJapanese();
  });

  it('says that it is loading, that there are no accounts, and what failed', async () => {
    const loading = signedIn();
    loading.hold();
    await open({ f: loading });
    expect(screen.getByText('Loading…')).toBeTruthy();
    expectNoJapanese();
    await loading.release();
    cleanup();
    await open({ f: fake({ me: { ok: false, status: 404 } }) });
    expect(screen.getByText('Sign-in and accounts are not available here.')).toBeTruthy();
    expectNoJapanese();
    cleanup();
    await open({ f: fake({ me: { ok: false, status: 503 } }) });
    expect(screen.getByRole('alert').textContent).toBe('Could not load. Notion or the server is busy. Try again in a moment.');
    expect(button('Try again')).toBeTruthy();
    expectNoJapanese();
  });

  it('is in Japanese, with the switch, for a browser that asks for Japanese', async () => {
    await open({ languages: ['ja'] });
    expect(screen.getByRole('heading', { level: 1, name: 'アカウント' })).toBeTruthy();
    expect((screen.getByRole('combobox', { name: '言語' }) as HTMLSelectElement).value).toBe('ja');
    expect(document.documentElement.lang).toBe('ja');
    expect(document.title).toBe('アカウント');
  });

  it('takes the stored choice over the browser, and keeps a new one', async () => {
    const h = await open({ languages: ['ja'], stored: 'en' });
    expect(screen.getByRole('heading', { level: 1, name: 'Account' })).toBeTruthy();
    await choose('ja');
    expect(screen.getByRole('heading', { level: 1, name: 'アカウント' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
    expect(document.documentElement.lang).toBe('ja');
    expect(document.title).toBe('アカウント');
    expect([...h.storage]).toEqual([['meetup.lang', 'ja']]);
    expect(h.calls.filter((call) => call === 'me')).toHaveLength(1);
  });

  it('can be switched where nothing can be stored', async () => {
    render(<AccountPage client={signedIn().client} languages={() => ['en']} />);
    await settle();
    await choose('ja');
    expect(screen.getByRole('heading', { level: 1, name: 'アカウント' })).toBeTruthy();
  });

  it('offers no switch and leaves the page as it is where the host does not say what the person reads', async () => {
    document.title = 'the host';
    document.documentElement.lang = 'fr';
    render(<AccountPage client={signedIn().client} />);
    await settle();
    expect(screen.getByRole('heading', { level: 1, name: 'アカウント' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: '言語' })).toBeNull();
    expect([document.title, document.documentElement.lang]).toEqual(['the host', 'fr']);
  });

  it('rewords what is already said on the screen when the language is switched', async () => {
    const f = signedIn();
    f.state.disconnect = { ok: false, status: 0 };
    const h = await open({ f, notice: () => joinNotice('?join=joined'), checkout: undefined });
    await h.user.click(button('Disconnect'));
    await h.user.click(button('Disconnect'));
    const connection = 'Notion connection';
    expect(within(section(connection)).getByRole('alert').textContent).toBe('Could not disconnect Notion. Check your connection and try again.');
    expect(screen.getByText('You have joined the team’s account.')).toBeTruthy();
    expectNoJapanese();
    await choose('ja');
    expect(screen.getByRole('alert').textContent).toBe('Notion との接続を外せませんでした。通信状況を確認して、もう一度お試しください。');
    expect(screen.getByText('チームのアカウントに参加しました。')).toBeTruthy();
  });

  it('rewords why the person was signed out', async () => {
    const h = await open();
    await h.user.click(button('Sign out'));
    expect(screen.getByRole('status').textContent).toBe('You have signed out.');
    expectNoJapanese();
    await choose('ja');
    expect(screen.getByRole('status').textContent).toBe('サインアウトしました。');
  });

  it('says that the session is over', async () => {
    const f = signedIn();
    f.state.pages = { ok: false, status: 401 };
    await open({ f });
    expect(screen.getByRole('status').textContent).toBe('Your sign-in has expired. Sign in again.');
    expectNoJapanese();
  });

  it('says nothing of a join where the address names none', async () => {
    await open({ notice: () => joinNotice(''), checkout: () => checkoutNotice('') });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each(['joined', 'invite', 'account', 'plan', 'full'])('says in English how joining ended (%s)', async (outcome) => {
    await open({ notice: () => joinNotice(`?join=${outcome}`) });
    expect(screen.getAllByRole('status')[0]?.textContent).toMatch(/join|invite link|maximum number of members \(50\)/);
    expectNoJapanese();
  });

  it('offers to join a team', async () => {
    const f = signedIn();
    f.state.join = { ok: false, status: 404 };
    const h = await open({ f, invite: 'TOKEN' });
    reads(section('You are invited to a team'), 'You opened an invite link.', 'Once you have joined', 'If you already have an account');
    expect(button('Do not join')).toBeTruthy();
    await h.user.click(button('Sign in with Notion and join'));
    expect(screen.getByRole('alert').textContent).toContain('This invite link cannot be used');
    expectNoJapanese();
    h.state.join = { ok: true, data: 'javascript:alert(1)' };
    await h.user.click(button('Sign in with Notion and join'));
    expect(screen.getByRole('alert').textContent).toBe('Could not start joining. Check your connection and try again.');
    await choose('ja');
    expect(screen.getByRole('alert').textContent).toContain('参加の手続きを始められませんでした。');
  });
});

describe('the account screen in English: the connection, the watched pages and the meetings', () => {
  it('shows who is signed in and what the connection is', async () => {
    await open();
    expect(facts('Signed in')).toEqual(['Name', 'Sam', 'Plan', 'Free plan']);
    reads(section('Notion connection'), 'Status: Connected');
    expect(screen.getByRole('link', { name: 'Reconnect Notion' })).toBeTruthy();
    expect(section('Watched pages').textContent).toContain('No pages yet.');
    expect(section('Your meetings').textContent).toContain('No meetings yet.');
    expectNoJapanese();
    cleanup();
    const h = await open({ f: signedIn({ name: '', notionConnected: false }) });
    expect(facts('Signed in')[1]).toBe('(no name)');
    reads(section('Notion connection'), 'Status: Not connected', 'cannot be read until you connect again');
    expect(screen.getByRole('link', { name: 'Connect Notion' })).toBeTruthy();
    expectNoJapanese();
    h.view.unmount();
    const connected = await open();
    await connected.user.click(button('Disconnect'));
    expect(screen.getByRole('group', { name: 'Disconnect Notion?' }).textContent).toContain('Meetings in progress end');
    expectNoJapanese();
  });

  it('lists the pages with their readers, and words handing over and removing one', async () => {
    const pages = { ok: true, data: [watched(1), watched(2, { readerId: '', readerName: '', needsReader: true }), watched(3, { readerId: 'u2', readerName: '' })] } as Result<WatchedPage[]>;
    const h = await open({ f: signedIn({}, { pages, members: { ok: true, data: [OWNER, { ...ANN, name: '' }] } }) });
    const list = section('Watched pages');
    reads(list, 'Added Tue, Dec 1', '· Reader: You', '· Reader: None', '· Reader: (no name)', 'This page is not being read', 'up to 20 pages per account', 'invite the Patto connection');
    expect(within(list).getByRole('textbox', { name: 'Notion page URL or ID' })).toBeTruthy();
    expect(button('Add page')).toBeTruthy();
    expect(within(list).getAllByRole('link', { name: 'Open the Notion page' })).toHaveLength(3);
    const id = page(1).pageId;
    expect(button(`Change reader of page ${id}`).textContent).toBe('Change reader');
    await h.user.click(button(`Change reader of page ${id}`));
    const hand = screen.getByRole('group', { name: 'Change the reader' });
    reads(hand, 'Member who reads this page', 'must be able to read this page', 'Never mind');
    expect([...hand.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Sam', '(no name)']);
    expect(within(hand).getByRole('button', { name: 'Change' })).toBeTruthy();
    await h.user.click(button(`Remove page ${id}`));
    reads(screen.getByRole('group', { name: 'Confirm removing the page' }), 'Remove this page?', 'Remove');
    expectNoJapanese();
  });

  it('offers a member to read a page themselves, and says why it cannot', async () => {
    const f = signedIn({ id: 'u2', role: 'member' }, { pages: { ok: true, data: [watched(1, { readerName: 'Ann' })] }, members: TEAM });
    f.state.reader = { ok: false, status: 409 };
    const h = await open({ f });
    await h.user.click(button(`Read it myself: page ${page(1).pageId}`));
    expect(screen.getByRole('alert').textContent).toContain('Notion connection cannot read this page');
    reads(section('Watched pages'), 'Read it myself', 'Reader: Ann');
    reads(section('Sign out and delete'), 'Only an owner can delete the account.');
    expectNoJapanese();
  });

  it('lists the meetings, with their state and the way to more', async () => {
    const meetings = [{ ok: true as const, data: { meetings: [meeting(1, { title: 'Weekly' }), meeting(2, { title: '', state: 'live' })], next: 'c' } }];
    await open({ f: signedIn({}, { meetings }) });
    reads(section('Your meetings'), 'Weekly', '(untitled meeting)', 'Ended · Wed, Dec 2', 'In progress · ', 'Show more');
    expectNoJapanese();
    cleanup();
    await open({ f: signedIn({}, { meetings: [{ ok: false, status: 429 }] }) });
    expect(within(section('Your meetings')).getByRole('alert').textContent).toBe('Could not load the meetings. Too many actions in a row. Try again in a moment.');
    expect(button('Try again')).toBeTruthy();
    expectNoJapanese();
  });
});

describe('the account screen in English: the team', () => {
  const team = (billing?: Billing) => signedIn(billing ? { billing, plan: 'team' } : {}, { members: TEAM, invites: { ok: true, data: [INVITE] } });

  it('lists the members and the invite links', async () => {
    const h = await open({ f: team() });
    const members = section('Members');
    reads(members, 'Sam (you)', 'Owner · joined Sun, Nov 1', 'Member · joined Mon, Nov 2', 'Up to 50 people.', 'Invite links', 'Meeting board links');
    expect(button('Make owner: Ann').textContent).toBe('Make owner');
    expect(button('Make member: Sam').textContent).toBe('Make member');
    expect(within(members).getByRole('list', { name: 'Active invite links' }).textContent).toContain('Valid until Tue, Dec 8');
    expect(button(/^Revoke the invite link valid until Tue, Dec 8/).textContent).toBe('Revoke');
    await h.user.click(button('Create invite link'));
    reads(screen.getByRole('group', { name: 'New invite link' }), 'This link is shown only now', 'Copy');
    expect((screen.getByRole('textbox', { name: /shown only now/ }) as HTMLInputElement).value).toBe(LINK);
    await h.user.click(button('Copy'));
    reads(members, 'Copied.');
    expectNoJapanese();
  });

  it('says when a link could not be copied', async () => {
    render(<AccountPage client={team().client} languages={() => ['en']} />);
    await settle();
    const user = userEvent.setup();
    await user.click(button('Create invite link'));
    await user.click(button('Copy'));
    expect(screen.getByText('Could not copy. Select the link and copy it yourself.')).toBeTruthy();
    expectNoJapanese();
  });

  it('warns before removing somebody, also of the subscription that goes on, and says what to do after', async () => {
    const f = team(ACTIVE);
    f.state.removeMember = { ok: true, data: [OWNER] };
    const h = await open({ f });
    await h.user.click(button('Remove'));
    const ask = screen.getByRole('group', { name: 'Remove Ann from the account?' });
    reads(ask, 'They are signed out at once', 'This account has a paid subscription.', 'under “Manage billing”', 'Remove from account');
    expectNoJapanese();
    await h.user.click(button('Remove from account'));
    expect(statuses('Members')).toEqual([expect.stringContaining('use “Renew all meeting board links” below')]);
    expectNoJapanese();
    await choose('ja');
    expect(statuses('メンバー')).toEqual([expect.stringContaining('外した人は')]);
  });

  it('warns before leaving, also of the subscription that goes on', async () => {
    const h = await open({ f: team(ACTIVE) });
    await h.user.click(button('Leave this account'));
    reads(screen.getByRole('group', { name: 'Leave this account?' }), 'You are signed out at once', 'This account has a paid subscription.', 'Leave');
    expectNoJapanese();
    await h.user.click(button('Leave'));
    expect(screen.getByRole('status').textContent).toBe('You have left the account.');
    expectNoJapanese();
  });

  it('renews the board links and says how many', async () => {
    const f = team();
    f.state.rotate = { ok: true, data: { rotated: 1, pending: 0 } };
    const h = await open({ f });
    await h.user.click(button('Renew all meeting board links'));
    reads(screen.getByRole('group', { name: 'Renew the links of all meeting boards?' }), 'Old links stop working', 'Renew links');
    expectNoJapanese();
    await h.user.click(button('Renew links'));
    expect(statuses('Members')).toEqual(['Renewed the links of 1 meeting board. Old links no longer work.']);
    f.state.rotate = { ok: true, data: { rotated: 2, pending: 1 } };
    await h.user.click(button('Renew links'));
    expect(statuses('Members')[0]).toContain('Renewed the links of 3 meeting boards. Old links no longer work. For 1 of them');
    expectNoJapanese();
  });

  it('words a refused change of role', async () => {
    const f = team();
    f.state.role = { ok: false, status: 409 };
    const h = await open({ f });
    await h.user.click(button('Make member: Sam'));
    expect(screen.getByRole('alert').textContent).toContain('An account needs at least one owner.');
    expectNoJapanese();
  });
});

describe('the account screen in English: plan and usage', () => {
  const PLAN = 'Plan and usage';
  const paying = (billing: Billing, more: Partial<Me> = {}) => signedIn({ billing, ...more });
  const cells = (): string[][] => within(section(PLAN)).getAllByRole('row').map((row) => [...row.children].map((cell) => cell.textContent ?? ''));
  const usage = { usedSeconds: 3660, meetingsUsed: 4, meetingsLimit: 5, warning: 'one_left' as const, periodEnd: END };

  it('shows the usage and the planned prices where nothing is sold', async () => {
    await open({ f: signedIn({ usage }) });
    expect(facts(PLAN)).toEqual(['Current plan', 'Free plan', 'Meetings this month', '4 / 5', 'AI time this month', '1 hour 1 minute', 'Next reset', 'Feb 1 (Japan time)']);
    expect(statuses(PLAN)).toEqual(['1 free meeting left this month.']);
    expect(cells()).toEqual([
      ['Plan', 'Planned price', 'AI updates'],
      ['Free planCurrent plan', '¥0 / month', 'AI on up to 5 meetings a month (up to 60 minutes each)'],
      ['Personal plan', '¥980 / month', '10 hours of AI time a month'],
      ['Team plan', '¥4,980 / month', '40 hours of AI time a month'],
      ['Business plan', '¥14,800 / month', '150 hours of AI time a month'],
    ]);
    reads(section(PLAN), 'Planned prices. Free to try during the beta', 'does not count). Paid plans cannot be bought yet. See the pricing page');
    expect(within(section(PLAN)).getByRole('link', { name: 'See the pricing page' }).getAttribute('href')).toBe('/api/go/plans?from=account&lang=en');
    expectNoJapanese();
  });

  it.each([
    [{ usedSeconds: 36_000, limitSeconds: 36_000 }, '10 hours / 10 hours', 'You have reached this month’s usage limit.'],
    [{ usedSeconds: 2700, meetingsUsed: 5, meetingsLimit: 5 }, '45 minutes', 'You have reached this month’s limit of meetings.'],
  ])('says in English that a limit of the month is reached', async (counts, time, notice) => {
    await open({ f: signedIn({ usage: { ...counts, periodEnd: END } }) });
    expect(facts(PLAN)).toContain(time);
    expect(statuses(PLAN)).toEqual([expect.stringContaining(notice)]);
    expectNoJapanese();
  });

  it('offers the plans with tax and a button each, and says why a purchase could not start', async () => {
    const f = paying({});
    f.state.checkout = { ok: false, status: 503 };
    const h = await open({ f });
    expect(cells()[0]).toEqual(['Plan', 'Monthly (tax included)', 'AI updates', 'Subscribe']);
    reads(section(PLAN), 'Payment is by credit card on Stripe’s payment page.');
    await h.user.click(button('Personal plan: choose this plan'));
    expect(screen.getByRole('alert').textContent).toBe('Could not start the purchase. The payment service could not be reached. Try again in a moment.');
    expect(button('Team plan: choose this plan').textContent).toBe('Choose this plan');
    expectNoJapanese();
    f.state.checkout = { ok: false, status: 409 };
    await h.user.click(button('Personal plan: choose this plan'));
    expect(screen.getByRole('alert').textContent).toContain('already has a subscription. Reload the page. To change plans, cancel');
    f.state.checkout = { ok: true, data: 'javascript:alert(1)' };
    await h.user.click(button('Personal plan: choose this plan'));
    expect(screen.getByRole('alert').textContent).toBe('Could not start the purchase. Check your connection and try again.');
    expectNoJapanese();
  });

  it('asks the payment service for its pages in the language of the screen, as it is at that moment', async () => {
    const h = await open({ f: paying({}) });
    await h.user.click(button('Team plan: choose this plan'));
    await choose('ja');
    await h.user.click(button('チームプラン：このプランにする'));
    expect(h.asked).toEqual(['en', 'ja']);
    cleanup();
    const managed = await open({ f: paying(ACTIVE, { plan: 'team' }) });
    await managed.user.click(button('Manage billing'));
    await choose('ja');
    await managed.user.click(button('お支払いと契約の管理'));
    expect(managed.asked).toEqual(['en', 'ja']);
  });

  it.each([
    ['active', ACTIVE, ['Next renewal', 'Feb 1, 2026 (Japan time)'], []],
    ['past_due', { ...ACTIVE, status: 'past_due' as const }, ['Next renewal'], ['Your payment did not go through. Check your payment method under “Manage billing”.']],
    ['incomplete', { ...ACTIVE, status: 'incomplete' as const }, [], ['The payment is not complete']],
    ['ending', { ...ACTIVE, cancelAtPeriodEnd: true }, ['Subscription ends'], ['Your plan ends on Feb 1, 2026 (Japan time)']],
  ])('words a subscription (%s) and the way to manage it', async (_name, billing, lines, notices) => {
    await open({ f: paying(billing, { plan: 'team' }) });
    for (const line of lines) expect(facts(PLAN)).toContain(line);
    expect(statuses(PLAN)).toEqual(notices.map((notice) => expect.stringContaining(notice)));
    reads(section(PLAN), 'on the payment service’s (Stripe) screen. To change plans');
    expect(button('Manage billing')).toBeTruthy();
    expectNoJapanese();
  });

  it('tells a member who may change the subscription', async () => {
    await open({ f: paying(ACTIVE, { role: 'member', plan: 'team' }) });
    reads(section(PLAN), 'Only an owner of the account can subscribe or cancel.');
    expectNoJapanese();
  });

  it.each([
    ['success', 'Thank you, we have your order.'],
    ['cancelled', 'The purchase was not completed. You have not been charged.'],
  ])('says how the payment page was left (%s), and rewords it on a switch', async (outcome, words) => {
    await open({ f: paying({}), checkout: () => checkoutNotice(`?checkout=${outcome}`) });
    expect(statuses(PLAN)).toEqual([expect.stringContaining(words)]);
    expectNoJapanese();
    await choose('ja');
    expect(statuses('プランと利用状況')[0]).toContain('お申し込み');
  });

  it('takes an address for the news of paid plans, words what is wrong with it, and lets it be withdrawn', async () => {
    const f = signedIn();
    f.state.interest = { ok: false, status: 400 };
    const h = await open({ f });
    reads(section(PLAN), 'Tell me when paid plans start', 'It is optional and free.', 'You can withdraw it at any time.');
    expect([...screen.getByRole('combobox', { name: 'Plan you are interested in (optional)' }).querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Not decided yet', 'Personal plan', 'Team plan', 'Business plan']);
    await h.user.type(screen.getByRole('textbox', { name: 'E-mail address' }), 'h@example.com');
    await h.user.click(button('Notify me'));
    expect(screen.getByRole('alert').textContent).toBe('Check the e-mail address (for example name@example.com).');
    expectNoJapanese();
    h.state.interest = { ok: true, data: { email: 'h***@example.com', plan: 'team', registeredAt: END } };
    await h.user.click(button('Notify me'));
    expect(screen.getByText('h***@example.com').closest('p')?.textContent).toBe('We will e-mail h***@example.com when paid plans start. Plan you are interested in: Team plan.');
    reads(section(PLAN), 'This address is kept only for that announcement.');
    expectNoJapanese();
    await h.user.click(button('Withdraw'));
    expect(statuses(PLAN)).toEqual(['Withdrawn. The stored e-mail address has been deleted.']);
    expectNoJapanese();
  });
});

describe('the account screen in English: deletion', () => {
  it('asks for the word "delete" and says what is lost and when', async () => {
    const h = await open();
    await h.user.click(button('Delete account'));
    const ask = screen.getByRole('group', { name: 'Schedule the account for deletion?' });
    reads(ask, 'After 30 days', 'Meeting boards that will be lost: 12 meeting boards', 'To confirm, type “delete”');
    const yes = button('Schedule deletion') as HTMLButtonElement;
    await h.user.type(screen.getByRole('textbox', { name: /To confirm/ }), 'Delete');
    expect(yes.disabled).toBe(false);
    expectNoJapanese();
    await h.user.click(yes);
    expect(screen.getByRole('status').textContent).toBe('Account deletion is scheduled. On Jan 18, 2027 (Japan time) everything is deleted, including 12 meeting boards. Until then an owner can cancel it by signing in.');
    expectNoJapanese();
    await choose('ja');
    expect(screen.getByRole('status').textContent).toContain('2027年1月18日（日本時間）に、会議ボード 12 件');
  });

  it('takes only the word of the language', () => {
    language.set('en');
    expect(['delete', ' DELETE ', '削除', 'delet'].map(isDeleteWord)).toEqual([true, true, false, false]);
  });

  it('says when the number of boards cannot be read', async () => {
    const f = signedIn();
    f.state.preview = { ok: false, status: 500 };
    const h = await open({ f });
    await h.user.click(button('Delete account'));
    expect(screen.getByText('Could not check how many meeting boards would be lost.')).toBeTruthy();
    expectNoJapanese();
  });

  const scheduled = (more: Partial<Me> = {}) => signedIn({ deletion: { purgeAt: '2027-01-18T03:00:00.000Z', boards: 1000, more: true }, ...more });

  it('shows a scheduled deletion with the ways on', async () => {
    const h = await open({ f: scheduled() });
    expect(facts('This account is scheduled for deletion')).toEqual(['Deletion date', 'Jan 18, 2027 (Japan time)', 'What will be lost', '1000 or more meeting boards']);
    reads(section('This account is scheduled for deletion'), 'Meeting detection and AI updates have stopped.', 'Cancelling brings the account back', 'Cancel deletion', 'Sign out');
    await h.user.click(button('Delete now'));
    reads(screen.getByRole('group', { name: 'Delete everything permanently, right now?' }), 'stored meeting boards of this account (1000 or more meeting boards)', 'To confirm, type “delete”');
    expectNoJapanese();
    await h.user.type(screen.getByRole('textbox', { name: /To confirm/ }), 'delete');
    await h.user.click(button('Delete permanently'));
    expect(screen.getByRole('status').textContent).toBe('The account has been deleted.');
    expectNoJapanese();
  });

  it('signs out from there, and tells a member who may cancel', async () => {
    const h = await open({ f: scheduled({ role: 'member' }) });
    reads(section('This account is scheduled for deletion'), 'Only an owner of the account can cancel the deletion or delete now.');
    expectNoJapanese();
    await h.user.click(button('Sign out'));
    expect(screen.getByRole('status').textContent).toBe('You have signed out.');
    expectNoJapanese();
  });
});
