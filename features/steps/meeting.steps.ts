/** Steps about what is said in the meeting (the Notion meeting note's transcript) and what the AI makes of it. */
import { Given, Then, When } from '@cucumber/cucumber';
import { check, equal, visible } from '../../e2e/harness.js';
import { boardWhere, cardOf, decisionMade, lines, live, sim, snapshot, speak } from '../../e2e/world.js';
import { eventually } from '../../e2e/harness.js';
import type { MeetUpWorld } from '../support/world.js';

/* A line of the demo meeting is said; the AI picks it up with the next poll. */
When('デモ会議の{int}行目から{int}行目が話される', async function (this: MeetUpWorld, from: number, to: number) {
  await sim.say(this.current.blockId, ...lines(from, to));
});

When('デモ会議の{int}行目が話される', async function (this: MeetUpWorld, n: number) {
  await sim.say(this.current.blockId, ...lines(n));
});

When('{person}が会議で{text}と発言する', async function (this: MeetUpWorld, speaker: string, text: string) {
  const [sourceId] = await sim.say(this.current.blockId, { speaker, text });
  this.remember('lastSourceId', sourceId);
});

When('Notionが直前の発言を{text}に直す', async function (this: MeetUpWorld, text: string) {
  await sim.edit(this.current.blockId, this.recall<string>('lastSourceId'), text);
});

/* ... and the same, waiting until the AI has put it on the board. */
Given('デモ会議の{int}行目から{int}行目が話され、AIが整理して{int}行目のカードがボードに出ている', async function (this: MeetUpWorld, from: number, to: number, shown: number) {
  await speak(this.current, lines(from, to), cardOf(shown));
});

Given('デモ会議の{int}行目が話され、AIが整理して{int}行目のカードがボードに出ている', async function (this: MeetUpWorld, line: number, shown: number) {
  await speak(this.current, lines(line), cardOf(shown));
});

Given('デモ会議の{int}行目から{int}行目が話され、AIが整理していずれかの論点が仮決定になっている', async function (this: MeetUpWorld, from: number, to: number) {
  await speak(this.current, lines(from, to), decisionMade);
});

Given('デモ会議の{int}行目から{int}行目が話され、AIが整理して二つの論点が仮決定になっている', async function (this: MeetUpWorld, from: number, to: number) {
  await speak(this.current, lines(from, to), (board) => live(board, 'issue').filter((issue) => issue.status === 'tentative').length === 2);
});

When('デモ会議の{int}行目から{int}行目が話され、AIが整理して{int}行目のカードがボードに出る', async function (this: MeetUpWorld, from: number, to: number, shown: number) {
  await speak(this.current, lines(from, to), cardOf(shown));
});

Then('AIが{int}行目のカードまでボードに出し終える', async function (this: MeetUpWorld, shown: number) {
  await boardWhere(this.current, `the AI digested line ${shown}`, cardOf(shown));
});

/* The transcript panel. */
const transcript = (world: MeetUpWorld, name: string) => world.page(name).getByRole('tabpanel', { name: '文字起こし' });

When('{person}が文字起こしを開く', async function (this: MeetUpWorld, name: string) {
  await this.page(name).getByRole('button', { name: '文字起こし' }).click();
});

Then('{person}の文字起こしに{text}と表示される', async function (this: MeetUpWorld, name: string, text: string) {
  await visible(transcript(this, name).getByText(text), `the transcript shows ${text}`);
});

Then('{person}の文字起こしに{text}はない', async function (this: MeetUpWorld, name: string, text: string) {
  equal(await transcript(this, name).getByText(text).count(), 0, `the transcript no longer holds ${text}`);
});

Then('{person}の文字起こしにデモ会議の{int}行目の発言が表示される', async function (this: MeetUpWorld, name: string, n: number) {
  await visible(transcript(this, name).getByText(lines(n)[0]!.text), `the transcript shows line ${n}`);
});

Then('更新を押さなくても、{person}の文字起こしにデモ会議の{int}行目の発言が{int}秒以内に表示される', async function (this: MeetUpWorld, name: string, n: number, seconds: number) {
  // The client fetches when the board revision moves (at least 10 s after its last request): no 更新, no reload.
  const panel = transcript(this, name);
  const text = lines(n)[0]!.text;
  await eventually('the new line in the open transcript', () => panel.getByText(text).count() as Promise<number>, (count) => count > 0, seconds * 1000);
});

/* The page that stays put. */
Given('{person}の画面には、再読み込みされるとわかる目印が付いている', async function (this: MeetUpWorld, name: string) {
  await this.page(name).evaluate(() => ((window as unknown as { __stillHere: boolean }).__stillHere = true));
});

Then('{person}の画面は一度も再読み込みされていない', async function (this: MeetUpWorld, name: string) {
  equal(await this.page(name).evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere), true, 'the page was never reloaded');
});

Then('保存されたボードにカードは1枚もない', async function (this: MeetUpWorld) {
  check(live(await snapshot(this.current)).length === 0, 'the board holds no cards');
});
