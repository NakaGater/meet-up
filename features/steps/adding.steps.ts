/** Steps about adding a card under another card: the selection bar of the map, the add button of the focus view. */
import { Then, When } from '@cucumber/cucumber';
import { absent, equal, eventually, visible } from '../../e2e/harness.js';
import { byText, card, snapshot, viewLabel } from '../../e2e/world.js';
import { KIND_LABEL } from '../../web/src/labels.js';
import { focusInEditor } from '../support/page-helpers.js';
import type { MeetUpWorld } from '../support/world.js';

/** Fills the add form that is open (kind, text) and saves it with Enter. */
async function fillAndSave(world: MeetUpWorld, name: string, form: ReturnType<MeetUpWorld['page']>, kind: string, body: string): Promise<void> {
  const page = world.page(name);
  await focusInEditor(page);
  await form.getByRole('combobox', { name: '種類' }).selectOption({ label: kind });
  await form.getByRole('textbox', { name: '内容' }).fill(body);
  await page.keyboard.press('Enter');
  await absent(page.getByRole('form'), 'the add form after saving');
}

When('{person}が選択バーで{text}の下に{kind}カード{text}を足す', async function (this: MeetUpWorld, name: string, parent: string, kind: string, body: string) {
  const bar = this.page(name).getByRole('group', { name: '選択中のカード' });
  await bar.getByRole('button', { name: `「${parent}」に追加` }).click();
  const form = bar.getByRole('form', { name: `「${parent}」に追加` });
  await visible(form, `the add form under 「${parent}」`);
  await fillAndSave(this, name, form, kind, body);
});

When('{person}がフォーカス表示で{text}の下に{kind}カード{text}を足す', async function (this: MeetUpWorld, name: string, parent: string, kind: string, body: string) {
  const page = this.page(name);
  await viewLabel(page, 'focus').getByRole('button', { name: `「${parent}」に追加` }).click();
  const form = page.getByRole('form', { name: `「${parent}」に追加` });
  await visible(form, `the add form under 「${parent}」`);
  await fillAndSave(this, name, form, kind, body);
});

When('{person}がフォーカス表示で{kind}カード{text}の鉛筆を押す', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await viewLabel(this.page(name), 'focus').getByRole('button', { name: `「${text}」を編集` }).click();
  this.remember(`editor:${name}`, `${kind}を編集`);
});

Then('保存された{kind}カード{text}は{text}と結びついている', async function (this: MeetUpWorld, kind: string, text: string, parent: string) {
  const board = await snapshot(this.current);
  equal([KIND_LABEL[byText(board, text).kind], byText(board, text).parentId], [kind, byText(board, parent).id], `${kind} ${text} is stored under ${parent}`);
});

Then('{person}の画面で{kind}カード{text}が選ばれた状態になる', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await eventually('the new card is selected', async () => card(this.page(name), kind, text).getAttribute('data-selected'), (selected) => selected === 'true');
});
