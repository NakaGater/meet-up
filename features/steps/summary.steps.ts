/** Steps about the summary of the meeting and the catch-up panel. */
import { Then, When } from '@cucumber/cucumber';
import { absent, check, equal, eventually, visible } from '../support/harness.js';
import type { Locator, Page } from '../support/harness.js';
import { boardWhere, card, snapshot } from '../support/app.js';
import { activeLabel } from '../support/page-helpers.js';
import type { MeetUpWorld } from '../support/world.js';

const summaryOf = (page: Page): Locator => page.getByRole('group', { name: '全体の要約' });
const panel = (page: Page): Locator => page.getByRole('tabpanel', { name: 'ここまでの要点' });
const region = (page: Page, name: string): Locator => panel(page).getByRole('region', { name, exact: true });

Then('AIが書いた要約が{person}の画面の{text}に表示される', async function (this: MeetUpWorld, name: string, group: string) {
  const aiSummary = (await snapshot(this.current)).meeting.summary;
  check(aiSummary !== '', 'the AI wrote a summary');
  await visible(this.page(name).getByRole('group', { name: group }).getByText(aiSummary), 'the AI summary is shown');
});

When('{person}が要約を{text}に書き換えて保存する', async function (this: MeetUpWorld, name: string, summary: string) {
  const page = this.page(name);
  await summaryOf(page).getByRole('button', { name: '要約を編集' }).click();
  const form = page.getByRole('form', { name: '要約の編集' });
  await form.getByRole('textbox', { name: '要約' }).fill(summary);
  await form.getByRole('button', { name: '保存' }).click();
});

Then('{person}のキーボードフォーカスは{text}にある', async function (this: MeetUpWorld, name: string, label: string) {
  await eventually(`focus is back on ${label}`, () => activeLabel(this.page(name)), (found) => found === label);
});

Then('要約は人が書いたままで、AIに上書きされない', async function (this: MeetUpWorld) {
  const locked = (await snapshot(this.current)).meeting;
  equal([locked.summaryLocked, locked.summary], [true, 'リリースはA案で進め、告知はメールとアプリの両方で行う。'], 'the AI did not overwrite the human summary');
  this.remember('lockedSummary', locked.summary);
});

When('{person}が{text}の{text}を押す', async function (this: MeetUpWorld, name: string, group: string, button: string) {
  await this.page(name).getByRole('group', { name: group }).getByRole('button', { name: button }).click();
});

Then('{person}の画面の{text}から{text}の表示が消える', async function (this: MeetUpWorld, name: string, group: string, shown: string) {
  await absent(this.page(name).getByRole('group', { name: group }).getByText(shown), `${shown} in ${group}`);
});

Then('AIが要約を書き直し、要約はAIに任された状態になっている', async function (this: MeetUpWorld) {
  const locked = this.recall<string>('lockedSummary');
  await boardWhere(this.current, 'the AI rewrote the summary', (board) => !board.meeting.summaryLocked && board.meeting.summary !== locked);
});

Then('{person}の画面の{text}にAIが書き直した要約が表示される', async function (this: MeetUpWorld, name: string, group: string) {
  await visible(this.page(name).getByRole('group', { name: group }).getByText((await snapshot(this.current)).meeting.summary), 'the AI summary is shown again');
});

When('{person}が要約の編集を始めて{text}と入力し、キャンセルする', async function (this: MeetUpWorld, name: string, text: string) {
  const page = this.page(name);
  await summaryOf(page).getByRole('button', { name: '要約を編集' }).click();
  await page.getByRole('form', { name: '要約の編集' }).getByRole('textbox', { name: '要約' }).fill(text);
  await page.getByRole('form', { name: '要約の編集' }).getByRole('button', { name: 'キャンセル' }).click();
});

Then('要約はAIに任された状態のままである', async function (this: MeetUpWorld) {
  equal((await snapshot(this.current)).meeting.summaryLocked, false, 'cancelling does not lock the summary');
});

/* ---------- the catch-up panel ---------- */

Then('{person}の「ここまでの要点」の{text}に{text}と表示される', async function (this: MeetUpWorld, name: string, section: string, shown: string) {
  await visible(region(this.page(name), section).getByText(shown), `${shown} under ${section}`);
});

Then('{person}の「ここまでの要点」の{text}に現在の要約が表示される', async function (this: MeetUpWorld, name: string, section: string) {
  await visible(region(this.page(name), section).getByText((await snapshot(this.current)).meeting.summary), 'the summary');
});

Then('{person}の「ここまでの要点」の{text}に現在の提案が表示される', async function (this: MeetUpWorld, name: string, section: string) {
  await visible(region(this.page(name), section).getByText((await snapshot(this.current)).meeting.nextUp), 'what to decide next');
});

Then('AIが次に決めるべきことを示している', async function (this: MeetUpWorld) {
  check((await snapshot(this.current)).meeting.nextUp !== '', 'the AI suggests what to settle next');
});

Then('{person}の「ここまでの要点」の{text}に{kind}カード{text}の項目がある', async function (this: MeetUpWorld, name: string, section: string, _kind: string, text: string) {
  await visible(region(this.page(name), section).getByRole('button', { name: new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }), `${text} under ${section}`);
});

Then('{person}の「ここまでの要点」の{text}に論点{text}の項目がある', async function (this: MeetUpWorld, name: string, section: string, question: string) {
  await visible(region(this.page(name), section).getByRole('button', { name: new RegExp(question.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }), `${question} under ${section}`);
});

When('{person}が「ここまでの要点」の{text}の{kind}カード{text}の項目を押す', async function (this: MeetUpWorld, name: string, section: string, _kind: string, text: string) {
  await region(this.page(name), section).getByRole('button', { name: new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).click();
});

Then('{person}の画面で{kind}カード{text}が選ばれ、そのカードの操作が表示される', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await visible(card(this.page(name), kind, text).getByRole('toolbar', { name: 'カードの操作' }), 'the card of the entry is selected');
});

