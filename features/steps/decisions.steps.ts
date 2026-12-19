/** Steps about decisions, locks, suggestions and conflicts: what the AI may and may not change, and what a person is told. */
import { Then, When } from '@cucumber/cucumber';
import { absent, check, equal, visible } from '../support/harness.js';
import { boardWhere, byText, card, cardOf, issueBlock, snapshot } from '../support/app.js';
import { STATUS } from './board.steps.js';
import type { MeetUpWorld } from '../support/world.js';

/* ---------- locks ---------- */

When('{person}が論点{text}を選んでから{text}ボタンを押す', async function (this: MeetUpWorld, name: string, question: string, button: string) {
  const block = issueBlock(this.page(name), question);
  await block.getByRole('heading', { name: question }).click();
  await block.getByRole('button', { name: button }).click();
});

Then('論点{text}の状態はAIに上書きされないよう固定されている', async function (this: MeetUpWorld, question: string) {
  const locked = byText(await snapshot(this.current), question);
  check(locked.lockedFields.includes('status'), `the status of the issue is locked against the AI (locked: ${locked.lockedFields})`);
});

Then('論点{text}の状態の固定が解除される', async function (this: MeetUpWorld, question: string) {
  await boardWhere(this.current, 'the status field unlocked', (board) => !byText(board, question).lockedFields.includes('status'));
});

/* ---------- the AI argues against a confirmed decision ---------- */

Then('AIが{int}行目のカードまで整理し、論点{text}に再検討の提案が書かれる', async function (this: MeetUpWorld, line: number, question: string) {
  await boardWhere(this.current, 'the AI digested the reversal lines and a later one', (board) => cardOf(line)(board) && byText(board, question).reconsider !== '');
});

Then('論点{text}は確定したときのまま、選ばれた案も確定した人も変わっていない', async function (this: MeetUpWorld, question: string) {
  const kept = byText(await snapshot(this.current), question);
  equal([kept.status, kept.chosen, kept.confirmedBy], ['decided', this.recall(`decided:${question}`), this.recall(`confirmedBy:${question}`)], 'the AI did not change the confirmed decision');
});

Then('{person}の画面の論点{text}に再検討の提案{text}が表示される', async function (this: MeetUpWorld, name: string, question: string, text: string) {
  await visible(issueBlock(this.page(name), question).getByRole('note').getByText(text), 'the reconsider suggestion is shown');
});

Then('{person}の画面の論点{text}から再検討の提案が消える', async function (this: MeetUpWorld, name: string, question: string) {
  await absent(issueBlock(this.page(name), question).getByRole('note'), 'the dismissed suggestion');
});

/* ---------- rejecting a decision, checking a card ---------- */

Then('論点{text}は収束中に戻り、選ばれた案はなく、差し戻された根拠がAIのために覚えられている', async function (this: MeetUpWorld, question: string) {
  const rejected = byText(await snapshot(this.current), question);
  equal([rejected.status, rejected.chosen], ['converging', []], 'a rejected decision goes back to converging without a chosen option');
  check(rejected.rejectedEvidence.length > 0, 'the evidence of the rejected decision is remembered for the AI');
});

When('{person}が{kind}カード{text}の内容の確認で{text}を押す', async function (this: MeetUpWorld, name: string, kind: string, text: string, button: string) {
  const target = card(this.page(name), kind, text);
  await visible(target, `the unsure ${kind} card`);
  await target.getByRole('group', { name: '内容の確認' }).getByRole('button', { name: button }).click();
});

Then('{person}の画面の{kind}カード{text}から内容の確認が消える', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await absent(card(this.page(name), kind, text).getByRole('group', { name: '内容の確認' }), 'the content check');
});

Then('保存されたボードで{text}はもう自信のないカードではない', async function (this: MeetUpWorld, text: string) {
  equal(byText(await snapshot(this.current), text).confidence, 'high', 'a confirmed card is no longer unsure');
});

Then('保存されたボードで選択肢カード{text}は{text}で、理由は{text}である', async function (this: MeetUpWorld, text: string, status: string, reason: string) {
  const option = byText(await snapshot(this.current), text);
  equal([option.status, option.rejectedReason], [STATUS[status], reason], 'status and reason are stored');
});

/* ---------- conflicts ---------- */

Then('{person}の画面に警告{text}が表示される', async function (this: MeetUpWorld, name: string, message: string) {
  await visible(this.page(name).getByRole('alert').getByText(message), `the alert ${message}`);
});

Then('{person}の画面の{text}に{text}と表示される', async function (this: MeetUpWorld, name: string, group: string, shown: string) {
  await visible(this.page(name).getByRole('group', { name: group }).getByText(new RegExp(shown.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))), `${shown} in ${group}`);
});

When('{person}が{text}から{text}を押す', async function (this: MeetUpWorld, name: string, group: string, button: string) {
  await this.page(name).getByRole('group', { name: group }).getByRole('button', { name: button }).click();
});
