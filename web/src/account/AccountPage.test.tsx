// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountPage } from './AccountPage.js';
import type { AccountClient, MyMeeting, Result, WatchedPage } from './client.js';
import { MEETING_LIMIT_NOTICE, TIME_LIMIT_NOTICE } from './account.js';
import type { Me } from './account.js';

afterEach(cleanup);

const ME: Me = { name: '田中 花子', plan: 'free', notionConnected: true };
const page = (n: number, url = `https://www.notion.so/${String(n).padStart(32, '0')}`): WatchedPage => ({
  pageId: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  notionUrl: url,
  createdAt: '2026-12-01T00:00:00.000Z',
});
const meeting = (n: number, extra: Partial<MyMeeting> = {}): MyMeeting => ({
  id: `m${n}`,
  title: `定例 ${n}`,
  state: 'ended',
  createdAt: '2026-12-02T01:00:00.000Z',
  notionUrl: `https://www.notion.so/${String(n).padStart(32, '0')}`,
  ...extra,
});

/** A fake of the API: what each call answers is a field to set; every call is recorded. */
function fake(initial: { me?: Result<Me>; pages?: Result<WatchedPage[]>; meetings?: Array<Result<{ meetings: MyMeeting[]; next?: string }>> } = {}) {
  const calls: string[] = [];
  const state = {
    me: initial.me ?? ({ ok: true, data: ME } as Result<Me>),
    pages: initial.pages ?? ({ ok: true, data: [] } as Result<WatchedPage[]>),
    meetings: initial.meetings ?? [{ ok: true, data: { meetings: [] } } as Result<{ meetings: MyMeeting[] }>],
    add: undefined as Result<WatchedPage[]> | undefined,
    remove: undefined as Result<WatchedPage[]> | undefined,
    out: { ok: true, data: null } as Result<null>,
    disconnect: { ok: true, data: null } as Result<null>,
    del: { ok: true, data: null } as Result<null>,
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

describe('signed in: the usage of the month', () => {
  const END = '2026-01-31T15:00:00.000Z';
  const facts = (): string[] => [...section('サインイン中').querySelectorAll('dt, dd')].map((node) => node.textContent ?? '');

  it('shows nothing of usage when the server said nothing of it', async () => {
    await open();
    expect(facts()).toEqual(['名前', '田中 花子', 'プラン', '無料プラン']);
    expect(within(section('サインイン中')).queryByRole('status')).toBeNull();
  });

  it('free plan: the meetings used of five, the time used, and the day the counts start again', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, usage: { usedSeconds: 4800, meetingsUsed: 3, meetingsLimit: 5, periodEnd: END } } } }));
    expect(facts()).toEqual(['名前', '田中 花子', 'プラン', '無料プラン', '今月の会議', '3 / 5 回', '今月の AI 利用時間', '1時間20分', '次のリセット', '2月1日（日本時間）']);
    expect(within(section('サインイン中')).queryByRole('status')).toBeNull();
  });

  it('paid plan: the time used of the limit', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, plan: 'team', usage: { usedSeconds: 3600, limitSeconds: 144_000, periodEnd: END } } } }));
    expect(facts()).toEqual(['名前', '田中 花子', 'プラン', 'チームプラン', '今月の AI 利用時間', '1時間 / 40時間', '次のリセット', '2月1日（日本時間）']);
    expect(within(section('サインイン中')).queryByRole('status')).toBeNull();
  });

  it('says in the card when the limit of the month is reached', async () => {
    await open(fake({ me: { ok: true, data: { ...ME, plan: 'personal', usage: { usedSeconds: 36_000, limitSeconds: 36_000, periodEnd: END } } } }));
    expect(within(section('サインイン中')).getByRole('status').textContent).toBe(TIME_LIMIT_NOTICE);
    cleanup();
    await open(fake({ me: { ok: true, data: { ...ME, usage: { usedSeconds: 0, meetingsUsed: 5, meetingsLimit: 5, periodEnd: END } } } }));
    expect(within(section('サインイン中')).getByRole('status').textContent).toBe(MEETING_LIMIT_NOTICE);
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
    expect(ask.textContent).toContain('登録したページはそのまま残りますが');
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
  it('deletes the account only after the word is typed, and says what goes', async () => {
    const h = await open();
    await h.user.click(button('アカウントを削除する'));
    const ask = screen.getByRole('group', { name: 'アカウントを削除しますか？' });
    expect(ask.textContent).toContain('元に戻すことはできません');
    expect(ask.textContent).toContain('登録ページ');
    expect(ask.textContent).toContain('Notion との接続');
    const confirm = within(ask).getByRole('button', { name: '完全に削除する' }) as HTMLButtonElement;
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
    expect(screen.getByRole('status').textContent).toBe('アカウントを削除しました。');
  });
  it('can be called off, and says so when deleting failed', async () => {
    const h = await open();
    await h.user.click(button('アカウントを削除する'));
    await h.user.click(within(screen.getByRole('group', { name: 'アカウントを削除しますか？' })).getByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('group', { name: 'アカウントを削除しますか？' })).toBeNull();
    h.state.del = { ok: false, status: 503 };
    await h.user.click(button('アカウントを削除する'));
    await h.user.type(screen.getByLabelText('確認のため「削除」と入力してください'), ' 削除 ');
    await h.user.click(button('完全に削除する'));
    expect(within(section('サインアウトと削除')).getByRole('alert').textContent).toContain('アカウントを削除できませんでした');
    expect(screen.getByRole('heading', { level: 2, name: 'サインイン中' })).toBeTruthy();
  });
});
