/** Steps about what is said in the meeting (a Notion meeting note's transcript or a Slack huddle) and what the AI makes of it. */
import { Then, When } from '@cucumber/cucumber';
import { boardWhere, lines, sim, huddleSay } from '../support/app.js';
import { eventually } from '../support/harness.js';
import type { BoardSnapshot } from '../../src/core/types.js';
import type { Thing } from '../support/parameters.js';
import type { MeetUpWorld } from '../support/world.js';
import { locate } from './ui.steps.js';

/** The lines of the demo meeting are said in the meeting under test (the huddle when the scenario is about a huddle). */
async function say(world: MeetUpWorld, [from, to]: [number, number]): Promise<void> {
  if (world.huddle) await huddleSay(world.huddle, ...lines(from, to));
  else await sim.say(world.current.blockId, ...lines(from, to));
}

When('デモ会議の{lines}が話される', async function (this: MeetUpWorld, range: [number, number]) {
  await say(this, range);
});

/** ... and the same, waiting until the AI has put it on the board. */
When('デモ会議の{lines}が話され、AIが整理して{digestion}', async function (this: MeetUpWorld, range: [number, number], digested: (board: BoardSnapshot) => boolean) {
  await say(this, range);
  await boardWhere(this.target, 'the spoken lines digested', digested);
});

Then('AIが整理して{digestion}', async function (this: MeetUpWorld, digested: (board: BoardSnapshot) => boolean) {
  await boardWhere(this.target, 'the AI digested the lines', digested);
});

When('{person}が会議で{text}と発言する', async function (this: MeetUpWorld, speaker: string, text: string) {
  const [sourceId] = await sim.say(this.current.blockId, { speaker, text });
  this.remember('lastSourceId', sourceId);
});

When('Notionが直前の発言を{text}に直す', async function (this: MeetUpWorld, text: string) {
  await sim.edit(this.current.blockId, this.recall<string>('lastSourceId'), text);
});

Then('更新を押さなくても、{person}の{screen}にデモ会議の{int}行目の発言が{int}秒以内に表示される', async function (this: MeetUpWorld, name: string, screen: Thing, n: number, seconds: number) {
  // The client fetches when the board revision moves (at least 10 s after its last request): no 更新, no reload.
  const text = lines(n)[0]!.text;
  await eventually('the new line in the open transcript', () => locate(this, name, screen).getByText(text).count() as Promise<number>, (count) => count > 0, seconds * 1000);
});

