/** Steps about the map that the page's own words cannot say: its camera, dragging a card, clicking where nothing is, relations. */
import { Given, Then, When } from '@cucumber/cucumber';
import { check, eventually, visible } from '../support/harness.js';
import type { Locator, Page } from '../support/harness.js';
import { settled, viewLabel } from '../support/app.js';
import { emptyPoint } from '../support/page-helpers.js';
import type { Thing } from '../support/parameters.js';
import type { MeetUpWorld } from '../support/world.js';
import { locate } from './ui.steps.js';

const zoomGroup = (page: Page) => page.getByRole('group', { name: 'ズーム' });

/** Map set up for steady geometry: live follow off, the whole board in view. */
Given('{person}のマップは、ライブ追従を切って全体が見える状態になっている', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  await visible(viewLabel(page, 'map'), 'the map');
  const follow = page.getByRole('button', { name: 'ライブ追従' });
  await visible(follow, 'the live-follow toggle');
  if ((await follow.getAttribute('aria-pressed')) === 'true') await follow.click();
  await zoomGroup(page).getByRole('button', { name: '全体を表示' }).click();
});

/** Centre of the card's own text (clear of its buttons), as a drag / click point. */
async function textPoint(card: Locator, text: string): Promise<{ x: number; y: number }> {
  const box = await settled(card.getByText(text, { exact: true }), `the text of "${text}"`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Position of `moved` relative to `anchor`, in card widths (independent of zoom and camera). */
async function relative(moved: Locator, anchor: Locator): Promise<{ dx: number; dy: number }> {
  const [m, a] = [await settled(moved, 'the moved card'), await settled(anchor, 'the anchor card')];
  return { dx: (m.x - a.x) / a.width, dy: (m.y - a.y) / a.width };
}
const near = (a: { dx: number; dy: number }, b: { dx: number; dy: number }): boolean => Math.abs(a.dx - b.dx) < 0.05 && Math.abs(a.dy - b.dy) < 0.05;

/* ---------- dragging ---------- */

When('{person}が{thing}を右へ{int}、下へ{int}だけドラッグして置く', async function (this: MeetUpWorld, name: string, thing: Thing, right: number, down: number) {
  const page = this.page(name);
  const target = locate(this, name, thing);
  const before = await settled(target, 'the card');
  const from = await textPoint(target, thing.item!.text);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + right / 3, from.y + down / 3, { steps: 5 });
  await page.mouse.move(from.x + right, from.y + down, { steps: 5 });
  await page.mouse.up();
  this.remember('dragBefore', before);
  this.remember('dragDelta', { right, down });
});

Then('{person}の画面で{thing}はポインタに合わせて動いた', async function (this: MeetUpWorld, name: string, thing: Thing) {
  const before = this.recall<{ x: number; y: number }>('dragBefore');
  const { right, down } = this.recall<{ right: number; down: number }>('dragDelta');
  const after = await settled(locate(this, name, thing), 'the dropped card');
  check(Math.abs(after.x - before.x - right) < 3 && Math.abs(after.y - before.y - down) < 3, `the card followed the pointer (moved ${after.x - before.x}, ${after.y - before.y})`);
});

When('{person}の画面で{thing}の位置を、{thing}を基準に覚えておく', async function (this: MeetUpWorld, name: string, moved: Thing, anchor: Thing) {
  this.remember('placed', await relative(locate(this, name, moved), locate(this, name, anchor)));
});

Then('{person}の画面で{thing}は、{thing}から見て覚えておいた場所のままである', async function (this: MeetUpWorld, name: string, moved: Thing, anchor: Thing) {
  check(near(await relative(locate(this, name, moved), locate(this, name, anchor)), this.recall('placed')), `${name}'s board shows the card where it was dropped`);
});

/* ---------- clicking on the map ---------- */

/** A click on the text of a card (the map's connector tool takes the card it is clicked on as the end of the line). */
When('{person}が{thing}の文字をクリックする', async function (this: MeetUpWorld, name: string, thing: Thing) {
  const point = await textPoint(locate(this, name, thing), thing.item!.text);
  await this.page(name).mouse.click(point.x, point.y);
});

When('{person}がマップの空いた場所をクリックする', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  const spot = await emptyPoint(page);
  await page.mouse.click(spot.x, spot.y);
});

/** The selection bar of several cards, or the toolbar of a single card, whichever the selected card has. */
When('{person}が選択中のカードの{text}を押す', async function (this: MeetUpWorld, name: string, button: string) {
  const page = this.page(name);
  const bar = page.getByRole('group', { name: '選択中のカード' });
  await visible(bar, 'the selection bar');
  await bar.getByRole('button', { name: button }).click().catch(async () => {
    await page.getByRole('toolbar', { name: 'カードの操作' }).getByRole('button', { name: button }).click();
  });
});

/* ---------- the camera and the zoom ---------- */

Then('{person}のマップのカメラは、{thing}に落ち着く', async function (this: MeetUpWorld, name: string, thing: Thing) {
  await settled(locate(this, name, thing), 'the map camera');
});

const zoomButton = (world: MeetUpWorld, name: string) => zoomGroup(world.page(name)).getByRole('button', { name: /^表示倍率/ });

When('{person}がマップの表示倍率を覚えておく', async function (this: MeetUpWorld, name: string) {
  this.remember('zoom', await zoomButton(this, name).getAttribute('aria-label'));
});

Then('{person}のマップの表示倍率は{int}%に戻る', async function (this: MeetUpWorld, name: string, percent: number) {
  const level = this.recall<string | null>('zoom');
  await eventually(`the 0 key resets the zoom to ${percent}%`, async () => zoomButton(this, name).getAttribute('aria-label'), (label) => label === `表示倍率 ${percent}%（押すと ${percent}%）` && label !== level);
});
