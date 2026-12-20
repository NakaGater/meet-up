/**
 * Steps about what the operator and the limits of the deployment do to accounts: the brake on new accounts (a server of
 * its own, started with a low limit), the plan an operator gives an account, the force release of a page claim, and
 * the renewal of the links of all boards.
 */
import { Given, Then, When } from '@cucumber/cucumber';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMIN_KEY, BASE, authHeader, parseBoardUrl } from '../support/app.js';
import { check, equal, eventually, http } from '../support/harness.js';
import type { BoardLink } from '../support/harness.js';
import { startLocalServer } from '../../src/local/server.js';
import { api, linksIn, pageOf, tenant } from '../support/tenant.js';
import type { MeetUpWorld } from '../support/world.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The browser of the person is the one of the scenario's own sign-in: B is the second user of the workspace. */
const who = (name: string): 'A' | 'B' => (name.endsWith('B') ? 'B' : 'A');

/* ---------- the brake on new accounts ---------- */

/** The same local runtime as the suite's, with the operator's limit on accounts made per day; the scenario's sign-ins go to it. */
Given('新規登録が1日に{int}件までに絞られたサーバーが動いている', async function (this: MeetUpWorld, limit: number) {
  const server = await startLocalServer({
    webRoot: path.join(root, 'dist/web'),
    msPerSecond: 200,
    config: { maxSignupsPerDay: limit, pollIntervalSeconds: 1, summarize: { minChars: 1, maxWaitSeconds: 0 } },
  });
  this.cleanups.push(() => server.close());
  tenant(this).base = server.url;
});

Then('{person}の画面のアドレスは、新規登録の停止を知らせる「接続できませんでした」のページである', function (this: MeetUpWorld, name: string) {
  equal(this.page(name).url(), `${tenant(this).base}/connect-failed.html#signups`, 'the sign-in ended on the page that says why: sign-ups are paused');
});

/** Hidden text is in the page (a paragraph the address does not point at) but not on the screen. */
Then('{person}の画面に{text}は見えていない', async function (this: MeetUpWorld, name: string, text: string) {
  equal(await this.page(name).getByText(text).first().isVisible(), false, `${text} is not visible`);
});

/* ---------- the plan of an account ---------- */

When('運用者が{person}のアカウントを有料プラン{text}にする', async function (this: MeetUpWorld, name: string, plan: string) {
  const { body } = await api(pageOf(this, who(name)), 'GET', '/api/me');
  const answer = await http('PUT', `${BASE}/api/admin/accounts/${body.account.id}/plan`, { plan }, authHeader(ADMIN_KEY));
  equal([answer.status, (answer.body as { account: { plan: string } }).account.plan], [200, plan], `the operator put the account of ${name} on a paid plan`);
});

/* ---------- a page claim ---------- */

When('運用者が、登録されたページの専有を強制的に解除する', async function (this: MeetUpWorld) {
  equal((await http('DELETE', `${BASE}/api/admin/page-claims/${tenant(this).note!.pageId}`, undefined, authHeader(ADMIN_KEY))).status, 204, 'the operator freed the page');
});

Then('利用者Aはもうそのページを登録していない', async function (this: MeetUpWorld) {
  equal((await api(pageOf(this, 'A'), 'GET', '/api/watched-pages')).body, { pages: [] }, 'the page is off the list of A');
});

Then('利用者Bはそのページを登録でき、利用者Bの登録したページとして一覧に載る', async function (this: MeetUpWorld) {
  const state = tenant(this);
  const registered = await api(pageOf(this, 'B'), 'POST', '/api/watched-pages', { page: state.note!.pageId });
  equal([registered.status, registered.body.pages.map((page: { pageId: string; readerId: string }) => [page.pageId, page.readerId])], [200, [[state.note!.pageId, state.users.B]]], 'B registered the page');
});

/* ---------- renewing the links of all boards ---------- */

/** The page holds the link of the same meeting with a new key, the old key opens nothing and the new one opens the meeting. */
async function renewed(world: MeetUpWorld, link: BoardLink): Promise<void> {
  const state = tenant(world);
  const before = parseBoardUrl(state.linkA!.url);
  const after = parseBoardUrl(link.url);
  check(after.key !== before.key && after.meetingId === before.meetingId, 'the page holds the link of the same meeting with a new key');
  check(refused((await http('GET', `${BASE}/api/meetings/${before.meetingId}`, undefined, authHeader(before.key))).status), 'the old key opens nothing');
  equal((await http('GET', `${BASE}/api/meetings/${after.meetingId}`, undefined, authHeader(after.key))).status, 200, 'the new key opens the meeting');
  state.linkA = link;
  state.meetingA = after;
}
const refused = (status: number): boolean => [401, 403, 404].includes(status);

Then('ページのボードのリンクは新しいものに貼り替えられ、古いリンクでは会議が開かない', async function (this: MeetUpWorld) {
  const [link] = (await linksIn(tenant(this).workspace)) as BoardLink[];
  await renewed(this, link as BoardLink);
});

/** The link that was owed is written by a tick of the board, once its page has a reader. */
Then('やがてページのボードのリンクは新しいものに貼り替えられ、古いリンクでは会議が開かない', async function (this: MeetUpWorld) {
  const state = tenant(this);
  const links = await eventually('the page holds a new link', () => linksIn(state.workspace), (found) => found.length === 1 && found[0]!.url !== state.linkA!.url, 60000);
  await renewed(this, links[0] as BoardLink);
});

Then('ページのボードのリンクは元のままだが、そのリンクではもう会議が開かない', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal(await linksIn(state.workspace), [state.linkA], 'the link in the page is as it was');
  check(refused((await http('GET', `${BASE}/api/meetings/${state.meetingA!.meetingId}`, undefined, authHeader(state.meetingA!.key))).status), 'and it opens nothing any more');
});

When('利用者Aが、登録したページの読み取り担当を引き継ぐ', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal((await api(pageOf(this, 'A'), 'PUT', `/api/watched-pages/${state.note!.pageId}/reader`, { userId: state.users.A })).status, 200, 'A reads the page from now on');
});

Then('ページのボードのリンクは元のままで、そのリンクで今までどおり会議が開く', async function (this: MeetUpWorld) {
  const state = tenant(this);
  equal(await linksIn(state.workspace), [state.linkA], 'the link in the page is as it was');
  equal((await http('GET', `${BASE}/api/meetings/${state.meetingA!.meetingId}`, undefined, authHeader(state.meetingA!.key))).status, 200, 'and it still opens the meeting');
});
