/**
 * What a person sees and does on a page of the product, said once for everything on it: `thing` points at a part of the
 * page ("選択肢カード「A案」", "論点「…」の「決定の確認」の枠", "「保存」ボタン"), `screen` is a person's whole screen or such a part
 * of it (see features/support/parameters.ts). The checks wait for what a person would wait for (a card to appear, a notice to
 * go away) and fail with the name of what was missing.
 */
import { Given, Then, When } from '@cucumber/cucumber';
import { absent, check, equal, eventually, visible } from '../support/harness.js';
import { PHONE, lines, viewButton, viewLabel, type ViewName } from '../support/app.js';
import type { Thing } from '../support/parameters.js';
import { activeLabel, focusInEditor, tabTo, unnamedInteractive } from '../support/page-helpers.js';
import { settled, snapshot } from '../support/app.js';
import { MEETING_ATTRIBUTES } from '../support/parameters.js';
import type { MeetUpWorld } from '../support/world.js';

/** The part of `person`'s page that `thing` points at. */
export const locate = (world: MeetUpWorld, person: string, thing: Thing) => thing.at(world.page(person), { world, person });

/* ---------- opening a board ---------- */

/** A participant opens the board link in a fresh browser (the name form is filled in with their name), in a view, in dark mode, on a phone. */
Given(/^(『[^』]+』|\S+?)が(ダークモードで|スマートフォンで|再接続の表示を見張りながら|ブラウザーの言語を英語にして)?会議のボードを(?:(マップ|フォーカス|アウトライン)表示で)?開く$/, async function (this: MeetUpWorld, quoted: string, how: string | undefined, view: ViewName | undefined) {
  const name = quoted.replace(/^『|』$/g, '');
  const handle = how === 'ダークモードで' ? `${name}（ダークモード）` : how === 'スマートフォンで' ? `${name}（スマートフォン）` : name;
  this.pages.set(handle, await this.env.open(this.target, {
    name,
    ...(view ? { view } : {}),
    ...(how === 'ダークモードで' ? { colorScheme: 'dark' as const } : {}),
    ...(how === 'スマートフォンで' ? { device: PHONE } : {}),
    ...(how === '再接続の表示を見張りながら' ? { watchReconnect: true } : {}),
    ...(how === 'ブラウザーの言語を英語にして' ? { locale: 'en-US' } : {}),
  }));
});

When('{person}が画面を再読み込みする', async function (this: MeetUpWorld, name: string) {
  await this.page(name).reload();
});

Then('{person}の画面は{view}表示になっている', async function (this: MeetUpWorld, name: string, view: ViewName) {
  await visible(viewLabel(this.page(name), view), `the ${view} view`);
});

When('{person}が表示を{view}に切り替える', async function (this: MeetUpWorld, name: string, view: ViewName) {
  await viewButton(this.page(name), view).click();
  await visible(viewLabel(this.page(name), view), `the ${view} view`);
});

/* ---------- what is on the screen ---------- */

Then('{person}の画面に{thing}が表示される', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await visible(locate(this, name, thing), `${name}'s screen shows it`);
});

Then('{person}の画面から{thing}が消える', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await absent(locate(this, name, thing), `it to leave ${name}'s screen`);
});

Then('{person}の画面に{thing}はない', async function (this: MeetUpWorld, name: string, thing: Thing) {
  equal(await locate(this, name, thing).count(), 0, `${name}'s screen has none of it`);
});

Then('{person}の画面に{thing}が{int}つ表示される', async function (this: MeetUpWorld, name: string, thing: Thing, count: number) {
  const found = locate(this, name, thing);
  equal(await eventually(`${count} of them`, () => found.count() as Promise<number>, (n) => n === count), count, 'how many are shown');
});

const within = (world: MeetUpWorld, name: string, screen: Thing) => locate(world, name, screen);

Then('{person}の{screen}に{text}と表示される', async function (this: MeetUpWorld, name: string, screen: Thing, text: string) {
  await visible(within(this, name, screen).getByText(text), `${text} is shown`);
});

/** Exactly this text (not a longer text that holds it). */
Then('{person}の{screen}に{text}の表示がある', async function (this: MeetUpWorld, name: string, screen: Thing, text: string) {
  await visible(within(this, name, screen).getByText(text, { exact: true }), `exactly ${text} is shown`);
});

Then('{person}の{screen}に{text}と表示されない', async function (this: MeetUpWorld, name: string, screen: Thing, text: string) {
  equal(await within(this, name, screen).getByText(text).count(), 0, `${text} is not shown`);
});

Then('{person}の{screen}から{text}の表示が消える', async function (this: MeetUpWorld, name: string, screen: Thing, text: string) {
  await absent(within(this, name, screen).getByText(text), `${text}`);
});

Then('{person}の{thing}は{text}である', async function (this: MeetUpWorld, name: string, thing: Thing, value: string) {
  equal(await locate(this, name, thing).inputValue(), value, 'the field holds it');
});

Then('{person}の{thing}は押せない', async function (this: MeetUpWorld, name: string, thing: Thing) {
  equal(await locate(this, name, thing).isDisabled(), true, 'it cannot be pressed');
});

Then('{person}の{thing}は付いていない', async function (this: MeetUpWorld, name: string, thing: Thing) {
  equal(await locate(this, name, thing).isChecked(), false, 'it is not ticked');
});

Then('{person}の{thing}は現在のものとして支援技術に伝わる', async function (this: MeetUpWorld, name: string, thing: Thing) {
  equal(await locate(this, name, thing).getAttribute('aria-current'), 'page', 'it is exposed to assistive technology as the current one');
});

Then('{person}の画面で{thing}が選ばれた状態になる', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await eventually('it is selected', async () => locate(this, name, thing).getAttribute('data-selected'), (selected) => selected === 'true');
});

Then('{person}の画面で、操作できる要素はすべて名前を持つ', async function (this: MeetUpWorld, name: string) {
  equal(await unnamedInteractive(this.page(name)), [], 'every interactive element has an accessible name');
});

Then('名前のないボタンを1つ足すと、名前のない要素として1つだけ検出される', async function (this: MeetUpWorld) {
  const page = this.page('佐藤');
  await page.evaluate(() => document.body.append(document.createElement('button')));
  check((await unnamedInteractive(page)).length === 1, 'the probe flags an unnamed button (negative control)');
});

/* ---------- acting on the page ---------- */

When('{person}が{thing}を押す', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await locate(this, name, thing).click();
});

/** A click on the top left of a card, clear of the buttons in it: what selects it. */
When('{person}が{thing}を選ぶ', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await locate(this, name, thing).click({ position: { x: 20, y: 12 } });
});

When('{person}が{thing}にフォーカスする', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await locate(this, name, thing).focus();
});

When('{person}が{thing}に{text}と入力する', async function (this: MeetUpWorld, name: string, thing: Thing, value: string) {
  await locate(this, name, thing).fill(value);
});

When('{person}が{thing}で{text}を選ぶ', async function (this: MeetUpWorld, name: string, thing: Thing, option: string) {
  await locate(this, name, thing).selectOption({ label: option });
});

/* ---------- the keyboard ---------- */

When('{person}がキーボードだけで会議のボードを開き、表示名の入力欄に{text}と入力して決定する', async function (this: MeetUpWorld, name: string, typed: string) {
  const page = await this.env.open(this.current, { board: false });
  this.pages.set(name, page);
  await visible(page.getByRole('form', { name: '表示名の入力' }), 'the name form');
  await tabTo(page, '表示名', 5);
  await page.keyboard.type(typed);
  await page.keyboard.press('Enter');
});

When('{person}が{text}キーを押す', async function (this: MeetUpWorld, name: string, key: string) {
  await this.page(name).keyboard.press(key);
});

When('{person}が{text}とキー入力する', async function (this: MeetUpWorld, name: string, typed: string) {
  await this.page(name).keyboard.type(typed);
});

When('{person}がTabキーで{thing}に移動し、{text}キーを押す', async function (this: MeetUpWorld, name: string, thing: Thing, key: string) {
  check(thing.focusLabel, 'the thing has a name that the focus shows');
  await tabTo(this.page(name), thing.focusLabel);
  await this.page(name).keyboard.press(key);
});

When('{person}の画面のキーボードフォーカスを先頭に戻す', async function (this: MeetUpWorld, name: string) {
  await this.page(name).keyboard.press('Tab');
  await this.page(name).evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
});

When('{person}の画面でフォーカスが編集欄に移るまで待つ', async function (this: MeetUpWorld, name: string) {
  await focusInEditor(this.page(name));
});

Then('{person}のキーボードフォーカスは{thing}にある', async function (this: MeetUpWorld, name: string, thing: Thing) {
  check(thing.focusLabel, 'the thing has a name that the focus shows');
  const label = thing.focusLabel;
  await eventually(`the focus is on ${label}`, () => activeLabel(this.page(name)), (found) => found === label);
});

Then('{person}の画面でフォーカスのある入力欄の内容は{text}である', async function (this: MeetUpWorld, name: string, value: string) {
  equal(await this.page(name).evaluate(() => (document.activeElement as HTMLTextAreaElement).value), value, 'the field in focus holds the text of the card');
});

/* ---------- the page that stays put ---------- */

Given('{person}の画面には、再読み込みされるとわかる目印が付いている', async function (this: MeetUpWorld, name: string) {
  await this.page(name).evaluate(() => ((window as unknown as { __stillHere: boolean }).__stillHere = true));
});

Then('{person}の画面は一度も再読み込みされていない', async function (this: MeetUpWorld, name: string) {
  equal(await this.page(name).evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere), true, 'the page was never reloaded');
});

/* ---------- what is said in the meeting shows up on the screen ---------- */

Then('{person}の{screen}にデモ会議の{int}行目の発言が表示される', async function (this: MeetUpWorld, name: string, screen: Thing, line: number) {
  await visible(within(this, name, screen).getByText(lines(line)[0]!.text), `line ${line} is shown`);
});

/** The summary or the next thing to settle, as the server has it, is what the screen shows. */
Then('{person}の{screen}に会議の{meetingAttribute}が表示される', async function (this: MeetUpWorld, name: string, screen: Thing, attribute: { word: string; read(board: Parameters<(typeof MEETING_ATTRIBUTES)[string]>[0]): string }) {
  const text = attribute.read(await snapshot(this.target));
  check(text !== '', `the server has a ${attribute.word}`);
  await visible(within(this, name, screen).getByText(text), `the ${attribute.word} is shown`);
});

Then('{person}の画面には名前から作られた要素もイベント属性もない', async function (this: MeetUpWorld, name: string) {
  equal(await this.page(name).locator('img[src="x"]').count(), 0, 'no element was injected through the name');
  equal(await this.page(name).locator('[onerror]').count(), 0, 'no event handler attribute was injected');
});

/* ---------- layout ---------- */

/** The top bar at a width: the title ends before the view switch, which ends before the first thing on the right (the participants). */
Then('{person}の画面を幅{int}にすると、表示の切り替えは題名と右側の操作に重ならない', async function (this: MeetUpWorld, name: string, width: number) {
  const page = this.page(name);
  await page.setViewportSize({ width, height: 800 });
  const nav = page.getByRole('navigation', { name: /^(表示の切り替え|Switch view)$/ });
  const boxes = [page.getByRole('heading', { level: 1 }), nav, page.getByRole('list', { name: /^(参加者|Participants)$/ })];
  const [title, views, right] = await Promise.all(boxes.map((locator) => settled(locator, 'the top bar')));
  check(title!.x + title!.width <= views!.x, `${name}: the title runs into the view switch`);
  check(views!.x + views!.width <= right!.x, `${name}: the view switch runs into the controls on the right`);
});

/** The meeting's title keeps its room: as much of it is on the screen as `chars` full-width characters take (the part clipped away does not count). */
Then('{person}の画面を幅{int}にすると、題名は全角{int}文字分以上が見える', async function (this: MeetUpWorld, name: string, width: number, chars: number) {
  const page = this.page(name);
  await page.setViewportSize({ width, height: 800 });
  const title = page.getByRole('heading', { level: 1 });
  await settled(title, 'the title');
  const [shown, needed] = await title.evaluate((h1: HTMLElement, count: number) => {
    const box = h1.getBoundingClientRect();
    const side = h1.parentElement!.getBoundingClientRect();
    return [Math.min(box.right, side.right) - box.left, count * parseFloat(getComputedStyle(h1).fontSize)];
  }, chars);
  check(shown! >= needed!, `${name}: ${Math.round(shown!)}px of the title are visible at width ${width}, ${needed}px are needed`);
});

Then('{person}の画面に参加者が{int}人並ぶ', async function (this: MeetUpWorld, name: string, count: number) {
  const people = this.page(name).getByRole('list', { name: /^(参加者|Participants)$/ }).getByRole('listitem');
  await eventually(`${name}: ${count} participants`, () => people.count(), (shown) => shown === count);
});

Then('{person}の画面の表示の切り替えには{text}ボタンがある', async function (this: MeetUpWorld, name: string, label: string) {
  await visible(this.page(name).getByRole('navigation', { name: '表示の切り替え' }).getByRole('button', { name: label, exact: true }), `${name}: the view switch has a button named ${label}`);
});
