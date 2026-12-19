/** Steps about keys and refusals: what the browsers requested, what the API answers to a wrong or missing key. */
import { Then, When } from '@cucumber/cucumber';
import { ADMIN_KEY, BASE, authHeader, snapshot } from '../../e2e/world.js';
import { check, equal, http, visible, type Json } from '../../e2e/harness.js';
import { DEMO_TITLE } from '../support/parameters.js';
import type { MeetUpWorld } from '../support/world.js';

const refusal = (status: number): boolean => [401, 403, 404].includes(status);
const topicsOf = async (world: MeetUpWorld, name: string): Promise<string[]> =>
  world.page(name).getByRole('region', { name: /^議題 \d+：/ }).evaluateAll((nodes: Element[]) => nodes.map((node) => node.getAttribute('aria-label')));

Then('{person}の画面に{person}の参加者アイコンが表示される', async function (this: MeetUpWorld, viewer: string, other: string) {
  await visible(this.page(viewer).getByTitle(other, { exact: true }), `${other} shows up in ${viewer}'s browser`);
});

Then('{person}の画面に{person}の参加者アイコンが再び表示される', async function (this: MeetUpWorld, viewer: string, other: string) {
  await visible(this.page(viewer).getByTitle(other, { exact: true }), `${other} shows up again in ${viewer}'s browser`);
});

Then('{person}の画面と{person}の画面には同じ議題が並んでいる', async function (this: MeetUpWorld, first: string, second: string) {
  equal(await topicsOf(this, second), await topicsOf(this, first), 'both browsers list the same topics');
});

Then('{person}の画面にボードのヘッダーが表示される', async function (this: MeetUpWorld, name: string) {
  await visible(this.page(name).getByRole('banner').getByRole('heading', { level: 1 }), 'the reloaded board');
});

/* ---------- what the browsers requested ---------- */

Then('ブラウザの通信のどのURLにもボードの鍵は含まれていない', async function (this: MeetUpWorld) {
  const recorded = await this.env.recorded();
  check(recorded.length > 0, 'the browsers made requests');
  for (const request of recorded) check(!request.url.includes(this.current.key), `no request URL contains the key: ${request.method} ${request.url.replace(this.current.key, '<KEY>')}`);
});

Then('ブラウザの通信のどのURLのクエリ文字列にも鍵のパラメータはない', async function (this: MeetUpWorld) {
  for (const request of await this.env.recorded()) check(!new URL(request.url.replace(/^ws/, 'http')).search.includes('key'), `no key parameter in the query string: ${request.url}`);
});

Then('ブラウザの通信のどのRefererにも鍵は含まれず、Refererはそもそも送られていない', async function (this: MeetUpWorld) {
  for (const request of await this.env.recorded()) {
    check(!(request.referer ?? '').includes(this.current.key), `no Referer contains the key (${request.method} ${request.url})`);
    check(request.referer === undefined, `no Referer is sent at all (${request.method} ${request.url}: ${request.referer})`);
  }
});

Then('ボードはリアルタイム通信と会議のAPIを使っていて、その通信も上で確認済みである', async function (this: MeetUpWorld) {
  const recorded = await this.env.recorded();
  check(recorded.some((request) => request.method === 'WS'), 'the boards use a WebSocket (and its URL was checked)');
  check(recorded.some((request) => request.url.includes(`/api/meetings/${this.current.meetingId}`)), 'the boards call the meeting API (and its URLs were checked)');
});

/* ---------- what the API answers to keys that do not belong ---------- */

const meetingUrl = (world: MeetUpWorld): string => `${BASE}/api/meetings/${world.current.meetingId}`;

When('鍵を付けずに会議のデータを要求する', async function (this: MeetUpWorld) {
  this.remember('missing', await http('GET', meetingUrl(this)));
});

When('誤った鍵で会議のデータを要求する', async function (this: MeetUpWorld) {
  this.remember('wrong', await http('GET', meetingUrl(this), undefined, authHeader('definitely-not-the-key')));
});

When('鍵をクエリ文字列に入れて会議のデータを要求する', async function (this: MeetUpWorld) {
  this.remember('inQuery', await http('GET', `${meetingUrl(this)}?key=${this.current.key}`));
});

When('存在しない会議を正しい鍵で要求する', async function (this: MeetUpWorld) {
  this.remember('unknown', await http('GET', `${BASE}/api/meetings/no-such-meeting`, undefined, authHeader(this.current.key)));
});

Then('鍵のない要求は拒否される', function (this: MeetUpWorld) {
  const { status } = this.recall<Json>('missing');
  check(refusal(status), `no key refused (got ${status})`);
});

Then('誤った鍵の要求は拒否される', function (this: MeetUpWorld) {
  const { status } = this.recall<Json>('wrong');
  check(refusal(status), `wrong key refused (got ${status})`);
});

Then('鍵なしと誤った鍵には同じ応答が返る', function (this: MeetUpWorld) {
  equal(this.recall<Json>('missing').status, this.recall<Json>('wrong').status, 'a missing key and a wrong key are answered alike');
});

Then('拒否の応答は会議について何も明かさない', function (this: MeetUpWorld) {
  check(!JSON.stringify(this.recall<Json>('wrong').body).includes(DEMO_TITLE), 'a refusal reveals nothing about the meeting');
});

Then('クエリ文字列に入れた鍵は受け付けられない', function (this: MeetUpWorld) {
  const { status } = this.recall<Json>('inQuery');
  check(refusal(status), `the key in the query string is not accepted (got ${status})`);
});

Then('存在しない会議は誤った鍵と見分けがつかない', function (this: MeetUpWorld) {
  equal(this.recall<Json>('unknown').status, this.recall<Json>('wrong').status, 'an unknown meeting is indistinguishable from a wrong key');
});

Then('会議の鍵は管理者の鍵としては使えない', async function (this: MeetUpWorld) {
  check(refusal((await http('GET', `${BASE}/api/admin/setup`, undefined, authHeader(this.current.key))).status), 'a meeting key is not an admin key');
});

Then('管理者の鍵なら管理用の操作が開く', async function () {
  equal((await http('GET', `${BASE}/api/admin/setup`, undefined, authHeader(ADMIN_KEY))).status, 200, 'the admin key opens the admin API');
});

Then('正しい鍵で読んだボードのデータに鍵は含まれていない', async function (this: MeetUpWorld) {
  await snapshot(this.current);
  const body = JSON.stringify((await http('GET', meetingUrl(this), undefined, authHeader(this.current.key))).body);
  check(!body.includes(this.current.key), 'the snapshot never contains the key');
});

/* ---------- opening links that are not right ---------- */

When('誤った鍵のリンクを{person}が開く', async function (this: MeetUpWorld, name: string) {
  this.pages.set(name, await this.env.open(`${BASE}/#/m/${this.current.meetingId}/${'x'.repeat(32)}`, { name, board: false }));
});

When('鍵のないリンクを{person}が開く', async function (this: MeetUpWorld, name: string) {
  this.pages.set(name, await this.env.open(`${BASE}/#/m/${this.current.meetingId}`, { board: false }));
});
