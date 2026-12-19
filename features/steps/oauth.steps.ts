/**
 * Steps about signing in with Notion (the public connection, OAuth) and registering pages. Notion is the local server's
 * simulator: its authorize page consents at once for the workspace and user named in the query.
 */
import { Given, Then, When } from '@cucumber/cucumber';
import { randomUUID } from 'node:crypto';
import { BASE, boardWhere, cardOf, lines, parseBoardUrl, sim, snapshot } from '../../e2e/world.js';
import { check, equal, eventually, http, visible } from '../../e2e/harness.js';
import type { BoardLink, Line } from '../../e2e/harness.js';
import { COOKIE, SESSION, api, dev, linksIn, notify } from '../../e2e/oauth.js';
import { cookiesOf, newTenant, pageOf, signIn, tenant } from '../support/tenant.js';
import type { MeetUpWorld } from '../support/world.js';

Given('顧客のNotionワークスペースに、利用者Aと利用者Bがいる', function (this: MeetUpWorld) {
  // The refusals this scenario provokes on purpose (not signed in, a forged request, a page that cannot be registered) are
  // declared by the scenario's tag.
  newTenant(this);
});

When('利用者Aがブラウザでサインインを始め、Notionの同意画面で許可する', async function (this: MeetUpWorld) {
  await signIn(this, 'A');
});

When('利用者Bが別のブラウザでサインインを始め、Notionの同意画面で許可する', async function (this: MeetUpWorld) {
  await signIn(this, 'B');
});

Then('ブラウザはURLに何も残らない「接続できました」のページで終わる', async function (this: MeetUpWorld) {
  const page = pageOf(this, 'A');
  equal(page.url(), `${BASE}/connected.html`, 'the browser ends on the page that says it worked, with nothing in its URL');
  await visible(page.getByRole('heading', { name: '接続できました', level: 1 }), 'the "connected" page');
});


Then('サインインが終わったので、状態確認のクッキーは消えている', async function (this: MeetUpWorld) {
  check(!(await cookiesOf(this, 'A')).some((cookie) => cookie.name === COOKIE), 'the state cookie is gone once the sign-in is over');
});

Then('ブラウザはHttpOnly・Secure・SameSite=Laxで30日間続くセッションのクッキーを持っている', async function (this: MeetUpWorld) {
  const session = (await cookiesOf(this, 'A')).find((found) => found.name === SESSION);
  check(session, 'the browser holds a session cookie');
  equal([session.httpOnly, session.secure, session.sameSite, session.path], [true, true, 'Lax', '/'], 'the session cookie is HttpOnly, Secure, SameSite=Lax, for this host only');
  check(session.value.length >= 43, 'the session id has at least 256 bits (43 base64url characters)');
  const days = (session.expires - Date.now() / 1000) / 86400;
  check(days > 29 && days <= 30, `the session cookie lasts 30 days (${days})`);
  tenant(this).session = session;
});

Then('スクリプトからはどのクッキーも読めない', async function (this: MeetUpWorld) {
  equal(await pageOf(this, 'A').evaluate(() => document.cookie), '', 'no script of the page can read a cookie');
});

Then('ブラウザはNotionから戻る際にcodeと十分に長いstateを受け取っている', async function (this: MeetUpWorld) {
  const chain = (await this.env.recorded()).filter((request) => request.page === 1).map((request) => new URL(request.url));
  const callback = chain.find((url) => url.pathname === '/oauth/notion/callback');
  check(callback, 'the browser came back from Notion to the callback');
  check(callback.searchParams.get('code'), 'with a code');
  check((callback.searchParams.get('state') ?? '').length >= 22, 'the state has at least 128 bits (22 base64url characters)');
});

Then('どの通信のRefererにも戻りのURLはなく、どのURLにもセッションIDは含まれていない', async function (this: MeetUpWorld) {
  const session = tenant(this).session!;
  for (const request of await this.env.recorded()) {
    if (new URL(request.url).pathname !== '/oauth/notion/callback') check(!String(request.referer).includes('code='), `no request carries the callback URL as its referrer: ${request.url}`);
    check(!request.url.includes(session.value), `no URL carries the session id: ${new URL(request.url).pathname}`);
  }
});

Then('利用者Aは自分のアカウントに、無料プランのオーナーとしてサインインしていて、Notionの接続がある', async function (this: MeetUpWorld) {
  const state = tenant(this);
  state.me = await api(pageOf(this, 'A'), 'GET', '/api/me');
  const me = state.me;
  equal([me.status, me.body.user.id, me.body.account.role, me.body.account.plan, me.body.notion], [200, state.users.A, 'owner', 'free', { connected: true }], 'A is signed in to an account of their own, with their Notion connection');
});

Then('アカウントの情報にセッションIDは含まれていない', function (this: MeetUpWorld) {
  const state = tenant(this);
  check(!JSON.stringify(state.me!.body).includes(state.session!.value), 'what the account says of itself holds no session id');
});

/* ---------- a page nobody registered ---------- */

When('利用者Aのワークスペースのページ{text}で会議ノートの文字起こしが始まる', async function (this: MeetUpWorld, title: string) {
  const state = tenant(this);
  state.note = await dev('/dev/meetings', { workspace: state.workspace, title }) as { pageId: string; blockId: string };
});

Then('Notionの通知はそのワークスペースの名前つきで受け付けられ、登録されていないページのものとして無視される', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal(await notify(state.workspace, state.note!.pageId), 'ignore', 'an event about a page that nobody registered is ignored');
});

Then('登録されていないページにはボードが作られない', async function (this: MeetUpWorld) {
  equal(await linksIn(tenant(this).workspace), [], 'no board for a page that nobody registered');
});

/* ---------- registering ---------- */

Then('画面から送る印のヘッダーがない登録の要求は断られる', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'A'), 'POST', '/api/watched-pages', { page: tenant(this).note!.pageId }, false)).status, 403, 'a request without the header a page of the site sends is refused');
});

Then('利用者Aの接続では読めないページは登録されない', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'A'), 'POST', '/api/watched-pages', { page: randomUUID() })).status, 404, "a page A's connection cannot read is not registered");
});

When('利用者AがNotionのページのURLでそのページを登録する', async function (this: MeetUpWorld) {
  const { pageId } = tenant(this).note!;
  this.remember('registered', await api(pageOf(this, 'A'), 'POST', '/api/watched-pages', { page: `https://www.notion.so/Weekly-${pageId.replaceAll('-', '')}` }));
});

Then('利用者Aが登録したページとして、そのページの一覧に載る', function (this: MeetUpWorld) {
  const state = tenant(this);
  const registered = this.recall<{ status: number; body: any }>('registered'); // eslint-disable-line @typescript-eslint/no-explicit-any
  equal([registered.status, registered.body.pages.map((page: { pageId: string; registeredBy: string }) => [page.pageId, page.registeredBy])], [200, [[state.note!.pageId, state.users.A]]], 'A registered the page, by its URL');
});

/* ---------- the board of a registered page ---------- */

When('Notionがそのページの更新を、ワークスペースの名前つきで知らせる', async function (this: MeetUpWorld) {
  const state = tenant(this);
  this.remember('result', await notify(state.workspace, state.note!.pageId));
});

Then('登録したページの通知は処理され、ページに利用者Aのボードのリンクが1件貼られる', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal(this.recall('result'), 'page_changed', 'the event about the registered page is acted on');
  const [linkA] = await eventually("the board link in A's page", () => linksIn(state.workspace), (links) => links.length === 1);
  equal([linkA?.pageId, linkA?.blockId], [state.note!.pageId, state.note!.blockId], 'the link is on the page of the meeting');
  state.linkA = linkA as BoardLink;
  state.meetingA = parseBoardUrl((linkA as BoardLink).url);
});

Then('運営のNotionワークスペースには何も書き込まれていない', async function (this: MeetUpWorld) {
  equal(await sim.boardLinks(tenant(this).note!.pageId), [], "nothing was written to the deployment's own Notion workspace");
});

Then('利用者Aのボードは進行中である', async function (this: MeetUpWorld) {
  equal((await snapshot(tenant(this).meetingA!)).meeting.status, 'live', "A's board is live");
});

Then('利用者Aは自分の会議の一覧にその会議を見つけられる', async function (this: MeetUpWorld) {
  const state = tenant(this);
  const mine = await api(pageOf(this, 'A'), 'GET', '/api/my/meetings');
  this.remember('myMeetings', mine);
  equal(mine.body.meetings.map((meeting: Record<string, string>) => [meeting.id, meeting.title, meeting.state, meeting.pageId]), [[state.meetingA!.meetingId, '顧客 A の定例', 'live', state.note!.pageId]], 'A finds the meeting among their own');
});

Then('会議の一覧にボードの鍵は含まれていない', function (this: MeetUpWorld) {
  const mine = this.recall<{ body: unknown }>('myMeetings');
  check(!JSON.stringify(mine.body).includes(tenant(this).meetingA!.key), 'the list of meetings holds no key of a board: the link in the Notion page is the way in');
});

When('参加者の{person}が、ページに貼られたリンクからアウトライン表示でボードを開く', async function (this: MeetUpWorld, name: string) {
  this.pages.set(name, await this.env.open(tenant(this).linkA!.url, { name, view: 'outline' }));
});

When('利用者Aのページで、デモ会議の{int}行目から{int}行目が話される', async function (this: MeetUpWorld, from: number, to: number) {
  const state = tenant(this);
  for (const line of lines(from, to) as Line[]) await dev('/dev/transcript', { workspace: state.workspace, blockId: state.note!.blockId, ...line });
});

Then('利用者Aのボードで、{int}行目のカードまでAIの整理が終わる', async function (this: MeetUpWorld, shown: number) {
  await boardWhere(tenant(this).meetingA!, "the lines said in A's page digested", cardOf(shown));
});

/* ---------- a forged callback ---------- */

When('同意がよそで与えられた偽の戻りのリンクを、サインインを始めていないブラウザで開く', async function (this: MeetUpWorld) {
  const state = tenant(this);
  const started = await fetch(`${BASE}/oauth/notion/start`, { redirect: 'manual' });
  const consent = await fetch(`${started.headers.get('location')}&workspace=${state.workspace}&user=${state.users.B}`, { redirect: 'manual' });
  const forged = consent.headers.get('location') as string;
  state.forgedCodeIssued = Boolean(new URL(forged).searchParams.get('code'));
  state.forgedVictim = await this.env.open(forged, { board: false });
});

Then('その偽の戻りにNotionは利用者Bのコードを発行していた', function (this: MeetUpWorld) {
  check(tenant(this).forgedCodeIssued, 'the simulated Notion issued a code for B');
});

Then('ブラウザは「接続できませんでした」のページで終わる', async function (this: MeetUpWorld) {
  const victim = tenant(this).forgedVictim!;
  equal(victim.url(), `${BASE}/connect-failed.html`, 'a callback without the state cookie of this browser ends on the page that says it did not work');
  await visible(victim.getByRole('heading', { level: 1 }), 'the "not connected" page');
});

Then('そのブラウザで、サインインしている人はいない', async function (this: MeetUpWorld) {
  equal((await api(tenant(this).forgedVictim!, 'GET', '/api/me')).status, 401, 'and nobody is signed in in that browser');
});

/* ---------- the second account ---------- */

Then('利用者Bもサインインできている', function (this: MeetUpWorld) {
  equal(pageOf(this, 'B').url(), `${BASE}/connected.html`, 'B is signed in');
});

Then('利用者Bは利用者Aとは別のアカウントを持っている', async function (this: MeetUpWorld) {
  const meB = await api(pageOf(this, 'B'), 'GET', '/api/me');
  check(meB.body.account.id !== tenant(this).me!.body.account.id, 'B has an account of their own');
});

Then('利用者Bには、利用者Aのページも会議も見えない', async function (this: MeetUpWorld) {
  const page = pageOf(this, 'B');
  equal([(await api(page, 'GET', '/api/watched-pages')).body, (await api(page, 'GET', '/api/my/meetings')).body], [{ pages: [] }, { meetings: [] }], "B sees nothing of A's pages and meetings");
});

When('利用者Bが利用者Aの登録したページを登録しようとする', async function (this: MeetUpWorld) {
  const state = tenant(this);
  this.remember('before', await snapshot(state.meetingA!));
  this.remember('refused', await api(pageOf(this, 'B'), 'POST', '/api/watched-pages', { page: state.note!.pageId }));
});

Then('登録は断られ、誰が見ているページなのかは何も明かされない', function (this: MeetUpWorld) {
  const refused = this.recall<{ status: number; body: unknown }>('refused');
  equal([refused.status, refused.body], [409, { error: 'conflict', message: 'this page cannot be registered' }], 'the second account cannot register the page, and learns nothing of who watches it');
});

Then('利用者Bは利用者Aの登録を外すこともできない', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'B'), 'DELETE', `/api/watched-pages/${tenant(this).note!.pageId}`)).status, 404, "nor remove it from A's account");
});

Then('利用者Aは今もそのページを登録している', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'A'), 'GET', '/api/watched-pages')).body.pages.length, 1, 'A still watches the page');
});

Then('そのページの通知は今も利用者Aのものとして処理される', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal(await notify(state.workspace, state.note!.pageId), 'page_changed', "an event about the page is still A's");
});

Then('ページのボードのリンクは増えず、利用者Aのボードは元のままである', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal(await linksIn(state.workspace), [state.linkA], 'and made no second board');
  equal((await snapshot(state.meetingA!)).meeting.revision, this.recall<{ meeting: { revision: number } }>('before').meeting.revision, "A's board is as it was");
});

When('利用者Bが自分のワークスペースのページ{text}を登録し、その通知が届く', async function (this: MeetUpWorld, title: string) {
  const state = tenant(this);
  const other = (await dev('/dev/meetings', { workspace: state.workspace, title })) as { pageId: string; blockId: string };
  state.noteB = other;
  equal((await api(pageOf(this, 'B'), 'POST', '/api/watched-pages', { page: other.pageId })).status, 200, 'B registered another page');
  equal(await notify(state.workspace, other.pageId), 'page_changed', "the event about B's page is acted on");
});

Then('ページに2つ目のボードのリンクが貼られ、そのボードは利用者Bの会議である', async function (this: MeetUpWorld) {
  const state = tenant(this);
  const links = await eventually('the second board link', () => linksIn(state.workspace), (found) => found.length === 2);
  const linkB = links.find((link) => link.pageId === state.noteB!.pageId) as BoardLink;
  state.meetingB = parseBoardUrl(linkB.url);
  equal((await snapshot(state.meetingB)).meeting.title, '顧客 B の定例', "B's board is of B's meeting");
});

Then('利用者Aの鍵では、利用者Bの会議は何も開けない', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal((await http('GET', `${BASE}/api/meetings/${state.meetingB!.meetingId}`, undefined, { authorization: `Bearer ${state.meetingA!.key}` })).status, 404, "A's key opens nothing of B");
});

Then('利用者Aの会議の一覧には利用者Aの会議だけがある', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'A'), 'GET', '/api/my/meetings')).body.meetings.length, 1, "A's list holds A's meeting only");
});

Then('利用者Bの会議の一覧には利用者Bの会議だけがある', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'B'), 'GET', '/api/my/meetings')).body.meetings.map((meeting: { id: string }) => meeting.id), [tenant(this).meetingB!.meetingId], "B's list holds B's meeting only");
});

/* ---------- recordings end, signing out ---------- */

When('利用者Aの会議ノートの録音が止まる', async function (this: MeetUpWorld) {
  const state = tenant(this);
  await dev('/dev/end', { workspace: state.workspace, blockId: state.note!.blockId });
});

When('利用者Bの会議ノートの録音が止まる', async function (this: MeetUpWorld) {
  const state = tenant(this);
  await dev('/dev/end', { workspace: state.workspace, blockId: state.noteB!.blockId });
});

Then('利用者Aの会議は終了済みになる', async function (this: MeetUpWorld) {
  await boardWhere(tenant(this).meetingA!, "A's meeting ended", (found) => found.meeting.status === 'ended');
});

Then('利用者Bの会議はまだ進行中である', async function (this: MeetUpWorld) {
  equal((await snapshot(tenant(this).meetingB!)).meeting.status, 'live', "B's meeting is still live");
});

Then('利用者Bの会議は終了済みになる', async function (this: MeetUpWorld) {
  await boardWhere(tenant(this).meetingB!, "B's meeting ended", (found) => found.meeting.status === 'ended');
});

When('利用者Aがサインアウトする', async function (this: MeetUpWorld) {
  this.remember('signedOut', await api(pageOf(this, 'A'), 'POST', '/api/session/sign-out'));
});

Then('サインアウトが受け付けられ、セッションのクッキーは消えている', async function (this: MeetUpWorld) {
  equal(this.recall<{ status: number }>('signedOut').status, 204, 'A signed out');
  check(!(await cookiesOf(this, 'A')).some((cookie) => cookie.name === SESSION), 'the session cookie is gone');
});

Then('利用者Aはもうサインインしていない', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'A'), 'GET', '/api/me')).status, 401, 'A is signed out');
});

Then('古いセッションIDは、誰が送っても何の役にも立たない', async function (this: MeetUpWorld) {
  equal((await http('GET', `${BASE}/api/me`, undefined, { cookie: `${SESSION}=${tenant(this).session!.value}` })).status, 401, 'the old session id is worth nothing any more, whoever sends it');
});

Then('利用者Bはまだサインインしている', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'B'), 'GET', '/api/me')).status, 200, 'B is still signed in');
});
