/**
 * A1: the account screen (web/account.html), driven in the browser the way a person uses it: sign in with
 * Notion (the simulated one), land on the account page, see who is signed in, register a page by its URL, see
 * it listed, remove it after the confirmation, sign out and see the signed-out view. Also: the page opens
 * from the "connected" page, and is served with the policy of the site's other pages (a script blocked by it
 * would be a console error, which fails a scenario).
 *
 * A2: the usage limit of the free plan as people see it: the sixth meeting of the month gets its board with
 * the AI stopped, the board says why, and the account screen says that the limit is reached.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { check, equal, eventually, http, visible } from './harness.js';
import type { BoardLink } from './harness.js';
import { dev, signInInBrowser } from './oauth.js';
import { SHOTS } from './shots.js';
import { BASE, parseBoardUrl, snapshot, type Scenario } from './world.js';

export const account: Scenario[] = [
  {
    id: 'A1',
    title: 'account screen: sign in, see who is signed in, register a page, remove it, sign out',
    async run(env) {
      const workspace = randomUUID();
      const user = randomUUID();
      // The refusals this scenario provokes on purpose: nobody signed in (the signed-out view asks who it is), a page that cannot be read.
      env.allowConsole(/status of (401|404)/);

      // --- Not signed in: the screen explains and offers the way in.
      const visitor = await env.open(`${BASE}/account.html`, { board: false });
      await visible(visitor.getByRole('heading', { level: 2, name: 'サインインしていません' }), 'the signed-out view');
      equal(await visitor.getByRole('link', { name: 'Notion でサインイン' }).getAttribute('href'), '/oauth/notion/start', 'the way in is the sign-in route of this site');

      // --- Sign in; the page the sign-in ends on leads to the account screen.
      const context = await env.context();
      const connected = await signInInBrowser(env, context, workspace, user);
      equal(connected.url(), `${BASE}/connected.html`, 'the sign-in ends on the "connected" page');
      await connected.getByRole('link', { name: 'アカウント画面を開く' }).click();
      await connected.waitForURL(`${BASE}/account.html`);
      await visible(connected.getByRole('heading', { level: 2, name: 'サインイン中' }), 'the signed-in view');
      await visible(connected.getByText('simulated user', { exact: true }), 'the name Notion gave');
      await visible(connected.getByText('無料プラン', { exact: true }), 'the plan');
      await visible(connected.getByText('接続されています', { exact: true }), 'the Notion connection');
      await visible(connected.getByText('登録したページはまだありません。'), 'no page is registered yet');
      await visible(connected.getByText(/まだ会議がありません/), 'no meeting yet');

      // --- A page that the connection cannot read says what to do.
      const box = connected.getByLabel('Notion ページの URL または ID');
      await box.fill(randomUUID());
      await connected.getByRole('button', { name: '登録', exact: true }).click();
      await visible(connected.getByRole('alert').filter({ hasText: '共有' }), 'the page that cannot be read is explained');

      // --- Register a page by pasting its URL.
      const { pageId } = await dev('/dev/meetings', { workspace, title: '定例' });
      await box.fill(`https://www.notion.so/Weekly-${pageId.replaceAll('-', '')}`);
      await connected.getByRole('button', { name: '登録', exact: true }).click();
      const open = connected.getByRole('link', { name: 'Notion のページを開く' });
      await visible(open, 'the page appears in the list');
      equal(await open.getAttribute('href'), `https://www.notion.so/${pageId.replaceAll('-', '')}`, 'it links to the page at Notion');
      equal(await open.getAttribute('rel'), 'noopener noreferrer', 'without handing Notion this page');
      equal(await box.inputValue(), '', 'the box is empty again');
      equal(((await http('GET', `${BASE}/api/watched-pages`, undefined, {})).status), 401, 'the list is not open to anybody without the session');

      mkdirSync(SHOTS, { recursive: true });
      await connected.setViewportSize({ width: 720, height: 900 });
      await connected.screenshot({ path: `${SHOTS}/account.png`, fullPage: true });

      // --- Remove it, after the confirmation.
      await connected.getByRole('button', { name: /の登録を外す$/ }).click();
      await visible(connected.getByText('このページの登録を外しますか？', { exact: false }), 'the confirmation');
      await connected.getByRole('button', { name: 'やめる' }).click();
      await visible(open, 'the page is still there after "やめる"');
      await connected.getByRole('button', { name: /の登録を外す$/ }).click();
      await connected.getByRole('button', { name: '外す', exact: true }).click();
      await visible(connected.getByText('登録したページはまだありません。'), 'the page is gone');
      const listed = await eventually('the server agrees', () => connected.evaluate(async () => (await (await fetch('/api/watched-pages')).json()).pages.length), (count) => count === 0);
      equal(listed, 0, 'the account watches no page');

      // --- Sign out.
      await connected.getByRole('button', { name: 'サインアウト', exact: true }).click();
      await visible(connected.getByRole('heading', { level: 2, name: 'サインインしていません' }), 'the signed-out view after signing out');
      await visible(connected.getByText('サインアウトしました。'), 'a word on it');
      equal(await connected.evaluate(async () => (await fetch('/api/me')).status), 401, 'the session is over');
      check(!(await context.cookies()).some((cookie: { name: string }) => cookie.name === '__Host-meetup-session'), 'the session cookie is gone');
      equal(await connected.evaluate(() => JSON.stringify([localStorage.length, sessionStorage.length])), '[0,0]', 'nothing is kept in the browser');
    },
  },
  {
    id: 'A2',
    title: 'usage limit: the sixth meeting of a free account in a month gets its board with the AI stopped; the board and the account screen say so',
    async run(env) {
      const workspace = randomUUID();
      const user = randomUUID();
      const context = await env.context();
      const screen = await signInInBrowser(env, context, workspace, user);
      await screen.goto(`${BASE}/account.html`);
      await visible(screen.getByText('今月の会議', { exact: false }).first(), 'the account screen shows the meetings of the month');

      // --- Six meeting notes start in the page the person registered, one after the other.
      const linksIn = async (): Promise<BoardLink[]> => (await dev('/dev/workspace/state', { workspace })).boardLinks as BoardLink[];
      const first = await dev('/dev/meetings', { workspace, title: '1 回目の会議' });
      await screen.getByLabel('Notion ページの URL または ID').fill(first.pageId);
      await screen.getByRole('button', { name: '登録', exact: true }).click();
      await visible(screen.getByRole('link', { name: 'Notion のページを開く' }), 'the page is registered');
      const blocks: string[] = [first.blockId];
      for (let n = 1; n <= 6; n += 1) {
        if (n > 1) blocks.push((await dev('/dev/meetings', { workspace, pageId: first.pageId, title: `${n} 回目の会議` })).blockId);
        await dev('/dev/webhook', { pageId: first.pageId, workspace });
        await eventually(`the board link of meeting ${n}`, linksIn, (links) => links.length === n);
      }
      const links = await linksIn();
      const linkOf = (n: number): BoardLink => links.find((link) => link.blockId === blocks[n - 1]) as BoardLink;

      // --- The fifth is within the plan; the sixth has its board and link all the same, with the AI stopped from the start.
      const NOTICE = 'このアカウントの今月の利用上限に達したため、AI による整理を停止しました。手作業での編集は続けられます。';
      equal((await snapshot(parseBoardUrl(linkOf(5).url))).meeting.aiPaused, '', 'the AI works on the fifth meeting');
      const sixth = parseBoardUrl(linkOf(6).url);
      equal([(await snapshot(sixth)).meeting.status, (await snapshot(sixth)).meeting.aiPaused], ['live', 'plan'], 'the sixth meeting is live, its AI stopped at the limit of the plan');
      const board = await env.open(linkOf(6).url, { name: '佐藤', view: 'outline' });
      await visible(board.getByText(NOTICE), 'the board of the sixth meeting says why the AI is stopped');
      const within = await env.open(linkOf(5).url, { name: '佐藤', view: 'outline' });
      await visible(within.getByRole('banner').getByRole('heading', { name: '5 回目の会議', level: 1 }), 'the board of the fifth meeting');
      equal(await within.getByText(NOTICE).count(), 0, 'the board of the fifth meeting has no such notice');

      // --- The account screen says that the limit of the month is reached.
      await screen.reload();
      await visible(screen.getByRole('status').filter({ hasText: '今月の会議数の上限に達しました' }), 'the account screen says the limit is reached');

      for (const blockId of blocks) await dev('/dev/end', { workspace, blockId });
    },
  },
];
