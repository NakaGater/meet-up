/** Steps about the keyboard, focus and accessible names. */
import { Then, When } from '@cucumber/cucumber';
import { absent, check, equal, eventually, visible } from '../../e2e/harness.js';
import { viewButton, type ViewName } from '../../e2e/world.js';
import { activeLabel, focusInEditor, tabTo, unnamedInteractive } from '../support/page-helpers.js';
import type { MeetUpWorld } from '../support/world.js';

When('{person}がキーボードだけで会議のボードを開き、表示名の入力欄に{text}と入力して決定する', async function (this: MeetUpWorld, name: string, typed: string) {
  const page = await this.env.open(this.current, { board: false });
  this.pages.set(name, page);
  await visible(page.getByRole('form', { name: '表示名の入力' }), 'the name form');
  await tabTo(page, '表示名', 5);
  await page.keyboard.type(typed);
  await page.keyboard.press('Enter');
});

When('{person}がTabキーで{text}に移動し、{text}キーを押す', async function (this: MeetUpWorld, name: string, label: string, key: string) {
  await tabTo(this.page(name), label);
  await this.page(name).keyboard.press(key);
});

When('{person}がTabキーで{kind}カード{text}に移動し、{text}キーを押す', async function (this: MeetUpWorld, name: string, kind: string, text: string, key: string) {
  await tabTo(this.page(name), `${kind}：${text}`);
  await this.page(name).keyboard.press(key);
});

When('{person}の画面のキーボードフォーカスを先頭に戻す', async function (this: MeetUpWorld, name: string) {
  await this.page(name).keyboard.press('Tab');
  await this.page(name).evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
});

When('{person}が{text}とキー入力する', async function (this: MeetUpWorld, name: string, typed: string) {
  await this.page(name).keyboard.type(typed);
});

When('{person}の編集欄にフォーカスが移るまで待つ', async function (this: MeetUpWorld, name: string) {
  await focusInEditor(this.page(name));
});

Then('{person}の画面で表示の切り替え{text}は現在の表示として支援技術に伝わる', async function (this: MeetUpWorld, name: string, view: string) {
  const key = (['map', 'focus', 'outline'] as ViewName[]).find((candidate) => ({ map: 'マップ', focus: 'フォーカス', outline: 'アウトライン' })[candidate] === view) as ViewName;
  equal(await viewButton(this.page(name), key).getAttribute('aria-current'), 'page', 'the active view is exposed to assistive technology');
});

Then('{person}の画面に{kind}の編集欄が表示される', async function (this: MeetUpWorld, name: string, kind: string) {
  await visible(this.page(name).getByRole('form', { name: `${kind}を編集` }), `the ${kind} editor`);
});

Then('{person}の画面から{kind}の編集欄が消える', async function (this: MeetUpWorld, name: string, kind: string) {
  await absent(this.page(name).getByRole('form', { name: `${kind}を編集` }), `the ${kind} editor after Escape`);
});

Then('{person}の編集欄の入力欄にフォーカスがあり、その内容は{text}である', async function (this: MeetUpWorld, name: string, value: string) {
  equal(await this.page(name).evaluate(() => (document.activeElement as HTMLTextAreaElement).value), value, 'the editor has the focus on the card text');
});

Then('{person}の画面に選択中のカードの操作が表示されたままである', async function (this: MeetUpWorld, name: string) {
  await visible(this.page(name).getByRole('group', { name: '選択中のカード' }), 'the card stays selected');
});

Then('{person}の画面から選択中のカードの操作が消える', async function (this: MeetUpWorld, name: string) {
  await absent(this.page(name).getByRole('group', { name: '選択中のカード' }), 'Escape clears the selection');
});

/* ---------- zoom ---------- */

const zoomButton = (world: MeetUpWorld, name: string) => world.page(name).getByRole('group', { name: 'ズーム' }).getByRole('button', { name: /^表示倍率/ });

When('{person}がマップの表示倍率を覚えておく', async function (this: MeetUpWorld, name: string) {
  this.remember('zoom', await zoomButton(this, name).getAttribute('aria-label'));
});

Then('{person}のマップの表示倍率は{int}%に戻る', async function (this: MeetUpWorld, name: string, percent: number) {
  const level = this.recall<string | null>('zoom');
  await eventually(`the 0 key resets the zoom to ${percent}%`, async () => zoomButton(this, name).getAttribute('aria-label'), (label) => label === `表示倍率 ${percent}%（押すと ${percent}%）` && label !== level);
});

/* ---------- accessible names ---------- */

async function everyInteractiveElementIsNamed(world: MeetUpWorld, name: string, where: string): Promise<void> {
  equal(await unnamedInteractive(world.page(name)), [], `every interactive element has an accessible name (${where})`);
}

Then('{person}のマップ表示で、操作できる要素はすべて名前を持つ', async function (this: MeetUpWorld, name: string) {
  await everyInteractiveElementIsNamed(this, name, 'map view');
});

Then('{person}のフォーカス表示で、操作できる要素はすべて名前を持つ', async function (this: MeetUpWorld, name: string) {
  await everyInteractiveElementIsNamed(this, name, 'focus view');
});

Then('{person}のアウトライン表示で、操作できる要素はすべて名前を持つ', async function (this: MeetUpWorld, name: string) {
  await everyInteractiveElementIsNamed(this, name, 'outline view');
});

Then('{person}の要点のパネルで、操作できる要素はすべて名前を持つ', async function (this: MeetUpWorld, name: string) {
  await everyInteractiveElementIsNamed(this, name, 'catch-up panel');
});

Then('{person}の文字起こしのパネルで、操作できる要素はすべて名前を持つ', async function (this: MeetUpWorld, name: string) {
  await everyInteractiveElementIsNamed(this, name, 'transcript panel');
});

Then('{person}の共有ダイアログで、操作できる要素はすべて名前を持つ', async function (this: MeetUpWorld, name: string) {
  await everyInteractiveElementIsNamed(this, name, 'share dialog');
});

Then('{person}の画面にタブパネル{text}が表示される', async function (this: MeetUpWorld, name: string, panel: string) {
  await visible(this.page(name).getByRole('tabpanel', { name: panel }), `the ${panel} panel`);
});

Then('{person}の画面にタブパネル{text}の一覧が表示される', async function (this: MeetUpWorld, name: string, panel: string) {
  await visible(this.page(name).getByRole('tabpanel', { name: panel }).getByRole('listitem').first(), 'the transcript');
});

When('{person}が{text}タブを開く', async function (this: MeetUpWorld, name: string, tab: string) {
  await this.page(name).getByRole('tab', { name: tab }).click();
});

Then('{person}の画面にダイアログ{text}が表示される', async function (this: MeetUpWorld, name: string, dialog: string) {
  await visible(this.page(name).getByRole('dialog', { name: dialog }), `the ${dialog} dialog`);
});

Then('名前のないボタンを1つ足すと、名前のない要素として1つだけ検出される', async function (this: MeetUpWorld) {
  const page = this.page('佐藤');
  await page.evaluate(() => document.body.append(document.createElement('button')));
  check((await unnamedInteractive(page)).length === 1, 'the probe flags an unnamed button (negative control)');
});

Then('{person}のキーボードフォーカスは{kind}カード{text}にある', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  equal(await activeLabel(this.page(name)), `${kind}：${text}`, 'the focus is on the card');
});

