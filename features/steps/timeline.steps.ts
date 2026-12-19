/** Steps about the timeline (replay) and the share dialog (clearing the history, re-issuing the link, deleting the meeting). */
import { Then, When } from '@cucumber/cucumber';
import { absent, check, equal, http, visible } from '../support/harness.js';
import { BASE, authHeader, live, snapshot } from '../support/app.js';
import type { Page } from '../support/harness.js';
import type { MeetUpWorld } from '../support/world.js';

const slider = (page: Page) => page.getByRole('slider', { name: /^会議の時間/ });
const shareDialog = (page: Page) => page.getByRole('dialog', { name: '共有' });
const timelineBar = (page: Page) => page.getByRole('contentinfo', { name: 'タイムライン' });

When('{person}がタイムラインを開く', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  await timelineBar(page).getByRole('button', { name: 'タイムライン', exact: true }).click();
  await visible(slider(page), 'the timeline slider');
});

Then('{person}のタイムラインには3件以上の変更があり、再生位置は最新にある', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  const last = this.remember('last', Number(await slider(page).getAttribute('aria-valuemax')));
  check(last >= 2, `the history holds several changes (${last + 1})`);
  equal(await slider(page).getAttribute('aria-valuenow'), String(last), 'the playhead is at the live end');
});

When('{person}がタイムラインのスライダーを選んで{text}キーを押す', async function (this: MeetUpWorld, name: string, key: string) {
  const page = this.page(name);
  await slider(page).focus();
  await page.keyboard.press(key);
});

When('{person}が{text}キーを押す', async function (this: MeetUpWorld, name: string, key: string) {
  await this.page(name).keyboard.press(key);
});

When('{person}が{text}キーで最新の一つ手前まで進める', async function (this: MeetUpWorld, name: string, key: string) {
  for (let step = 0; step < this.recall<number>('last') - 1; step++) await this.page(name).keyboard.press(key);
});

Then('{person}のタイムラインの再生位置は最初の変更にある', async function (this: MeetUpWorld, name: string) {
  equal(await slider(this.page(name)).getAttribute('aria-valuenow'), '0', 'the playhead is at the first change');
});

Then('{person}のタイムラインの再生位置は最新にある', async function (this: MeetUpWorld, name: string) {
  equal(await slider(this.page(name)).getAttribute('aria-valuenow'), String(this.recall<number>('last')), 'the playhead is live again');
});

Then('{person}の画面にまだ決定の確認はない', async function (this: MeetUpWorld, name: string) {
  equal(await this.page(name).getByRole('group', { name: '決定の確認' }).count(), 0, 'the early board has no decision yet');
});

Then('{person}の画面にまだ選択肢のカードはない', async function (this: MeetUpWorld, name: string) {
  equal(await this.page(name).getByRole('article', { name: /^選択肢：/ }).count(), 0, 'the early board has no options yet');
});

Then('{person}の画面に選択肢のカードが現れる', async function (this: MeetUpWorld, name: string) {
  await visible(this.page(name).getByRole('article', { name: /^選択肢：/ }).first(), 'options appear when scrubbing forward');
});

Then('{person}の画面に{text}ボタンがある', async function (this: MeetUpWorld, name: string, button: string) {
  await visible(this.page(name).getByRole('contentinfo').getByRole('button', { name: button }), `the ${button} button`);
});

When('{person}がタイムラインの{text}の印を押す', async function (this: MeetUpWorld, name: string, mark: string) {
  await this.page(name).getByRole('button', { name: new RegExp(mark) }).first().click();
});

When('{person}が{text}ボタンを押す', async function (this: MeetUpWorld, name: string, button: string) {
  const page = this.page(name);
  // 「ライブに戻る」 lives in the timeline bar; everything else is a plain button of the page.
  await (button === 'ライブに戻る' ? page.getByRole('contentinfo').getByRole('button', { name: button }) : page.getByRole('button', { name: button })).click();
});

/* ---------- the share dialog ---------- */

When('{person}が共有ダイアログの危険な操作で{text}を押す', async function (this: MeetUpWorld, name: string, button: string) {
  await shareDialog(this.page(name)).getByRole('region', { name: '危険な操作' }).getByRole('button', { name: button }).click();
});

When('{person}が共有ダイアログの{text}で{text}を押す', async function (this: MeetUpWorld, name: string, group: string, button: string) {
  await shareDialog(this.page(name)).getByRole('group', { name: group }).getByRole('button', { name: button }).click();
});

When('{person}が共有ダイアログの{text}ボタンを押す', async function (this: MeetUpWorld, name: string, button: string) {
  await shareDialog(this.page(name)).getByRole('button', { name: button }).click();
});

Then('共有ダイアログの{text}は閉じている', async function (this: MeetUpWorld, group: string) {
  equal(await this.page('佐藤').getByRole('group', { name: group }).count(), 0, 'cancelling closes the confirmation');
});

When('ボードのカードの数を覚えておく', async function (this: MeetUpWorld) {
  this.remember('cards', live(await snapshot(this.current)).length);
});

Then('ボードのカードの数は変わっていない', async function (this: MeetUpWorld) {
  equal(live(await snapshot(this.current)).length, this.recall('cards'), 'the board is untouched');
});

Then('履歴はまだ消去されていない', async function (this: MeetUpWorld) {
  equal((await snapshot(this.current)).meeting.historyClearedAt, '', 'nothing was cleared yet');
});

Then('{person}のタイムラインの{text}に履歴を消去した旨が表示される', async function (this: MeetUpWorld, name: string, list: string) {
  await visible(this.page(name).getByRole('list', { name: list }).getByText(/履歴は .* に消去されました/), 'the timeline says the history was cleared');
});

Then('履歴を消去した時刻が会議に記録されている', async function (this: MeetUpWorld) {
  check((await snapshot(this.current)).meeting.historyClearedAt !== '', 'the server records when it was cleared');
});

Then('保存された履歴は空である', async function (this: MeetUpWorld) {
  const events = await http('GET', `${BASE}/api/meetings/${this.current.meetingId}/events`, undefined, authHeader(this.current.key));
  equal(events.body.events.length, 0, 'the stored history is gone');
});
