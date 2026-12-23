/** Steps about the landing page (web/welcome.html, web/welcome.en.html): the first page a new person sees. */
import { Then, When } from '@cucumber/cucumber';
import { BASE } from '../support/app.js';
import { absent, visible } from '../support/harness.js';
import { tenant } from '../support/tenant.js';
import type { MeetUpWorld } from '../support/world.js';

/**
 * The person opens the landing page in a browser of their own, signed in nowhere. Notion is the local server's simulator, whose
 * authorize page needs to be told which workspace and user consent: that is added to the one request that goes there
 * (the sign-in button itself is the real one, pressed by the person).
 */
async function openLanding(this: MeetUpWorld, name: string, file: string): Promise<void> {
  const state = tenant(this);
  const who = name.endsWith('B') ? 'B' : 'A';
  const context = await this.env.context();
  state.contexts[who] = context;
  await context.route('**/dev/notion/oauth/authorize?*', (route: { request(): { url(): string }; continue(options: { url: string }): Promise<void> }) => route.continue({ url: `${route.request().url()}&workspace=${state.workspace}&user=${state.users[who]}` }));
  const page = await this.env.open(`${BASE}/${file}`, { context, board: false });
  state.pages[who] = page;
  this.pages.set(name, page);
}

When('{person}が紹介ページを開く', async function (this: MeetUpWorld, name: string) {
  await openLanding.call(this, name, 'welcome.html');
});

When('{person}が英語の紹介ページを開く', async function (this: MeetUpWorld, name: string) {
  await openLanding.call(this, name, 'welcome.en.html');
});

/**
 * The demo of the landing page: the real board in a frame of the page, fed by a meeting scripted in the page. It
 * plays by itself once it is in view; its parts are the meeting note on one side and the board on the other.
 */
const demo = (world: MeetUpWorld, name: string) => world.page(name).frameLocator('.lp-frame iframe');
const PART: Record<string, string> = { 文字起こし: '.demo-note', ボード: '.demo-board' };

When('{person}が紹介ページのデモまで進む', async function (this: MeetUpWorld, name: string) {
  await this.page(name).locator('.lp-frame').scrollIntoViewIfNeeded();
  await visible(demo(this, name).locator('.demo[data-status="playing"]'), 'the demo plays once it is in view');
});

When('{person}がデモを最後まで進める', async function (this: MeetUpWorld, name: string) {
  await demo(this, name).getByRole('button', { name: '最後まで進める' }).click();
  await visible(demo(this, name).locator('.demo[data-status="done"]'), 'the demo is at its end');
});

When('{person}がデモのボードで仮決定を確定する', async function (this: MeetUpWorld, name: string) {
  await demo(this, name).locator('.demo-board').getByRole('button', { name: '確定', exact: true }).first().click();
});

Then(/^(\S+?)が見ているデモの(文字起こし|ボード)に「([^」]*)」と表示される$/, async function (this: MeetUpWorld, name: string, part: string, text: string) {
  // The story takes its time (about half a minute in all): longer than the wait for an answer of the app.
  await demo(this, name).locator(PART[part] as string).getByText(text).first().waitFor({ state: 'visible', timeout: 60_000 });
});

Then(/^(\S+?)が見ているデモの(文字起こし|ボード)に「([^」]*)」と表示されない$/, async function (this: MeetUpWorld, name: string, part: string, text: string) {
  await absent(demo(this, name).locator(PART[part] as string).getByText(text), `${text} in the demo's ${part}`);
});

/** The page has the same call to action in several places (header, hero, Free plan, the end): this is the one next to the prices. */
When('{person}が紹介ページの料金の欄で{text}リンクを押す', async function (this: MeetUpWorld, name: string, text: string) {
  await this.page(name).locator('#pricing').getByRole('link', { name: text, exact: true }).click();
});
