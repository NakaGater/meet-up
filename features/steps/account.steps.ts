/** Steps about the account screen (web/account.html) and the usage limit of the free plan. */
import { Then, When } from '@cucumber/cucumber';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { check, equal, eventually, http, visible } from '../support/harness.js';
import type { BoardLink } from '../support/harness.js';
import { dev, SESSION } from '../support/tenant.js';
import { RESULTS_HEADING, RESULTS_STOPPED } from '../../src/core/results.js';
import type { PageBlock } from './notion-results.steps.js';
import { SHOTS } from '../support/app.js';
import { ADMIN_KEY, BASE, authHeader, boardWhere, parseBoardUrl, sim, snapshot } from '../support/app.js';
import { api, cookiesOf, pageOf, tenant } from '../support/tenant.js';
import type { MeetUpWorld } from '../support/world.js';

const screen = (world: MeetUpWorld) => pageOf(world, 'A');

/** A person who has the screen open goes to it again; anybody else opens it in a browser of their own, signed in nowhere. */
When('{person}がアカウント画面を開く', async function (this: MeetUpWorld, name: string) {
  const page = this.pages.get(name);
  if (page) await page.goto(`${BASE}/account.html`);
  else this.pages.set(name, await this.env.open(`${BASE}/account.html`, { board: false }));
});

When('{person}がブラウザーの言語を英語にしてアカウント画面を開く', async function (this: MeetUpWorld, name: string) {
  this.pages.set(name, await this.env.open(`${BASE}/account.html`, { board: false, locale: 'en-US' }));
});

Then('サインインの入口はこのサイトのサインインの経路を指している', async function (this: MeetUpWorld) {
  equal(await this.page('訪問者').getByRole('link', { name: 'Notion でサインイン' }).getAttribute('href'), '/oauth/notion/start', 'the way in is the sign-in route of this site');
});


/* ---------- registering and removing a page ---------- */

const box = (world: MeetUpWorld) => screen(world).getByLabel('Notion ページの URL または ID');

When('利用者Aが読めないページのIDを登録欄に入れる', async function (this: MeetUpWorld) {
  await box(this).fill(randomUUID());
});

When('利用者Aがそのページの共有URLを登録欄に貼る', async function (this: MeetUpWorld) {
  const { pageId } = tenant(this).note!;
  await box(this).fill(`https://www.notion.so/Weekly-${pageId.replaceAll('-', '')}`);
});

Then('そのリンクはNotionのそのページを指し、こちらのページを渡さないよう noopener noreferrer が付いている', async function (this: MeetUpWorld) {
  const open = screen(this).getByRole('link', { name: 'Notion のページを開く' });
  equal(await open.getAttribute('href'), `https://www.notion.so/${tenant(this).note!.pageId.replaceAll('-', '')}`, 'it links to the page at Notion');
  equal(await open.getAttribute('rel'), 'noopener noreferrer', 'without handing Notion this page');
});

Then('セッションのない要求には、登録したページの一覧は開かれない', async function () {
  equal((await http('GET', `${BASE}/api/watched-pages`, undefined, {})).status, 401, 'the list is not open to anybody without the session');
});

When('利用者Aが幅720のアカウント画面をドキュメント用のスクリーンショットに撮る', async function (this: MeetUpWorld) {
  mkdirSync(SHOTS, { recursive: true });
  await screen(this).setViewportSize({ width: 720, height: 900 });
  await screen(this).screenshot({ path: `${SHOTS}/account.png`, fullPage: true });
});

Then('サーバーでもアカウントが監視するページは0件になっている', async function (this: MeetUpWorld) {
  const listed = await eventually('the server agrees', () => screen(this).evaluate(async () => (await (await fetch('/api/watched-pages')).json()).pages.length), (count) => count === 0);
  equal(listed, 0, 'the account watches no page');
});

/* ---------- signing out ---------- */

Then('{person}のセッションは終わっている', async function (this: MeetUpWorld, name: string) {
  equal(await this.page(name).evaluate(async () => (await fetch('/api/me')).status), 401, 'the session is over');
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

/** The page is titled at Notion (the title is the page's, not the meeting's), and its meeting is under way. */
When('利用者Aが、Notionの題名が{text}のページを登録する', async function (this: MeetUpWorld, pageTitle: string) {
  const state = tenant(this);
  const first = (await dev('/dev/meetings', { workspace: state.workspace, title: '定例', pageTitle })) as { pageId: string; blockId: string };
  state.note = first;
  this.remember('blocks', [first.blockId]);
  await box(this).fill(first.pageId);
  await screen(this).getByRole('button', { name: '登録', exact: true }).click();
});

const linksIn = async (world: MeetUpWorld): Promise<BoardLink[]> => (await dev('/dev/workspace/state', { workspace: tenant(world).workspace })).boardLinks as BoardLink[];

When('そのページで会議ノートが{int}回続けて始まり、そのたびにNotionの通知が届いてボードのリンクが貼られ、{int}回目より前の会議は録音が止まって終わる', async function (this: MeetUpWorld, count: number, last: number) {
  equal(last, count, 'the last meeting is the one that stays open');
  const state = tenant(this);
  const blocks = this.recall<string[]>('blocks');
  for (let n = 1; n <= count; n += 1) {
    if (n > 1) blocks.push(((await dev('/dev/meetings', { workspace: state.workspace, pageId: state.note!.pageId, title: `${n} 回目の会議` })) as { blockId: string }).blockId);
    await dev('/dev/webhook', { pageId: state.note!.pageId, workspace: state.workspace });
    const links = await eventually(`the board link of meeting ${n}`, () => linksIn(this), (found) => found.length === n);
    if (n === count) continue;
    // a free account may have two live boards at a time: each meeting ends before the next one starts
    await dev('/dev/end', { workspace: state.workspace, blockId: blocks[n - 1] as string });
    const link = links.find((entry) => entry.blockId === blocks[n - 1]) as BoardLink;
    await boardWhere(parseBoardUrl(link.url), `meeting ${n} ended`, (found) => found.meeting.status === 'ended');
  }
  this.remember('links', await linksIn(this));
});

const linkOf = (world: MeetUpWorld, n: number): BoardLink => {
  const found = world.recall<BoardLink[]>('links').find((link) => link.blockId === world.recall<string[]>('blocks')[n - 1]);
  check(found, `the board link of meeting ${n}`);
  return found;
};

Then('{int}回目の会議のボードでは、AIが動いていた', async function (this: MeetUpWorld, n: number) {
  equal((await snapshot(parseBoardUrl(linkOf(this, n).url))).meeting.aiPaused, '', `the AI works on meeting ${n}`);
});

Then('{int}回目の会議は進行中で、AIは無料プランの上限で止められている', async function (this: MeetUpWorld, n: number) {
  const board = await snapshot(parseBoardUrl(linkOf(this, n).url));
  equal([board.meeting.status, board.meeting.aiPaused], ['live', 'plan'], 'the meeting is live, its AI stopped at the limit of the plan');
});

When('参加者の{person}が、{int}回目の会議のボードをアウトライン表示で開く', async function (this: MeetUpWorld, name: string, n: number) {
  this.pages.set(name, await this.env.open(linkOf(this, n).url, { name, view: 'outline' }));
});

When('会議ノートの録音がすべて止まる', async function (this: MeetUpWorld) {
  for (const blockId of this.recall<string[]>('blocks')) await dev('/dev/end', { workspace: tenant(this).workspace, blockId });
});

/* ---------- boards at once, and a meeting the plan stopped ---------- */

When('そのページで会議ノートが{int}回続けて始まり、どの録音も止まらないまま、そのたびにNotionの通知が届く', async function (this: MeetUpWorld, count: number) {
  const state = tenant(this);
  const blocks = this.recall<string[]>('blocks');
  for (let n = 1; n <= count; n += 1) {
    if (n > 1) blocks.push(((await dev('/dev/meetings', { workspace: state.workspace, pageId: state.note!.pageId, title: `${n} 回目の会議` })) as { blockId: string }).blockId);
    await dev('/dev/webhook', { pageId: state.note!.pageId, workspace: state.workspace });
  }
});

Then('ボードのリンクは{int}件で、{int}回目の会議にはボードがない', async function (this: MeetUpWorld, count: number, n: number) {
  const links = await linksIn(this);
  equal(links.length, count, 'the page holds the links of the boards that were made');
  check(!links.some((link) => link.blockId === this.recall<string[]>('blocks')[n - 1]), `meeting ${n} has no board`);
});

When('定期巡回が繰り返され、{int}回目の会議が終了済みになる', async function (this: MeetUpWorld, n: number) {
  const meeting = parseBoardUrl(linkOf(this, n).url);
  // (The sweep sends a tick to a meeting without AI once it has been silent for a moment.)
  await eventually(`meeting ${n} ended`, async () => (await sim.sweep(), (await snapshot(meeting)).meeting.status), (status) => status === 'ended', 30_000);
});

const blocksOfPage = async (world: MeetUpWorld): Promise<PageBlock[]> => {
  const state = tenant(world);
  return ((await dev('/dev/workspace/state', { workspace: state.workspace })).pages as Record<string, PageBlock[]>)[state.note!.pageId] ?? [];
};

Then('Notionのページに結果の欄が{int}つ書かれ、{int}回目の会議の結果の欄はAIが止まったことを伝えている', async function (this: MeetUpWorld, sections: number, n: number) {
  const blocks = await eventually('the results sections in the page', () => blocksOfPage(this), (found) => found.filter((entry) => entry.block.type === 'heading' && entry.block.text === RESULTS_HEADING).length === sections);
  const notices = blocks.filter((entry) => entry.block.text === RESULTS_STOPPED);
  equal(notices.length, 1, `only the section of meeting ${n}, whose AI the plan stopped, says so`);
  this.remember('stopped', notices[0]);
  check(blocks.every((entry) => entry.ours), 'every block of the sections is one the app created');
});

/* ---------- from a limit to the plans ---------- */

When('{int}回目の会議の録音が止まって終わり、{int}回目の会議ノートが始まってボードのリンクが貼られる', async function (this: MeetUpWorld, ended: number, next: number) {
  const state = tenant(this);
  const blocks = this.recall<string[]>('blocks');
  await dev('/dev/end', { workspace: state.workspace, blockId: blocks[ended - 1] as string });
  await boardWhere(parseBoardUrl(linkOf(this, ended).url), `meeting ${ended} ended`, (found) => found.meeting.status === 'ended');
  blocks.push(((await dev('/dev/meetings', { workspace: state.workspace, pageId: state.note!.pageId, title: `${next} 回目の会議` })) as { blockId: string }).blockId);
  await dev('/dev/webhook', { pageId: state.note!.pageId, workspace: state.workspace });
  this.remember('links', await eventually(`the board link of meeting ${next}`, () => linksIn(this), (found) => found.length === next));
});

const PRICING = `${BASE}/welcome.html#pricing`;

/** The link opens a tab of its own (the meeting goes on in this one): it is followed in one. */
Then('{person}の画面の{text}リンクをたどると、紹介ページの料金の欄が開く', async function (this: MeetUpWorld, name: string, text: string) {
  const page = this.page(name);
  const link = page.getByRole('link', { name: text, exact: true });
  equal([await link.getAttribute('target'), await link.getAttribute('rel')], ['_blank', 'noopener noreferrer'], 'the link opens a tab of its own and hands this page to nobody');
  const opened = await page.context().newPage();
  await opened.goto(new URL((await link.getAttribute('href')) as string, page.url()).href);
  equal(opened.url(), PRICING, 'the link leads to the pricing section of this site');
  await visible(opened.locator('#pricing').getByRole('heading', { name: '料金', exact: true }), 'the pricing section');
  await opened.close();
});

Then('その1行の{text}のリンクは、ページ全体で1つだけで、たどると紹介ページの料金の欄に行き着く', async function (this: MeetUpWorld, text: string) {
  const linked = (await blocksOfPage(this)).filter((entry) => entry.block.type === 'paragraph' && entry.block.link !== undefined);
  equal(linked.map((entry) => entry.id), [this.recall<PageBlock>('stopped').id], 'the one line of the meeting the plan stopped is the only one with a link');
  const link = (linked[0] as PageBlock).block as { link: { text: string; url: string } };
  equal([link.link.text, link.link.url], [text, `${BASE}/api/go/plans?from=notion`], 'the link is on the last words and goes by way of this site');
  const answer = await fetch(link.link.url, { redirect: 'manual' });
  equal([answer.status, answer.headers.get('location'), answer.headers.get('set-cookie')], [302, PRICING, null], 'it redirects to the pricing section and sets nothing');
});

Then('運用者の今月の集計には、上限で止まった会議と、ボードとNotionからの「プランを見る」が数えられている', async function () {
  const { status, body } = await http('GET', `${BASE}/api/admin/funnel`, undefined, authHeader(ADMIN_KEY));
  equal(status, 200, 'the operator reads the funnel of the month');
  const funnel = body as { stopped: { meetings: number }; plansOpened: { board: number; notion: number } };
  check(funnel.stopped.meetings >= 1 && funnel.plansOpened.board >= 1 && funnel.plansOpened.notion >= 1, `the funnel counted the stop and both ways to the plans: ${JSON.stringify(funnel)}`);
  equal((await http('GET', `${BASE}/api/admin/funnel`)).status, 401, 'nobody without the admin key reads it');
});

/** Every entry of the operator's list (all its pages). */
async function interestList(): Promise<Array<{ accountId: string; plan: string; email: string }>> {
  const all: Array<{ accountId: string; plan: string; email: string }> = [];
  for (let cursor: string | undefined, first = true; first || cursor !== undefined; first = false) {
    const { status, body } = await http('GET', `${BASE}/api/admin/plan-interest${cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`}`, undefined, authHeader(ADMIN_KEY));
    equal(status, 200, 'the operator reads the list');
    all.push(...(body.interests as typeof all));
    cursor = body.next as string | undefined;
  }
  return all;
}

/** The account of the scenario's sign-in (remembered: after its deletion nobody is signed in to ask). */
async function accountOf(world: MeetUpWorld): Promise<string> {
  const state = tenant(world);
  state.meAccountId ??= ((await api(screen(world), 'GET', '/api/me')).body as { account: { id: string } }).account.id;
  return state.meAccountId;
}

Then('運用者の一覧には、利用者Aのアカウントの申し込みが、メールアドレス{text}とプラン{text}で載っている', async function (this: MeetUpWorld, email: string, plan: string) {
  const accountId = await accountOf(this);
  equal((await interestList()).filter((entry) => entry.accountId === accountId).map((entry) => [entry.email, entry.plan]), [[email, plan]], 'the operator sees the address the person left, once');
});

Then('運用者の一覧に、利用者Aのアカウントの申し込みはない', async function (this: MeetUpWorld) {
  const accountId = await accountOf(this);
  equal((await interestList()).filter((entry) => entry.accountId === accountId), [], 'nothing of the account is in the list');
  equal((await http('GET', `${BASE}/api/admin/plan-interest`)).status, 401, 'nobody without the admin key reads the list');
});

/* ---------- registering what is not a page ---------- */

When('利用者Aがページの中のブロックのIDを登録欄に入れる', async function (this: MeetUpWorld) {
  await box(this).fill(tenant(this).note!.blockId);
});

/* ---------- the team ---------- */

const meetingsOf = (world: MeetUpWorld, name: string): Promise<string[]> =>
  world.page(name).evaluate(async () => (await (await fetch('/api/my/meetings')).json()).meetings.map((meeting: { title: string }) => meeting.title));

Then('{person}の会議の一覧は{text}である', async function (this: MeetUpWorld, name: string, title: string) {
  equal(await meetingsOf(this, name), [title], `${name} finds the meeting among their own`);
});

Then('{person}の会議の一覧は空である', async function (this: MeetUpWorld, name: string) {
  equal(await meetingsOf(this, name), [], `the list of ${name} is empty`);
});

Then('招待リンクはこのサイトのアカウント画面を指し、192ビット以上のトークンをフラグメントに持つ', async function (this: MeetUpWorld) {
  const invite: string = await screen(this).getByLabel('このリンクは、いまだけ表示されます（保存されません）').inputValue();
  const token = invite.split('#join=')[1] ?? '';
  check(invite.startsWith(`${BASE}/account.html#join=`) && token.length >= 32, 'the invite link leads to the account page of this site, with a token of at least 192 bits in its fragment');
  this.remember('invite', invite);
  this.remember('token', token);
});

Then('クリップボードには招待リンクが入っている', async function (this: MeetUpWorld) {
  equal(await screen(this).evaluate(() => navigator.clipboard.readText()), this.recall('invite'), 'the clipboard holds the link');
});

/** The invited person's browser: the simulated Notion is told through the query who consents (the person's user, or a stranger), and whose workspace it is. */
async function openInvite(world: MeetUpWorld, name: string, workspace: string): Promise<void> {
  const state = tenant(world);
  const user = name === '利用者A' ? state.users.A : name === '利用者B' ? state.users.B : randomUUID();
  const context = await world.env.context();
  await context.route('**/dev/notion/oauth/authorize*', (route: { request(): { url(): string }; continue(options: { url: string }): Promise<void> }) =>
    route.continue({ url: `${route.request().url()}&workspace=${workspace}&user=${user}` }));
  const page = await world.env.open(world.recall<string>('invite'), { context, board: false });
  world.pages.set(name, page);
  if (name === '利用者B') {
    state.contexts.B = context;
    state.pages.B = page;
  }
}

When('{person}が招待リンクを開く', async function (this: MeetUpWorld, name: string) {
  await openInvite(this, name, tenant(this).workspace);
});

/** A colleague whose Notion connection is a workspace of their own: it reads nothing of the workspace of the person who invited them. */
When('{person}が自分のNotionワークスペースで招待リンクを開く', async function (this: MeetUpWorld, name: string) {
  await openInvite(this, name, randomUUID());
});

Then('{person}の画面のアドレスはアカウント画面だけで、トークンは含まれていない', function (this: MeetUpWorld, name: string) {
  equal(this.page(name).url(), `${BASE}/account.html`, 'the token is taken out of the address');
});

Then('どの通信のURLにも招待のトークンは含まれていない', async function (this: MeetUpWorld) {
  const token = this.recall<string>('token');
  for (const request of await this.env.recorded()) check(!request.url.includes(token), `no request carries the invite token in its address: ${new URL(request.url).pathname}`);
});

Then('利用者Bは利用者Aのアカウントのメンバーとしてサインインしている', async function (this: MeetUpWorld) {
  const me = (name: string) => this.page(name).evaluate(async () => (await (await fetch('/api/me')).json()));
  const [meA, meB] = [await me('利用者A'), await me('利用者B')];
  equal([meB.account.id, meB.account.role, meB.user.id], [meA.account.id, 'member', tenant(this).users.B], "B is a member of A's account");
});

Then('{person}の画面のどこにも{text}はない', async function (this: MeetUpWorld, name: string, text: string) {
  check(!(await this.page(name).content()).includes(text), `${text} is nowhere on the screen of ${name}`);
});

Then('ボードは今もリンクで開き、会議名は{text}である', async function (this: MeetUpWorld, title: string) {
  equal((await snapshot(tenant(this).meetingA!)).meeting.title, title, 'the board still opens by its link');
});
