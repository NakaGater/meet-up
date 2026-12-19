/** Steps about a participant's browser: opening a board, what the header and the page show, views, reloading. */
import { Given, Then, When } from '@cucumber/cucumber';
import { PHONE, viewButton, viewLabel, type ViewName } from '../../e2e/world.js';
import { absent, equal, visible } from '../../e2e/harness.js';
import type { MeetUpWorld } from '../support/world.js';

const header = (world: MeetUpWorld, name: string) => world.page(name).getByRole('banner');

/** A participant opens the board link (a fresh browser: the name form is filled in with `name`). */
async function openBoard(world: MeetUpWorld, name: string, view?: ViewName, extra: { device?: typeof PHONE; colorScheme?: 'dark'; handle?: string } = {}): Promise<void> {
  const { handle, ...options } = extra;
  world.pages.set(handle ?? name, await world.env.open(world.current, { name, ...(view ? { view } : {}), ...options }));
}

Given('{person}が会議のボードを開く', async function (this: MeetUpWorld, name: string) {
  await openBoard(this, name);
});

Given('{person}が会議のボードを{view}表示で開く', async function (this: MeetUpWorld, name: string, view: ViewName) {
  await openBoard(this, name, view);
});

Given('{person}がダークモードで会議のボードを{view}表示で開く', async function (this: MeetUpWorld, name: string, view: ViewName) {
  await openBoard(this, name, view, { colorScheme: 'dark', handle: `${name}（ダークモード）` });
});

Given('{person}がスマートフォンで会議のボードを開く', async function (this: MeetUpWorld, name: string) {
  await openBoard(this, name, undefined, { device: PHONE, handle: `${name}（スマートフォン）` });
});

When('{person}が画面を再読み込みする', async function (this: MeetUpWorld, name: string) {
  await this.page(name).reload();
});

Then('{person}の画面のヘッダーに会議名{text}が表示される', async function (this: MeetUpWorld, name: string, title: string) {
  await visible(header(this, name).getByRole('heading', { name: title, level: 1 }), `the board header shows the title ${title}`);
});

Then('{person}の画面のヘッダーに{text}と表示される', async function (this: MeetUpWorld, name: string, text: string) {
  await visible(header(this, name).getByText(text), `the header shows ${text}`);
});

Then('{person}の画面のヘッダーに{text}の表示がある', async function (this: MeetUpWorld, name: string, text: string) {
  await visible(header(this, name).getByText(text, { exact: true }), `the header shows exactly ${text}`);
});

Then('{person}の画面に{text}と表示される', async function (this: MeetUpWorld, name: string, text: string) {
  await visible(this.page(name).getByText(text), `the page shows ${text}`);
});

Then('{person}の画面に{text}と表示されない', async function (this: MeetUpWorld, name: string, text: string) {
  equal(await this.page(name).getByText(text).count(), 0, `the page does not show ${text}`);
});

Then('{person}の画面に見出し{text}が表示される', async function (this: MeetUpWorld, name: string, heading: string) {
  await visible(this.page(name).getByRole('heading', { name: heading }), `the heading ${heading}`);
});

Then('{person}の画面は{view}表示になっている', async function (this: MeetUpWorld, name: string, view: ViewName) {
  await visible(viewLabel(this.page(name), view), `the ${view} view`);
});

When('{person}が表示を{view}に切り替える', async function (this: MeetUpWorld, name: string, view: ViewName) {
  await viewButton(this.page(name), view).click();
  await visible(viewLabel(this.page(name), view), `the ${view} view`);
});

Then('{person}の画面から{text}の表示が消える', async function (this: MeetUpWorld, name: string, text: string) {
  await absent(this.page(name).getByText(text), `${text}`);
});

Given('{person}が再接続の表示を見張りながら会議のボードを{view}表示で開く', async function (this: MeetUpWorld, name: string, view: ViewName) {
  this.pages.set(name, await this.env.open(this.current, { name, view, watchReconnect: true }));
});
