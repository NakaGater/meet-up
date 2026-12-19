/**
 * A1: the account screen (web/account.html), driven in the browser the way a person uses it: sign in with
 * Notion (the simulated one), land on the account page, see who is signed in, register a page by its URL, see
 * it listed, remove it after the confirmation, sign out and see the signed-out view. Also: the page opens
 * from the "connected" page, and is served with the policy of the site's other pages (a script blocked by it
 * would be a console error, which fails a scenario).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { check, equal, eventually, http, visible } from './harness.js';
import { dev, signInInBrowser } from './oauth.js';
import { SHOTS } from './shots.js';
import { BASE, type Scenario } from './world.js';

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
];
