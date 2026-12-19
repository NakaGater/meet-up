/** Steps about the map: its camera, dragging, notes, relations between cards, undo and redo. */
import { Given, Then, When } from '@cucumber/cucumber';
import { absent, check, equal, eventually, visible } from '../support/harness.js';
import type { Locator, Page } from '../support/harness.js';
import { byText, card, issueFrame, live, settled, snapshot, viewLabel } from '../support/app.js';
import { emptyPoint } from '../support/page-helpers.js';
import type { MeetUpWorld } from '../support/world.js';

const zoomGroup = (page: Page) => page.getByRole('group', { name: 'ズーム' });
const tools = (page: Page) => page.getByRole('toolbar', { name: 'マップの道具' });

/** Map set up for steady geometry: live follow off, the whole board in view. */
async function steadyMap(page: Page): Promise<void> {
  await visible(viewLabel(page, 'map'), 'the map');
  const follow = page.getByRole('button', { name: 'ライブ追従' });
  await visible(follow, 'the live-follow toggle');
  if ((await follow.getAttribute('aria-pressed')) === 'true') await follow.click();
  await zoomGroup(page).getByRole('button', { name: '全体を表示' }).click();
}

Given('{person}のマップは、ライブ追従を切って全体が見える状態になっている', async function (this: MeetUpWorld, name: string) {
  await steadyMap(this.page(name));
});

/** Centre of the card's own text (clear of its buttons), as a drag / click point. */
async function textPoint(locator: Locator, text: string): Promise<{ x: number; y: number }> {
  const box = await settled(locator.getByText(text, { exact: true }), `the text of "${text}"`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Position of `moved` relative to `anchor`, in card widths (independent of zoom and camera). */
async function relative(moved: Locator, anchor: Locator): Promise<{ dx: number; dy: number }> {
  const [m, a] = [await settled(moved, 'the moved card'), await settled(anchor, 'the anchor card')];
  return { dx: (m.x - a.x) / a.width, dy: (m.y - a.y) / a.width };
}
const near = (a: { dx: number; dy: number }, b: { dx: number; dy: number }): boolean => Math.abs(a.dx - b.dx) < 0.05 && Math.abs(a.dy - b.dy) < 0.05;

/* ---------- selecting and dragging ---------- */

When('{person}がマップで{kind}カード{text}を選ぶ', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  await card(this.page(name), kind, text).click({ position: { x: 20, y: 12 } });
});

When('{person}がマップで見出し{text}を選ぶ', async function (this: MeetUpWorld, name: string, heading: string) {
  await this.page(name).getByRole('heading', { name: heading, exact: true }).click();
});

Then('保存されたボードで{kind}カード{text}は自動配置になっている', async function (this: MeetUpWorld, _kind: string, text: string) {
  equal(byText(await snapshot(this.current), text).pos, null, 'the card starts in auto-layout');
});

When('{person}が{kind}カード{text}を右へ{int}、下へ{int}だけドラッグして置く', async function (this: MeetUpWorld, name: string, kind: string, text: string, right: number, down: number) {
  const page = this.page(name);
  const target = card(page, kind, text);
  const before = await settled(target, 'the card');
  const from = await textPoint(target, text);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + right / 3, from.y + down / 3, { steps: 5 });
  await page.mouse.move(from.x + right, from.y + down, { steps: 5 });
  await page.mouse.up();
  this.remember('dragBefore', before);
  this.remember('dragDelta', { right, down });
});

Then('保存されたボードで{kind}カード{text}は置かれた場所に固定されている', async function (this: MeetUpWorld, _kind: string, text: string) {
  const pinned = await eventually('the dragged card is pinned on the server', async () => byText(await snapshot(this.current), text).pos, (pos) => pos !== null);
  check(pinned && Number.isFinite(pinned.x) && Number.isFinite(pinned.y), 'the pinned position is a coordinate');
});

Then('{person}の画面で{kind}カード{text}はポインタに合わせて動いた', async function (this: MeetUpWorld, name: string, kind: string, text: string) {
  const before = this.recall<{ x: number; y: number }>('dragBefore');
  const { right, down } = this.recall<{ right: number; down: number }>('dragDelta');
  const after = await settled(card(this.page(name), kind, text), 'the dropped card');
  check(Math.abs(after.x - before.x - right) < 3 && Math.abs(after.y - before.y - down) < 3, `the card followed the pointer (moved ${after.x - before.x}, ${after.y - before.y})`);
});

When('{person}の画面で{kind}カード{text}の位置を、{kind}カード{text}を基準に覚えておく', async function (this: MeetUpWorld, name: string, kind: string, text: string, anchorKind: string, anchor: string) {
  const page = this.page(name);
  this.remember('placed', await relative(card(page, kind, text), card(page, anchorKind, anchor)));
});

Then('{person}の画面で{kind}カード{text}は、{kind}カード{text}から見て覚えておいた場所のままである', async function (this: MeetUpWorld, name: string, kind: string, text: string, anchorKind: string, anchor: string) {
  const page = this.page(name);
  check(near(await relative(card(page, kind, text), card(page, anchorKind, anchor)), this.recall('placed')), `${name}'s board shows the card where it was dropped`);
});

When('{person}が選択中のカードの{text}を押す', async function (this: MeetUpWorld, name: string, button: string) {
  const page = this.page(name);
  const bar = page.getByRole('group', { name: '選択中のカード' });
  await visible(bar, 'the selection bar');
  await bar.getByRole('button', { name: button }).click().catch(async () => {
    // A single card's bar lives in its toolbar.
    await page.getByRole('toolbar', { name: 'カードの操作' }).getByRole('button', { name: button }).click();
  });
});

Then('保存されたボードで{kind}カード{text}は自動配置に戻っている', async function (this: MeetUpWorld, _kind: string, text: string) {
  await eventually('the card is back in auto-layout', async () => byText(await snapshot(this.current), text).pos, (pos) => pos === null);
});

/* ---------- notes ---------- */

When('{person}がマップの道具の{text}で空いた場所に新しいメモを置く', async function (this: MeetUpWorld, name: string, tool: string) {
  const page = this.page(name);
  await tools(page).getByRole('button', { name: tool }).click();
  const spot = await emptyPoint(page);
  await page.mouse.click(spot.x, spot.y);
  this.remember(`editor:${name}`, 'メモを編集');
});

Then('{person}の画面にメモの編集欄が開く', async function (this: MeetUpWorld, name: string) {
  await visible(this.page(name).getByRole('form', { name: 'メモを編集' }), 'the note editor opens on the new note');
});

Then('保存されたボードのメモ{text}は人が置いた付箋で、置いた場所に留まっている', async function (this: MeetUpWorld, text: string) {
  const note = byText(await snapshot(this.current), text);
  equal([note.kind, note.origin], ['note', 'human'], 'the note is a human sticky note');
  check(note.pos !== null, 'the note stays where it was placed');
});

/* ---------- relations ---------- */

const edgeName = (type: string, a: string, b: string): string => `${type}：${a} ⇄ ${b}`;
const edge = (page: Page, type: string, a: string, b: string): Locator => page.getByRole('button', { name: edgeName(type, a, b), exact: true });
const LINK_TYPE: Record<string, string> = { 対立: 'opposes' };

When('{person}がマップの道具の{text}で{kind}カード{text}につなぎ、関係の種類に{text}を選ぶ', async function (this: MeetUpWorld, name: string, tool: string, kind: string, to: string, type: string) {
  // (The connector tool starts from the selected card: the card was selected by the step before.)
  const page = this.page(name);
  await tools(page).getByRole('button', { name: tool }).click();
  const point = await textPoint(card(page, kind, to), to);
  await page.mouse.click(point.x, point.y);
  const picker = page.getByRole('dialog', { name: '関係の種類' });
  await visible(picker, 'the relation picker');
  await picker.getByRole('button', { name: new RegExp(`^${type}`) }).click();
});

Then('{person}の画面に{kind}カード{text}と{kind}カード{text}をつなぐ{text}の線が表示される', async function (this: MeetUpWorld, name: string, _a: string, a: string, _b: string, b: string, type: string) {
  await visible(edge(this.page(name), type, a, b), `the ${type} line`);
});

Then('{person}の画面から{kind}カード{text}と{kind}カード{text}をつなぐ{text}の線が消える', async function (this: MeetUpWorld, name: string, _a: string, a: string, _b: string, b: string, type: string) {
  await absent(edge(this.page(name), type, a, b), `the ${type} line`);
});

When('{person}が{kind}カード{text}と{kind}カード{text}をつなぐ{text}の線を開いて{text}を押す', async function (this: MeetUpWorld, name: string, _a: string, a: string, _b: string, b: string, type: string, button: string) {
  const page = this.page(name);
  await edge(page, type, a, b).focus();
  await page.keyboard.press('Enter');
  const details = page.getByRole('dialog', { name: '関係' });
  await visible(details, 'the relation details');
  await details.getByRole('button', { name: button }).click();
});

Then('保存されたボードに{text}の関係は{int}件ある', async function (this: MeetUpWorld, type: string, count: number) {
  equal(live(await snapshot(this.current), 'link').filter((link) => link.linkType === LINK_TYPE[type]).length, count, `the number of stored ${type} relations`);
});

When('{person}がマップの道具の{text}を押す', async function (this: MeetUpWorld, name: string, tool: string) {
  await tools(this.page(name)).getByRole('button', { name: tool }).click();
});

Then('{person}の画面にマップの道具の{text}がある', async function (this: MeetUpWorld, name: string, tool: string) {
  await visible(tools(this.page(name)).getByRole('button', { name: tool }), `the ${tool} tool`);
});

Then('{person}の画面にマップの道具の{text}はない', async function (this: MeetUpWorld, name: string, tool: string) {
  equal(await tools(this.page(name)).getByRole('button', { name: tool }).count(), 0, `no ${tool} tool`);
});

Then('{person}の画面に論点の枠{text}が表示される', async function (this: MeetUpWorld, name: string, question: string) {
  await visible(issueFrame(this.page(name), question), 'the issue frame');
});

Then('{person}の画面の論点の枠{text}に{text}と表示される', async function (this: MeetUpWorld, name: string, question: string, shown: string) {
  await visible(issueFrame(this.page(name), question).getByText(shown).first(), `${shown} in the issue frame`);
});
