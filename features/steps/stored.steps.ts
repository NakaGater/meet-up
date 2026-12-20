/**
 * What the server keeps, as a person would check it after the screens agree: the state of a card or an issue
 * ("サーバーに保存された状態で、論点「…」の状態は「仮決定」である") or of the meeting. Reads the board the way a client does.
 */
import { Then } from '@cucumber/cucumber';
import { check, equal, eventually } from '../support/harness.js';
import { byText, live, snapshot } from '../support/app.js';
import type { Thing } from '../support/parameters.js';
import type { Attribute } from '../support/parameters.js';
import type { BoardSnapshot } from '../../src/core/types.js';
import type { MeetUpWorld } from '../support/world.js';

type Named = Attribute & { word: string };
type MeetingNamed = { word: string; read(board: BoardSnapshot): string };

const itemOf = (thing: Thing): { kind: string; text: string } => {
  check(thing.item, 'the thing is a card, an issue or a topic of the board');
  return thing.item;
};
const expected = (attribute: Named, word: string): string => attribute.expect?.(word) ?? word;

Then('サーバーに保存された状態で、{thing}の{attribute}は{text}である', async function (this: MeetUpWorld, thing: Thing, attribute: Named, word: string) {
  const board = await snapshot(this.target);
  equal(attribute.read(board, byText(board, itemOf(thing).text)), expected(attribute, word), `the stored ${attribute.word} of ${itemOf(thing).text}`);
});

Then('サーバーに保存された状態が、{thing}の{attribute}は{text}になるまで待つ', async function (this: MeetUpWorld, thing: Thing, attribute: Named, word: string) {
  const text = itemOf(thing).text;
  await eventually(`the stored ${attribute.word} of ${text} to be ${word}`, async () => {
    const board = await snapshot(this.target);
    return board.items.some((item) => !item.deleted && item.text === text) ? attribute.read(board, byText(board, text)) : undefined;
  }, (value) => value === expected(attribute, word));
});

Then('サーバーに保存された状態に、{text}のカードはない', async function (this: MeetUpWorld, text: string) {
  equal(live(await snapshot(this.target)).some((item) => item.text === text), false, `${text} is not stored`);
});

Then('サーバーに保存された状態で、会議の{meetingAttribute}は{text}である', async function (this: MeetUpWorld, attribute: MeetingNamed, word: string) {
  equal(attribute.read(await snapshot(this.target)), word, `the stored ${attribute.word} of the meeting`);
});

Then('サーバーに保存された状態で、会議の{meetingAttribute}は空ではない', async function (this: MeetUpWorld, attribute: MeetingNamed) {
  check(attribute.read(await snapshot(this.target)) !== '', `the stored ${attribute.word} of the meeting is not empty`);
});

Then('サーバーに保存された状態が、会議の{meetingAttribute}は{text}になるまで待つ', async function (this: MeetUpWorld, attribute: MeetingNamed, word: string) {
  await eventually(`the stored ${attribute.word} of the meeting to be ${word}`, async () => attribute.read(await snapshot(this.target)), (value) => value === word);
});

Then('サーバーに保存された状態で、{text}の関係は{int}件ある', async function (this: MeetUpWorld, type: string, count: number) {
  const opposes = { 対立: 'opposes' }[type];
  equal(live(await snapshot(this.target), 'link').filter((link) => link.linkType === opposes).length, count, `the number of stored ${type} relations`);
});

Then('サーバーに保存された状態で、すべての議題が完了になっている', async function (this: MeetUpWorld) {
  check(live(await snapshot(this.target), 'topic').every((topic) => topic.status === 'done'), 'the final pass closed every topic');
});

Then('サーバーに保存された状態が、会議の{meetingAttribute}は{text}でなくなるまで待つ', async function (this: MeetUpWorld, attribute: MeetingNamed, word: string) {
  await eventually(`the stored ${attribute.word} of the meeting to change from ${word}`, async () => attribute.read(await snapshot(this.target)), (value) => value !== word);
});

Then('サーバーに保存された状態に、カードは1枚もない', async function (this: MeetUpWorld) {
  equal(live(await snapshot(this.target)).length, 0, 'nothing is stored on the board');
});
