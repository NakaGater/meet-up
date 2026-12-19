/** Steps about Slack huddles as a meeting source (played by the Slack simulator of the local server). */
import { Given, Then, When } from '@cucumber/cucumber';
import { absent, check, equal, http } from '../../e2e/harness.js';
import { BASE, boardWhere, cardOf, endHuddle, huddleSay, lines, live, slackLinks, snapshot, startHuddle } from '../../e2e/world.js';
import type { Huddle } from '../../e2e/world.js';
import type { MeetUpWorld } from '../support/world.js';

const huddleOf = (world: MeetUpWorld): Huddle => {
  check(world.huddle, 'a Slack huddle has been started in this scenario');
  return world.huddle;
};

Given('Slackのハドル{text}が始まり、ボードのリンクがスレッドに返信されている', async function (this: MeetUpWorld, name: string) {
  this.huddle = await startHuddle({ name });
});

When('Slackのハドル{text}が始まり、ボードのリンクがスレッドに返信される', async function (this: MeetUpWorld, name: string) {
  this.huddle = await startHuddle({ name });
});

Given('文字起こしがハドルのあとで届くSlackのハドル{text}が始まり、ボードのリンクがスレッドに返信されている', async function (this: MeetUpWorld, name: string) {
  this.huddle = await startHuddle({ name, late: true });
});

When('AIノートのないSlackのハドル{text}が始まり、ボードのリンクがスレッドに返信される', async function (this: MeetUpWorld, name: string) {
  this.huddle = await startHuddle({ name, notes: 'off' });
});

When('ハドルでデモ会議の{int}行目から{int}行目が話される', async function (this: MeetUpWorld, from: number, to: number) {
  await huddleSay(huddleOf(this), ...lines(from, to));
});

When('ハドルでデモ会議の{int}行目から{int}行目が話され、AIが整理していずれかの論点が仮決定になる', async function (this: MeetUpWorld, from: number, to: number) {
  await huddleSay(huddleOf(this), ...lines(from, to));
  await boardWhere(huddleOf(this), 'the huddle lines digested', (board) => board.items.some((item) => item.kind === 'issue' && item.status === 'tentative'));
});

Given('ハドルでデモ会議の{int}行目から{int}行目が話され、AIが整理して{int}行目のカードがボードに出ている', async function (this: MeetUpWorld, from: number, to: number, shown: number) {
  await huddleSay(huddleOf(this), ...lines(from, to));
  await boardWhere(huddleOf(this), 'the huddle lines digested', cardOf(shown));
});

When('ハドルが終わる', async function (this: MeetUpWorld) {
  await endHuddle(huddleOf(this));
});

When('ハドルが終わり、Slackが同じハドルの通知をもう一度届ける', async function (this: MeetUpWorld) {
  // Slack delivers every later change of the huddle message as one more event of the same huddle.
  await endHuddle(huddleOf(this));
  await endHuddle(huddleOf(this));
});

When('{person}がハドルのボードを{view}表示で開く', async function (this: MeetUpWorld, name: string, view: 'map' | 'focus' | 'outline') {
  this.pages.set(name, await this.env.open(huddleOf(this), { name, view }));
});

Then('ハドルのボードのタイトルは{text}で、会議は進行中である', async function (this: MeetUpWorld, title: string) {
  const board = await snapshot(huddleOf(this));
  equal([board.meeting.title, board.meeting.status], [title, 'live'], 'the board carries the huddle name and is live');
});

Then('ハドルの会議が終了済みになるまでボードの保存を待つ', async function (this: MeetUpWorld) {
  await boardWhere(huddleOf(this), 'the meeting ended', (board) => board.meeting.status === 'ended');
});

Then('AIが{int}行目のカードまでハドルのボードに出し終える', async function (this: MeetUpWorld, shown: number) {
  await boardWhere(huddleOf(this), 'the late transcript filled the board', cardOf(shown));
});

Then('ハドルのボードにはまだカードが1枚もない', async function (this: MeetUpWorld) {
  equal(live(await snapshot(huddleOf(this))).length, 0, 'nothing is on the board while the notes are not there');
});

Then('ハドルのボードにはカードが1枚もない', async function (this: MeetUpWorld) {
  equal(live(await snapshot(huddleOf(this))).length, 0, 'a huddle without notes has no cards');
});

Then('{person}の画面にエラーの表示は出ない', async function (this: MeetUpWorld, name: string) {
  await absent(this.page(name).getByText(/読み込めませんでした|エラー/), 'an error message');
});

Then('ハドルのスレッドのボードのリンクは1件のままである', async function (this: MeetUpWorld) {
  equal((await slackLinks(huddleOf(this))).length, 1, 'still exactly one board link in the huddle thread');
});

Then('このハドルのボードへのリンクは、Slack全体でも1回しか返信されていない', async function (this: MeetUpWorld) {
  const state = await http('GET', `${BASE}/dev/state`);
  const mine = (state.body.slackLinks as Array<{ text: string }>).filter((reply) => reply.text.includes(`/m/${huddleOf(this).meetingId}/`));
  equal(mine.length, 1, 'the board of this huddle is linked once');
});

Then('唯一のボードはこのハドルのボードで、タイトルは{text}である', async function (this: MeetUpWorld, title: string) {
  equal((await snapshot(huddleOf(this))).meeting.title, title, 'the one board is the huddle board');
});
