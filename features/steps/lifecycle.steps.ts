/** Steps about the life of a meeting: ending it, the periodic repair, dropped connections, throttled writes, the Markdown export. */
import { Then, When } from '@cucumber/cucumber';
import { readFileSync } from 'node:fs';
import { absent, check, equal, eventually, visible } from '../support/harness.js';
import { boardWhere, byText, card, cardText, clipboardText, LINE, live, op, sim, snapshot, topicBlock } from '../support/app.js';
import type { BoardSnapshot } from '../../src/core/types.js';
import { DEMO_TITLE } from '../support/parameters.js';
import { STATUS } from './board.steps.js';
import type { MeetUpWorld } from '../support/world.js';

/* ---------- ending ---------- */

When('Notionの会議ノートの録音が止まる', async function (this: MeetUpWorld) {
  await sim.stopRecording(this.current.blockId);
});

When('終了前のAIの要約を覚えておく', async function (this: MeetUpWorld) {
  this.remember('liveSummary', (await snapshot(this.current)).meeting.summary);
});

Then('最終整理が終わり会議が終了済みになるまでボードの保存を待つ', async function (this: MeetUpWorld) {
  this.remember('ended', await boardWhere(this.current, 'the final pass ran and the meeting ended', (board) => board.meeting.status === 'ended'));
});

Then('会議が終了済みになるまでボードの保存を待つ', async function (this: MeetUpWorld) {
  await boardWhere(this.current, 'the meeting ended', (board) => board.meeting.status === 'ended');
});

Then('終了時刻が記録されている', async function (this: MeetUpWorld) {
  check((await snapshot(this.current)).meeting.endedAt !== '', 'the end time is recorded');
});

Then('すべての議題が完了になっている', async function (this: MeetUpWorld) {
  check(live(await snapshot(this.current), 'topic').every((topic) => topic.status === 'done'), 'the final pass closed every topic');
});

Then('要約は最終整理で書き直されている', async function (this: MeetUpWorld) {
  check((await snapshot(this.current)).meeting.summary !== this.recall('liveSummary'), 'the final pass wrote the outcome summary');
});

Then('次に決めることは何も残っていない', async function (this: MeetUpWorld) {
  equal((await snapshot(this.current)).meeting.nextUp, '', 'nothing is left to decide next after the end');
});

Then('確定済みの論点{text}は最終整理のあとも{text}である', async function (this: MeetUpWorld, question: string, status: string) {
  equal(byText(await snapshot(this.current), question).status, STATUS[status], 'the confirmed decision survived the final pass');
});

Then('論点{text}は決定されないまま{text}になっている', async function (this: MeetUpWorld, question: string, status: string) {
  // A final board with no decision keeps the question open for the follow-up (持ち越し), not silently dropped.
  equal(byText(await snapshot(this.current), question).status, STATUS[status], 'an undecided issue is carried over');
});

Then('会議は進行中のままである', async function (this: MeetUpWorld) {
  equal((await snapshot(this.current)).meeting.status, 'live', 'the meeting is still live');
});

When('{person}が{text}メニューから{text}を選ぶ', async function (this: MeetUpWorld, name: string, menu: string, item: string) {
  await this.page(name).getByRole('button', { name: menu }).click();
  await this.page(name).getByRole('menuitem', { name: item }).click();
});

Then('{person}の画面に会議の終了の確認が表示される', async function (this: MeetUpWorld, name: string) {
  await visible(this.page(name).getByRole('menu', { name: '会議の終了の確認' }), 'the end confirmation');
});

When('{person}が会議の終了の確認で{text}を選ぶ', async function (this: MeetUpWorld, name: string, item: string) {
  await this.page(name).getByRole('menu', { name: '会議の終了の確認' }).getByRole('menuitem', { name: item }).click();
});

/* ---------- the Markdown export ---------- */

const markdownOf = (world: MeetUpWorld): string => world.recall<string>('markdown');
const sectionOf = (markdown: string, heading: string): string => (markdown.slice(markdown.indexOf(heading)).split('\n## ')[0] as string);

Then('コピーされたMarkdownは会議タイトルの見出しで始まる', async function (this: MeetUpWorld) {
  const markdown = await eventually('Markdown copied to the clipboard', () => clipboardText(this.page('佐藤')), (text) => text.includes('## 決定事項'));
  this.remember('markdown', markdown);
  check(markdown.startsWith(`# ${DEMO_TITLE}`), `the Markdown starts with the title: ${markdown.slice(0, 60)}`);
});

Then('コピーされたMarkdownでは{text}が{text}より先に並ぶ', function (this: MeetUpWorld, first: string, second: string) {
  check(markdownOf(this).indexOf(`## ${first}`) < markdownOf(this).indexOf(`## ${second}`), 'the decisions come first');
});

Then('コピーされたMarkdownの決定事項に、論点{text}が選ばれた案{text}とともに確定済みとして載っている', function (this: MeetUpWorld, question: string, option: string) {
  const decisions = sectionOf(markdownOf(this), '## 決定事項');
  check(decisions.includes(`**${question}**`), `the confirmed decision is listed: ${decisions}`);
  check(decisions.includes(`→ ${option}`), 'the decision names the chosen option');
  check(!decisions.split('\n').find((line) => line.includes(question))?.includes('仮決定'), 'a confirmed decision is not marked tentative');
});

Then('コピーされたMarkdownに{text}の節があり、{text}が載っている', function (this: MeetUpWorld, section: string, entry: string) {
  check(markdownOf(this).includes(`## ${section}`) && markdownOf(this).includes(entry), `${section} is exported too`);
});

/* ---------- repairing a dead chain ---------- */

/** Number of server log entries that report a repaired tick chain of the meeting. */
const repairs = (world: MeetUpWorld): number =>
  readFileSync(process.env.E2E_SERVER_LOG as string, 'utf8')
    .split('\n')
    .filter((line) => line.includes('tick chain silent') && line.includes(world.current.meetingId)).length;

Then('会議の更新の連鎖が直された回数は{int}回である', function (this: MeetUpWorld, count: number) {
  equal(repairs(this), count, count === 0 ? 'a sweep leaves a healthy chain alone' : 'a chain was repaired');
});

Then('会議の更新の連鎖が直された回数は{int}回のままである', function (this: MeetUpWorld, count: number) {
  equal(repairs(this), count, 'no further repair once the chain is alive');
});

When('会議の次の更新の予約が失われる', async function (this: MeetUpWorld) {
  // The queued tick is lost, as if it had died in the dead-letter queue (a tick that is running right now is retried).
  await eventually('the queued tick of the meeting is dropped', () => sim.killTickChain(this.current.meetingId), (answer) => answer.dropped === 1);
});

Then('{double}秒のあいだ、ボードの内容は少しも変わらない', async function (this: MeetUpWorld, seconds: number) {
  const until = Date.now() + seconds * 1000;
  const before = (await snapshot(this.current)).meeting.revision;
  while (Date.now() < until) {
    equal((await snapshot(this.current)).meeting.revision, before, 'the board of a meeting with a dead tick chain does not change');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

When('定期巡回が止まった連鎖を見つけて直すまで、巡回が繰り返される', async function (this: MeetUpWorld) {
  await eventually('the sweep repairs the silent chain', async () => {
    await sim.sweep();
    return repairs(this);
  }, (count) => count === 1);
});

/* ---------- dropped connections ---------- */

When('すべてのリアルタイム接続が切れる', async function (this: MeetUpWorld) {
  const dropped = await sim.dropSockets();
  check(dropped.closed >= 2, `both WebSockets were dropped (closed ${dropped.closed})`);
});

Then('{person}の画面は接続が切れたことを知らせ、その表示は消えた', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  await eventually('the client noticed the outage', () => page.evaluate(() => (window as unknown as { __sawReconnecting: boolean }).__sawReconnecting), (saw) => saw === true);
  await absent(page.getByRole('status').filter({ hasText: '再接続中' }), 'the "reconnecting" notice');
});

/* ---------- throttled writes ---------- */

When('ボードに{int}件のメモが一斉に書き込まれる', async function (this: MeetUpWorld, count: number) {
  this.remember('burst', await Promise.all(Array.from({ length: count }, (_, index) => op(this.current, { op: 'add', kind: 'note', text: `burst ${index}` }))));
});

type Answer = Awaited<ReturnType<typeof op>>;
const burstOf = (world: MeetUpWorld): Answer[] => world.recall<Answer[]>('burst');

Then('書き込みへの応答は、受け付けたか、待つよう断ったかのどちらかだけである', function (this: MeetUpWorld) {
  const statuses = burstOf(this).map((answer) => answer.status);
  check(statuses.every((status) => [200, 429, 503].includes(status)), `only 200, 429 and 503 answers (got ${[...new Set(statuses)]})`);
});

Then('一部の書き込みは断られ、一部は受け付けられた', function (this: MeetUpWorld) {
  const refused = burstOf(this).filter((answer) => answer.status !== 200);
  check(refused.length > 0, 'the burst was throttled');
  check(refused.length < burstOf(this).length, 'some writes of the burst went through');
});

Then('断られた書き込みにはどれも、1秒後にまた来るよう伝える指示と理由が付いている', function (this: MeetUpWorld) {
  for (const answer of burstOf(this).filter((found) => found.status !== 200)) {
    equal(answer.headers['retry-after'], '1', 'a throttled write says when to come back');
    check(['rate_limited', 'busy'].includes((answer.body as unknown as { error: string }).error), 'the error code names the reason');
  }
});

Then('ボードに載ったメモの数は、受け付けられた書き込みの数と同じである', async function (this: MeetUpWorld) {
  const accepted = burstOf(this).filter((answer) => answer.status === 200).length;
  equal(live(await snapshot(this.current), 'note').length, accepted, 'exactly the accepted writes are on the board');
});

const checkbox = (world: MeetUpWorld, name: string, action: string) => card(world.page(name), 'アクション', action).getByRole('checkbox', { name: '完了' });
const ROUTE = /\/api\/meetings\/[^/]+\/ops$/;
const REFUSALS: Record<string, { status: number; error: string }> = { 操作の集中: { status: 429, error: 'rate_limited' }, サーバーの混雑: { status: 503, error: 'busy' } };

Then('{person}の画面にアクションカード{text}の完了チェックが表示される', async function (this: MeetUpWorld, name: string, action: string) {
  await visible(checkbox(this, name, action), 'the action item');
});

type Route = { request(): { method(): string }; fulfill(response: object): Promise<void>; fallback(): Promise<void> };

When('サーバーが書き込みを{text}を理由に断る状態にして、{person}が{text}の完了チェックを押す', async function (this: MeetUpWorld, reason: string, name: string, action: string) {
  const { status, error } = REFUSALS[reason] ?? { status: 0, error: '' };
  check(status !== 0, `a known reason for refusing writes: ${reason}`);
  let attempts = 0;
  const handler = async (route: Route): Promise<void> => {
    if (route.request().method() !== 'POST') return route.fallback();
    attempts += 1;
    this.remember('attempts', attempts);
    return route.fulfill({ status, headers: { 'retry-after': '0', 'content-type': 'application/json' }, body: JSON.stringify({ error }) });
  };
  this.remember('attempts', 0);
  this.remember('refusalHandler', handler);
  await this.page(name).route(ROUTE, handler);
  await checkbox(this, name, action).click();
});

Then('画面は書き込みを{int}回試してから諦めた', function (this: MeetUpWorld, attempts: number) {
  equal(this.recall('attempts'), attempts, 'the client tried the write that many times before giving up');
});

When('サーバーが書き込みを断らない状態に戻し、{person}が警告を閉じる', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  await page.unroute(ROUTE, this.recall('refusalHandler'));
  await page.getByRole('alert').getByRole('button', { name: 'お知らせを閉じる' }).first().click();
});

Then('{person}の画面で{text}の完了チェックは付いていない', async function (this: MeetUpWorld, name: string, action: string) {
  equal(await checkbox(this, name, action).isChecked(), false, 'the action item is not shown as done');
});

When('{person}が{text}の完了チェックを押す', async function (this: MeetUpWorld, name: string, action: string) {
  await checkbox(this, name, action).click();
});

Then('サーバーが受け付けたあと、アクションカード{text}は完了になる', async function (this: MeetUpWorld, action: string) {
  await eventually('the action item is done once the server accepts', async () => byText(await snapshot(this.current), action).status, (status) => status === 'done');
});

Then('{person}の画面で表示の切り替え{text}はまだ使える', async function (this: MeetUpWorld, name: string, view: string) {
  // A key holder's view keeps working: reading was never throttled.
  await visible(this.page(name).getByRole('navigation', { name: '表示の切り替え' }).getByRole('button', { name: view, exact: true }), 'the board is still usable');
});
