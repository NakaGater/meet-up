/** Steps of the documentation screenshots (docs/assets/screenshots, or E2E_SHOTS_DIR): the scene is checked, then photographed. */
import { Then, When } from '@cucumber/cucumber';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { absent, visible } from '../../e2e/harness.js';
import { byText, card, issueFrame, settled, snapshot } from '../../e2e/world.js';
import { SHOTS } from '../../e2e/shots.js';
import { focusInEditor } from '../support/page-helpers.js';
import type { MeetUpWorld } from '../support/world.js';


When('{person}の画面を{text}としてドキュメント用に撮影する', async function (this: MeetUpWorld, name: string, file: string) {
  const page = this.page(name);
  // Highlights of fresh changes ("更新") fade after a moment; shoot the calm board.
  await absent(page.locator('[data-pulse]'), 'change highlights');
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${file}.png`) });
});

When('{person}がズームの{text}ボタンを押す', async function (this: MeetUpWorld, name: string, button: string) {
  await this.page(name).getByRole('group', { name: 'ズーム' }).getByRole('button', { name: button }).click();
});

Then('{person}のマップのカメラは、論点の枠{text}に落ち着く', async function (this: MeetUpWorld, name: string, question: string) {
  await settled(issueFrame(this.page(name), question), 'the camera');
});

Then('{person}のマップのカメラは、議題の枠に落ち着く', async function (this: MeetUpWorld, name: string) {
  await settled(this.page(name).getByRole('group', { name: /^議題/ }), 'the map camera');
});

Then('{person}のマップのカメラは、{kind}カード{text}に落ち着く', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await settled(card(this.page(name), kind, text), 'the map camera');
});

When('{person}がタイムラインの最後の印を押す（「撤回：」があればそれ、なければ「仮決定：」）', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  const mark = page.getByRole('button', { name: /撤回：|仮決定：/ });
  await visible(mark.last(), 'a mark on the timeline');
  const reverted = page.getByRole('button', { name: /撤回：/ });
  await ((await reverted.count()) > 0 ? reverted.last() : mark.last()).click();
});

Then('{person}の画面に{text}の枠が表示される', async function (this: MeetUpWorld, name: string, group: string) {
  await visible(this.page(name).getByRole('group', { name: group }), `the ${group} notice`);
});

/* ---------- add forms (opened, filled in, not saved) ---------- */

When('{person}が選択バーで{text}への追加欄を開き、内容に{text}と入力する', async function (this: MeetUpWorld, name: string, parent: string, body: string) {
  const page = this.page(name);
  const bar = page.getByRole('group', { name: '選択中のカード' });
  await bar.getByRole('button', { name: `「${parent}」に追加` }).click();
  await visible(bar.getByRole('form', { name: `「${parent}」に追加` }), 'the add form in the selection bar');
  await focusInEditor(page);
  await bar.getByRole('textbox', { name: '内容' }).fill(body);
});

When('{person}がフォーカス表示で{text}への追加欄を開き、内容に{text}と入力する', async function (this: MeetUpWorld, name: string, parent: string, body: string) {
  const page = this.page(name);
  await page.getByRole('main', { name: 'フォーカス', exact: true }).getByRole('button', { name: `「${parent}」に追加` }).click();
  await visible(page.getByRole('form', { name: `「${parent}」に追加` }), 'the add form under the issue');
  await focusInEditor(page);
  await page.getByRole('form', { name: `「${parent}」に追加` }).getByRole('textbox', { name: '内容' }).fill(body);
});

Then('ハドルのボードに論点{text}が載っている', async function (this: MeetUpWorld, question: string) {
  byText(await snapshot(this.huddle!), question);
});

