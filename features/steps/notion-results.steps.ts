/** Steps about the results section that the app writes into the Notion page of a meeting. */
import { Then, When } from '@cucumber/cucumber';
import { RESULTS_HEADING, type NoteBlock } from '../../src/core/results.js';
import { BASE, byText, op, sim, snapshot } from '../support/app.js';
import { check, equal, eventually, http } from '../support/harness.js';
import type { BoardSnapshot } from '../../src/core/types.js';
import type { MeetUpWorld } from '../support/world.js';

/* ---------- the blocks at the end of the Notion page ---------- */

export interface PageBlock {
  id: string;
  block: NoteBlock;
  ours: boolean;
}

/** The blocks at the end of a simulated Notion page (what the app wrote there, and what others did). */
export async function pageBlocks(baseUrl: string, pageId: string): Promise<PageBlock[]> {
  const { body } = await http('GET', `${baseUrl}/dev/state`);
  return ((body.pages as Record<string, PageBlock[]>)[pageId] ?? []) as PageBlock[];
}

export const textsOf = (blocks: PageBlock[]): string[] => blocks.map((entry) => entry.block.text);
export const sections = (blocks: PageBlock[]): number => blocks.filter((entry) => entry.block.type === 'heading' && entry.block.text === RESULTS_HEADING).length;

const written = (world: MeetUpWorld): PageBlock[] => world.recall<PageBlock[]>('written');
const latest = (world: MeetUpWorld): PageBlock[] => world.recall<PageBlock[]>('rewritten');

Then('会議が進行中のあいだ、Notionのページには何も書かれていない', async function (this: MeetUpWorld) {
  equal(await pageBlocks(BASE, this.current.pageId), [], 'nothing is written to the page while the meeting is live');
});

Then('Notionのページに結果の欄が1つだけ書かれる', async function (this: MeetUpWorld) {
  this.remember('written', await eventually('the results section in the Notion page', () => pageBlocks(BASE, this.current.pageId), (blocks) => sections(blocks) === 1));
});

Then('結果の欄のブロックはどれもアプリが作ったものである', function (this: MeetUpWorld) {
  check(written(this).every((entry) => entry.ours), 'every block of the section is one the app created');
});

Then('結果の欄は決まった見出しで始まる', function (this: MeetUpWorld) {
  equal(textsOf(written(this))[0], RESULTS_HEADING, 'the section starts with its marker');
});

Then('結果の欄に最終の要約が載っている', function (this: MeetUpWorld) {
  const ended = this.recall<BoardSnapshot>('ended');
  check(textsOf(written(this)).includes(ended.meeting.summary.replace(/\s+/g, ' ').trim()), `the final summary is in the section: ${JSON.stringify(textsOf(written(this)))}`);
});

Then('結果の欄に{text}{text}{text}の一覧がある', function (this: MeetUpWorld, a: string, b: string, c: string) {
  for (const title of [a, b, c]) check(textsOf(written(this)).includes(title), `the section has the list ${title}`);
});

Then('結果の欄に論点{text}が選ばれた案とともに決定として載り、仮決定とは書かれていない', function (this: MeetUpWorld, question: string) {
  const decision = textsOf(written(this)).find((text) => text.startsWith(`${question} → `));
  check(decision !== undefined && !decision.includes('（仮決定）'), `the confirmed decision is listed with what was chosen: ${JSON.stringify(textsOf(written(this)))}`);
});

Then('結果の欄にアクション{text}がToDoとして載っている', function (this: MeetUpWorld, action: string) {
  const todos = written(this).filter((entry) => entry.block.type === 'todo');
  check(todos.some((entry) => entry.block.text.startsWith(action)), `the action is a to-do of the page: ${JSON.stringify(todos)}`);
});

Then('結果の欄にボードのリンクの鍵は繰り返されていない', function (this: MeetUpWorld) {
  check(!JSON.stringify(written(this)).includes(this.current.key), 'the section does not repeat the key of the board link');
});

Then('Notionのページにはボードのリンクが1つだけ残っている', async function (this: MeetUpWorld) {
  equal((await sim.boardLinks(this.current.pageId)).length, 1, 'the page still has its one board link');
});

/* ---------- after the meeting ---------- */

When('会議のあとで、論点{text}が収束中に戻され、アクション{text}が担当{text}、期限{text}で足される', async function (this: MeetUpWorld, question: string, action: string, owner: string, due: string) {
  const issue = byText(await snapshot(this.current), question);
  equal((await op(this.current, { op: 'update', id: issue.id, baseVersion: issue.version, fields: { status: 'converging' } })).status, 200, 'the decision is reopened after the end');
  equal((await op(this.current, { op: 'add', kind: 'action_item', text: action, owner, due })).status, 200, 'an action is added after the end');
});

Then('Notionの結果の欄が書き直され、{text}が載る', async function (this: MeetUpWorld, entry: string) {
  this.remember('rewritten', await eventually('the section rewritten for the changed board', () => pageBlocks(BASE, this.current.pageId), (blocks) => textsOf(blocks).includes(entry), 30_000));
});

Then('結果の欄は引き続き1つだけである', function (this: MeetUpWorld) {
  equal(sections(latest(this)), 1, 'still exactly one results section in the page');
});

Then('前の結果の欄のブロックはどれも残っていない', function (this: MeetUpWorld) {
  check(!latest(this).some((entry) => written(this).some((old) => old.id === entry.id)), 'the blocks of the earlier section are gone');
});

Then('結果の欄に論点{text}が収束中として載り、決定としては載っていない', function (this: MeetUpWorld, question: string) {
  check(textsOf(latest(this)).some((text) => text.startsWith(`${question}（収束中）`)), `the reopened decision is listed as open again: ${JSON.stringify(textsOf(latest(this)))}`);
  check(!textsOf(latest(this)).some((text) => text.startsWith(`${question} → `)), 'and no longer as a decision');
});
