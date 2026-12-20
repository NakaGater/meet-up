/** Steps about adding a card under another card (the selection bar of the map, the add button of the focus view) and bringing a deleted card back. */
import { When } from '@cucumber/cucumber';
import { absent, visible } from '../support/harness.js';
import { viewLabel } from '../support/app.js';
import { focusInEditor } from '../support/page-helpers.js';
import type { Locator, Page } from '../support/harness.js';
import type { Thing } from '../support/parameters.js';
import type { MeetUpWorld } from '../support/world.js';

/** Opens the add form under `parent`: from the selection bar of the map or from the button of the focus view. */
async function openAddForm(page: Page, place: string, parent: string): Promise<Locator> {
  const container = place === '選択バー' ? page.getByRole('group', { name: '選択中のカード' }) : viewLabel(page, 'focus');
  await container.getByRole('button', { name: `「${parent}」に追加` }).click();
  const form = container.getByRole('form', { name: `「${parent}」に追加` }).or(page.getByRole('form', { name: `「${parent}」に追加` }));
  await visible(form, `the add form under 「${parent}」`);
  await focusInEditor(page);
  return form.first();
}

When('{person}が{place}で{text}への追加欄を開き、内容に{text}と入力する', async function (this: MeetUpWorld, name: string, place: string, parent: string, body: string) {
  const form = await openAddForm(this.page(name), place, parent);
  await form.getByRole('textbox', { name: '内容' }).fill(body);
});

When('{person}が{place}で{text}の下に{thing}を足す', async function (this: MeetUpWorld, name: string, place: string, parent: string, thing: Thing) {
  const page = this.page(name);
  const form = await openAddForm(page, place, parent);
  await form.getByRole('combobox', { name: '種類' }).selectOption({ label: thing.item!.kind });
  await form.getByRole('textbox', { name: '内容' }).fill(thing.item!.text);
  await page.keyboard.press('Enter');
  await absent(page.getByRole('form'), 'the add form after saving');
});

When('{person}がフォーカス表示で{thing}の鉛筆を押す', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await viewLabel(this.page(name), 'focus').getByRole('button', { name: `「${thing.item!.text}」を編集` }).click();
});

When('{person}が削除済みの一覧から{text}を復元する', async function (this: MeetUpWorld, name: string, text: string) {
  const page = this.page(name);
  await page.getByText(/^削除済み（\d+）$/).click();
  await page.getByRole('listitem').filter({ hasText: text }).getByRole('button', { name: '復元' }).click();
});
