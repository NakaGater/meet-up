/**
 * Steps about what a participant sees and does on the board's cards, topics and issues: showing, editing,
 * deleting and restoring a card, confirming a decision. Cards are named by kind and text.
 */
import { Then, When } from '@cucumber/cucumber';
import { absent, equal, eventually, visible } from '../../e2e/harness.js';
import { boardWhere, byText, card, issueBlock, snapshot, topicBlock } from '../../e2e/world.js';
import type { BoardItem } from '../../src/core/types.js';
import { KIND_LABEL } from '../../web/src/labels.js';
import type { MeetUpWorld } from '../support/world.js';

/** The words of an issue's state on the page and in the stored board. */
export const STATUS: Record<string, BoardItem['status']> = { 収束中: 'converging', 仮決定: 'tentative', 決定済み: 'decided', 持ち越し: 'deferred', 不採用: 'rejected' };

/* ---------- what is shown ---------- */

Then('{person}の画面に{kind}カード{text}が表示される', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await visible(card(this.page(name), kind, text), `the ${kind} card ${text}`);
});

Then('{person}の画面から{kind}カード{text}が消える', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await absent(card(this.page(name), kind, text), `the ${kind} card ${text}`);
});

Then('{person}の画面に{kind}カード{text}はない', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  equal(await card(this.page(name), kind, text).count(), 0, `no ${kind} card ${text}`);
});

Then('{person}の画面に議題{text}が表示される', async function (this: MeetUpWorld, name: string, title: string) {
  await visible(topicBlock(this.page(name), title), `the topic ${title}`);
});

Then('{person}の画面に論点{text}が表示される', async function (this: MeetUpWorld, name: string, question: string) {
  await visible(issueBlock(this.page(name), question), `the issue ${question}`);
});

Then('{person}の画面の{kind}カード{text}に{text}と表示される', async function (this: MeetUpWorld, name: string, kind: string, text: string, shown: string) {
  await visible(card(this.page(name), kind, text).getByText(shown), `${shown} on the card`);
});

Then('{person}の画面の論点{text}に{text}と表示される', async function (this: MeetUpWorld, name: string, question: string, shown: string) {
  await visible(issueBlock(this.page(name), question).getByText(shown), `${shown} on the issue`);
});

Then('{person}の画面の論点{text}に{text}の表示がある', async function (this: MeetUpWorld, name: string, question: string, shown: string) {
  await visible(issueBlock(this.page(name), question).getByText(shown, { exact: true }), `exactly ${shown} on the issue`);
});

Then('{person}の画面の議題{text}に{text}と表示される', async function (this: MeetUpWorld, name: string, title: string, shown: string) {
  await visible(topicBlock(this.page(name), title).getByText(shown), `${shown} on the topic`);
});

Then('{person}の画面の論点{text}に決定の確認の問いが表示される', async function (this: MeetUpWorld, name: string, question: string) {
  await visible(issueBlock(this.page(name), question).getByRole('group', { name: '決定の確認' }), 'the confirm question of the decision');
});

Then('{person}の画面の論点{text}に決定の確認の問いは出ていない', async function (this: MeetUpWorld, name: string, question: string) {
  equal(await issueBlock(this.page(name), question).getByRole('group', { name: '決定の確認' }).count(), 0, 'no decision question appears');
});

Then('{person}の画面の論点{text}から決定の確認の問いが消える', async function (this: MeetUpWorld, name: string, question: string) {
  await absent(issueBlock(this.page(name), question).getByRole('group', { name: '決定の確認' }), 'the confirm question');
});

Then('{person}の画面の論点{text}に{text}ボタンはない', async function (this: MeetUpWorld, name: string, question: string, button: string) {
  await absent(issueBlock(this.page(name), question).getByRole('button', { name: button }), `the ${button} button`);
});

/* ---------- decisions ---------- */

When('{person}が論点{text}の決定の確認で{text}を押す', async function (this: MeetUpWorld, name: string, question: string, button: string) {
  await issueBlock(this.page(name), question).getByRole('group', { name: '決定の確認' }).getByRole('button', { name: button }).click();
});

When('{person}が論点{text}の{text}ボタンを押す', async function (this: MeetUpWorld, name: string, question: string, button: string) {
  await issueBlock(this.page(name), question).getByRole('button', { name: button }).click();
});

Then('論点{text}は{text}で、{person}が確定した{int}つの案が選ばれている', async function (this: MeetUpWorld, question: string, status: string, who: string, chosen: number) {
  const issue = byText(await snapshot(this.current), question);
  equal([issue.status, issue.confirmedBy, issue.chosen.length], [STATUS[status], who, chosen], 'the issue is decided, with the chosen option');
  this.remember(`decided:${question}`, issue.chosen);
  this.remember(`confirmedBy:${question}`, issue.confirmedBy);
});

Then('論点{text}の状態は保存されたボードでも{text}である', async function (this: MeetUpWorld, question: string, status: string) {
  equal(byText(await snapshot(this.current), question).status, STATUS[status], `the stored status of the issue is ${status}`);
});

Then('論点{text}が{text}になるまでボードの保存を待つ', async function (this: MeetUpWorld, question: string, status: string) {
  await boardWhere(this.current, `the issue is ${status}`, (board) => byText(board, question).status === STATUS[status]);
});

/* ---------- editing a card ---------- */

/** Opens the editor of a card (a click selects it; its 編集 button opens the form). */
When('{person}が{kind}カード{text}の編集欄を開く', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  const target = card(this.page(name), kind, text);
  await target.click();
  await target.getByRole('button', { name: '編集', exact: true }).click();
  this.remember(`editor:${name}`, `${kind}を編集`);
});

When('{person}が論点{text}の編集欄を開く', async function (this: MeetUpWorld, name: string, question: string) {
  const block = issueBlock(this.page(name), question);
  await block.getByRole('heading', { name: question }).click();
  await block.getByRole('button', { name: '編集', exact: true }).click();
  this.remember(`editor:${name}`, '論点を編集');
});

const editor = (world: MeetUpWorld, name: string) => world.page(name).getByRole('form', { name: world.recall<string>(`editor:${name}`) });

When('{person}が編集欄の{text}に{text}と入力する', async function (this: MeetUpWorld, name: string, field: string, value: string) {
  await editor(this, name).getByRole('textbox', { name: field }).fill(value);
});

When('{person}が編集欄の状態を{text}にする', async function (this: MeetUpWorld, name: string, status: string) {
  await editor(this, name).getByRole('combobox', { name: '状態' }).selectOption({ label: status });
});

When('{person}が編集欄で{text}を押す', async function (this: MeetUpWorld, name: string, button: string) {
  await editor(this, name).getByRole('button', { name: button }).click();
});

Then('{person}の編集欄は開いたままである', async function (this: MeetUpWorld, name: string) {
  await visible(editor(this, name), "the editor stays open");
});

Then('{person}の編集欄の{text}は{text}である', async function (this: MeetUpWorld, name: string, field: string, value: string) {
  equal(await editor(this, name).getByRole('textbox', { name: field }).inputValue(), value, `the ${field} keeps ${value}`);
});

/* ---------- deleting and restoring ---------- */

When('{person}が{kind}カード{text}を削除する', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  const target = card(this.page(name), kind, text);
  await target.click();
  await target.getByRole('button', { name: '削除' }).click();
});

When('{person}が削除済みの一覧から{text}を復元する', async function (this: MeetUpWorld, name: string, text: string) {
  const page = this.page(name);
  await page.getByText(/^削除済み（\d+）$/).click();
  await page.getByRole('listitem').filter({ hasText: text }).getByRole('button', { name: '復元' }).click();
});

/* ---------- stored board ---------- */

Then('保存されたボードの{kind}カード{text}は{text}と結びついている', async function (this: MeetUpWorld, kind: string, text: string, parent: string) {
  const board = await snapshot(this.current);
  equal(byText(board, text).parentId, byText(board, parent).id, `the ${kind} card is stored under ${parent}`);
});

Then('保存されたボードに{text}のカードがあり、種類は{kind}である', async function (this: MeetUpWorld, text: string, kind: string) {
  equal(KIND_LABEL[byText(await snapshot(this.current), text).kind], kind, `the stored card ${text} is a ${kind}`);
});

Then('保存されたボードに{text}のカードはない', async function (this: MeetUpWorld, text: string) {
  equal((await snapshot(this.current)).items.some((item) => item.text === text), false, `${text} is not stored`);
});

Then('{person}の画面に新しいカードが選択された状態で{kind}カード{text}が表示される', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await eventually('the new card is selected', async () => card(this.page(name), kind, text).getAttribute('data-selected'), (selected) => selected === 'true');
});
