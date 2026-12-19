/** Steps about the account screen (web/account.html) and the usage limit of the free plan. */
import { Then, When } from '@cucumber/cucumber';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { check, equal, eventually, http, visible } from '../../e2e/harness.js';
import type { BoardLink } from '../../e2e/harness.js';
import { dev, SESSION } from '../../e2e/oauth.js';
import { SHOTS } from '../../e2e/shots.js';
import { BASE, parseBoardUrl, snapshot } from '../../e2e/world.js';
import { cookiesOf, pageOf, tenant } from '../support/tenant.js';
import type { MeetUpWorld } from '../support/world.js';

const screen = (world: MeetUpWorld) => pageOf(world, 'A');

When('訪問者がアカウント画面を開く', async function (this: MeetUpWorld) {
  this.pages.set('訪問者', await this.env.open(`${BASE}/account.html`, { board: false }));
});

Then('サインインの入口はこのサイトのサインインの経路を指している', async function (this: MeetUpWorld) {
  equal(await this.page('訪問者').getByRole('link', { name: 'Notion でサインイン' }).getAttribute('href'), '/oauth/notion/start', 'the way in is the sign-in route of this site');
});

When('利用者Aが「アカウント画面を開く」リンクを押す', async function (this: MeetUpWorld) {
  const page = screen(this);
  await page.getByRole('link', { name: 'アカウント画面を開く' }).click();
  await page.waitForURL(`${BASE}/account.html`);
});

When('利用者Aがアカウント画面を開く', async function (this: MeetUpWorld) {
  await screen(this).goto(`${BASE}/account.html`);
});

When('利用者Aがアカウント画面を再読み込みする', async function (this: MeetUpWorld) {
  await screen(this).reload();
});

/* ---------- registering and removing a page ---------- */

const box = (world: MeetUpWorld) => screen(world).getByLabel('Notion ページの URL または ID');

When('利用者Aが読めないページのIDを登録欄に入れて{text}を押す', async function (this: MeetUpWorld, button: string) {
  await box(this).fill(randomUUID());
  await screen(this).getByRole('button', { name: button, exact: true }).click();
});

Then('{person}の画面に副見出し{text}が表示される', async function (this: MeetUpWorld, name: string, heading: string) {
  await visible(this.page(name).getByRole('heading', { level: 2, name: heading }), `the ${heading} view`);
});

Then('{person}の画面に{text}の表示がある', async function (this: MeetUpWorld, name: string, text: string) {
  await visible(this.page(name).getByText(text, { exact: true }), `exactly ${text}`);
});

Then('{person}の画面に{text}の表示が出ている', async function (this: MeetUpWorld, name: string, text: string) {
  await visible(this.page(name).getByText(text, { exact: false }).first(), `the page shows ${text}`);
});

Then('{person}の画面に{text}リンクがある', async function (this: MeetUpWorld, name: string, link: string) {
  await visible(this.page(name).getByRole('link', { name: link }), `the ${link} link`);
});

Then('利用者Aの画面に、ページを共有するよう案内する警告が表示される', async function (this: MeetUpWorld) {
  await visible(screen(this).getByRole('alert').filter({ hasText: '共有' }), 'the page that cannot be read is explained');
});

When('利用者Aがそのページの共有URLを登録欄に貼って{text}を押す', async function (this: MeetUpWorld, button: string) {
  const { pageId } = tenant(this).note!;
  await box(this).fill(`https://www.notion.so/Weekly-${pageId.replaceAll('-', '')}`);
  await screen(this).getByRole('button', { name: button, exact: true }).click();
});

Then('そのリンクはNotionのそのページを指し、こちらのページを渡さないよう noopener noreferrer が付いている', async function (this: MeetUpWorld) {
  const open = screen(this).getByRole('link', { name: 'Notion のページを開く' });
  equal(await open.getAttribute('href'), `https://www.notion.so/${tenant(this).note!.pageId.replaceAll('-', '')}`, 'it links to the page at Notion');
  equal(await open.getAttribute('rel'), 'noopener noreferrer', 'without handing Notion this page');
});

Then('登録欄は空に戻っている', async function (this: MeetUpWorld) {
  equal(await box(this).inputValue(), '', 'the box is empty again');
});

Then('セッションのない要求には、登録したページの一覧は開かれない', async function () {
  equal((await http('GET', `${BASE}/api/watched-pages`, undefined, {})).status, 401, 'the list is not open to anybody without the session');
});

When('利用者Aが幅720のアカウント画面をドキュメント用のスクリーンショットに撮る', async function (this: MeetUpWorld) {
  mkdirSync(SHOTS, { recursive: true });
  await screen(this).setViewportSize({ width: 720, height: 900 });
  await screen(this).screenshot({ path: `${SHOTS}/account.png`, fullPage: true });
});

When('利用者Aがページの{text}ボタンを押す', async function (this: MeetUpWorld, label: string) {
  await screen(this).getByRole('button', { name: new RegExp(`${label}$`) }).click();
});

When('利用者Aが{text}を押す', async function (this: MeetUpWorld, label: string) {
  await screen(this).getByRole('button', { name: label, exact: true }).click();
});

Then('サーバーでもアカウントが監視するページは0件になっている', async function (this: MeetUpWorld) {
  const listed = await eventually('the server agrees', () => screen(this).evaluate(async () => (await (await fetch('/api/watched-pages')).json()).pages.length), (count) => count === 0);
  equal(listed, 0, 'the account watches no page');
});

/* ---------- signing out ---------- */

Then('利用者Aのセッションは終わっている', async function (this: MeetUpWorld) {
  equal(await screen(this).evaluate(async () => (await fetch('/api/me')).status), 401, 'the session is over');
});

Then('ブラウザにセッションのクッキーは残っていない', async function (this: MeetUpWorld) {
  check(!(await cookiesOf(this, 'A')).some((cookie) => cookie.name === SESSION), 'the session cookie is gone');
});

Then('ブラウザには何も保存されていない', async function (this: MeetUpWorld) {
  equal(await screen(this).evaluate(() => JSON.stringify([localStorage.length, sessionStorage.length])), '[0,0]', 'nothing is kept in the browser');
});

/* ---------- the usage limit ---------- */

When('利用者Aが、ページ{text}を登録する', async function (this: MeetUpWorld, title: string) {
  const state = tenant(this);
  const first = (await dev('/dev/meetings', { workspace: state.workspace, title })) as { pageId: string; blockId: string };
  state.note = first;
  this.remember('blocks', [first.blockId]);
  await box(this).fill(first.pageId);
  await screen(this).getByRole('button', { name: '登録', exact: true }).click();
});

const linksIn = async (world: MeetUpWorld): Promise<BoardLink[]> => (await dev('/dev/workspace/state', { workspace: tenant(world).workspace })).boardLinks as BoardLink[];

When('そのページで会議ノートが6回続けて始まり、そのたびにNotionの通知が届いてボードのリンクが貼られる', async function (this: MeetUpWorld) {
  const state = tenant(this);
  const blocks = this.recall<string[]>('blocks');
  for (let n = 1; n <= 6; n += 1) {
    if (n > 1) blocks.push(((await dev('/dev/meetings', { workspace: state.workspace, pageId: state.note!.pageId, title: `${n} 回目の会議` })) as { blockId: string }).blockId);
    await dev('/dev/webhook', { pageId: state.note!.pageId, workspace: state.workspace });
    await eventually(`the board link of meeting ${n}`, () => linksIn(this), (links) => links.length === n);
  }
  this.remember('links', await linksIn(this));
});

const linkOf = (world: MeetUpWorld, n: number): BoardLink => {
  const found = world.recall<BoardLink[]>('links').find((link) => link.blockId === world.recall<string[]>('blocks')[n - 1]);
  check(found, `the board link of meeting ${n}`);
  return found;
};

Then('{int}回目の会議のボードでは、AIが動いている', async function (this: MeetUpWorld, n: number) {
  equal((await snapshot(parseBoardUrl(linkOf(this, n).url))).meeting.aiPaused, '', `the AI works on meeting ${n}`);
});

Then('{int}回目の会議は進行中で、AIは無料プランの上限で止められている', async function (this: MeetUpWorld, n: number) {
  const board = await snapshot(parseBoardUrl(linkOf(this, n).url));
  equal([board.meeting.status, board.meeting.aiPaused], ['live', 'plan'], 'the meeting is live, its AI stopped at the limit of the plan');
});

When('参加者の{person}が、{int}回目の会議のボードをアウトライン表示で開く', async function (this: MeetUpWorld, name: string, n: number) {
  this.pages.set(name, await this.env.open(linkOf(this, n).url, { name, view: 'outline' }));
});

Then('利用者Aの画面に、今月の会議数の上限に達したことを伝える表示が出る', async function (this: MeetUpWorld) {
  await visible(screen(this).getByRole('status').filter({ hasText: '今月の会議数の上限に達しました' }), 'the account screen says the limit is reached');
});

When('すべての会議ノートの録音が止まる', async function (this: MeetUpWorld) {
  for (const blockId of this.recall<string[]>('blocks')) await dev('/dev/end', { workspace: tenant(this).workspace, blockId });
});

