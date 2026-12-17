/**
 * S1: the screenshots of the documentation (device scale factor 2), taken from the full demo meeting:
 * (S2: map add form, focus add form, decided issue, Slack board)  the three views, the catch-up panel, the timeline replay, the end confirmation, the ended board,
 * the dark scheme and the phone layout. Directory: docs/assets/screenshots/ (E2E_SHOTS_DIR overrides).
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_SCRIPT } from '../src/local/demo-script.js';
import { absent, check, eventually, visible } from './harness.js';
import type { Page } from './harness.js';
import { PHONE, boardWhere, byText, endHuddle, huddleSay, snapshot, startHuddle, cardOf, detectedMeeting, issueBlock, issueFrame, lines, settled, sim, speak, viewButton, viewLabel, card, cardText, LINE, type Scenario } from './world.js';

/** The add form is focused a moment after it opens. */
const formFocused = (page: Page): Promise<unknown> => eventually('the focus to move into the form', () => page.evaluate(() => Boolean(document.activeElement?.closest('form'))), (inside) => inside === true);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SHOTS = process.env.E2E_SHOTS_DIR ?? path.join(root, 'docs/assets/screenshots');

async function shoot(page: Page, name: string): Promise<void> {
  // Highlights of fresh changes ("更新") fade after a moment; shoot the calm board.
  await absent(page.locator('[data-pulse]'), 'change highlights');
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

export const shots: Scenario[] = [
  {
    id: 'S1',
    title: 'documentation screenshots: views, catch-up panel, timeline replay, end confirmation, ended board, dark, phone',
    async run(env) {
      env.allowConsole(/status of 409/); // the concurrent edit shown in board-conflict
      const meeting = await detectedMeeting(DEMO_SCRIPT.title);
      await speak(meeting, lines(1, 14), (board) => board.items.length > 10);
      await speak(meeting, lines(15, 31), cardOf(31));
      await speak(meeting, lines(32, 38), cardOf(38));
      const page = await env.open(meeting, { name: '佐藤', view: 'map' });
      await visible(viewLabel(page, 'map'), 'the map');
      // Live follow: the camera sits on the topic being discussed.
      await settled(issueFrame(page, cardText(32)), 'the live-follow camera');
      await shoot(page, 'ux-map-detail');
      await page.getByRole('group', { name: 'ズーム' }).getByRole('button', { name: '全体を表示' }).click();
      await settled(page.getByRole('group', { name: /^議題/ }), 'the map camera');
      await shoot(page, 'ux-overview');
      await page.getByRole('group', { name: 'ズーム' }).getByRole('button', { name: '拡大' }).click();
      await settled(page.getByRole('group', { name: /^議題/ }), 'the zoomed map camera');
      await shoot(page, 'ux-map');

      await viewButton(page, 'focus').click();
      await visible(viewLabel(page, 'focus'), 'the focus view');
      await shoot(page, 'ux-focus');
      await viewButton(page, 'outline').click();
      await visible(viewLabel(page, 'outline'), 'the outline');
      await shoot(page, 'ux-outline');

      await viewButton(page, 'map').click();
      await page.getByRole('button', { name: 'ここまでの要点' }).click();
      await visible(page.getByRole('tabpanel', { name: 'ここまでの要点' }), 'the catch-up panel');
      await shoot(page, 'ux-catchup');
      await page.getByRole('button', { name: 'パネルを閉じる' }).click();

      // Replay: the moment a decision was taken back.
      await page.getByRole('contentinfo', { name: 'タイムライン' }).getByRole('button', { name: 'タイムライン', exact: true }).click();
      const mark = page.getByRole('button', { name: /撤回：|仮決定：/ });
      await visible(mark.last(), 'a mark on the timeline');
      const reverted = page.getByRole('button', { name: /撤回：/ });
      await ((await reverted.count()) > 0 ? reverted.last() : mark.last()).click();
      await visible(page.getByText('過去の時点を表示中'), 'the replay banner');
      await settled(issueFrame(page, cardText(LINE.issue1)), 'the replayed board');
      await shoot(page, 'ux-replay');
      await page.getByRole('contentinfo').getByRole('button', { name: 'ライブに戻る' }).click();
      await absent(page.getByText('過去の時点を表示中'), 'the replay banner');

      // An open editor, and the notice of a concurrent edit.
      await viewButton(page, 'outline').click();
      const fact = card(page, '前提・事実', cardText(LINE.fact));
      await fact.click();
      await fact.getByRole('button', { name: '編集', exact: true }).click();
      const form = page.getByRole('form', { name: '前提・事実を編集' });
      await form.getByRole('textbox', { name: '内容' }).fill(`${cardText(LINE.fact)}（要確認）`);
      await shoot(page, 'board-editing');
      const other = await env.open(meeting, { name: '鈴木', view: 'outline' });
      const otherFact = card(other, '前提・事実', cardText(LINE.fact));
      await otherFact.click();
      await otherFact.getByRole('button', { name: '編集', exact: true }).click();
      const otherForm = other.getByRole('form', { name: '前提・事実を編集' });
      await otherForm.getByRole('textbox', { name: '内容' }).fill(`${cardText(LINE.fact)}（出典あり）`);
      await otherForm.getByRole('button', { name: '保存' }).click();
      await visible(card(other, '前提・事実', `${cardText(LINE.fact)}（出典あり）`), 'the other participant saved first');
      await form.getByRole('button', { name: '保存' }).click();
      await visible(page.getByRole('group', { name: '他の参加者の変更' }), 'the notice of the concurrent edit');
      await shoot(page, 'board-conflict');
      await form.getByRole('button', { name: 'キャンセル' }).click();

      // End confirmation, then the ended board.
      await viewButton(page, 'outline').click();
      await page.getByRole('button', { name: 'その他の操作' }).click();
      await page.getByRole('menuitem', { name: '会議を終了' }).click();
      await visible(page.getByRole('menu', { name: '会議の終了の確認' }), 'the end confirmation');
      await shoot(page, 'board-end-confirm');
      await page.getByRole('menu', { name: '会議の終了の確認' }).getByRole('menuitem', { name: 'キャンセル' }).click();

      const dark = await env.open(meeting, { name: '佐藤', view: 'map', colorScheme: 'dark' });
      await dark.getByRole('group', { name: 'ズーム' }).getByRole('button', { name: '全体を表示' }).click();
      await settled(card(dark, '選択肢', cardText(LINE.optionA)), 'the dark map camera');
      await shoot(dark, 'ux-dark');
      const phone = await env.open(meeting, { name: '佐藤', device: PHONE });
      await visible(viewLabel(phone, 'outline'), 'the outline is the default on a phone');
      await shoot(phone, 'ux-mobile');

      await sim.say(meeting.blockId, ...lines(39, 40));
      await sim.stopRecording(meeting.blockId);
      await boardWhere(meeting, 'the meeting ended', (board) => board.meeting.status === 'ended');
      await visible(page.getByText('この会議は終了しました。AI による更新は止まっています。'), 'the ended banner');
      await shoot(page, 'board-ended');
      check(true, 'done');
    },
  },
  {
    id: 'S2',
    title: 'documentation screenshots: map add form, focus view with ＋ 追加, decided issue with 決定を見直す, a board filled from a Slack huddle',
    async run(env) {
      const meeting = await detectedMeeting(DEMO_SCRIPT.title);
      await speak(meeting, lines(1, LINE.decideA), (board) => board.items.some((item) => item.kind === 'issue' && item.status === 'tentative'));
      const optionA = cardText(LINE.optionA);

      const page = await env.open(meeting, { name: '佐藤', view: 'map' });
      await visible(viewLabel(page, 'map'), 'the map');
      await page.getByRole('group', { name: 'ズーム' }).getByRole('button', { name: '全体を表示' }).click();
      await settled(card(page, '選択肢', optionA), 'the map camera');
      await card(page, '選択肢', optionA).click({ position: { x: 20, y: 12 } });
      const bar = page.getByRole('group', { name: '選択中のカード' });
      await bar.getByRole('button', { name: `「${optionA}」に追加` }).click();
      await visible(bar.getByRole('form', { name: `「${optionA}」に追加` }), 'the add form in the selection bar');
      await formFocused(page);
      await bar.getByRole('textbox', { name: '内容' }).fill('広告と時期が合う');
      await shoot(page, 'ux-map-add');
      await page.keyboard.press('Escape');

      await viewButton(page, 'focus').click();
      await visible(viewLabel(page, 'focus'), 'the focus view');
      const issue = cardText(LINE.issue1);
      await viewLabel(page, 'focus').getByRole('button', { name: `「${issue}」に追加` }).click();
      await visible(page.getByRole('form', { name: `「${issue}」に追加` }), 'the add form under the issue');
      await formFocused(page);
      await page.getByRole('form', { name: `「${issue}」に追加` }).getByRole('textbox', { name: '内容' }).fill('テスト状況を確認する');
      await shoot(page, 'ux-focus-add');
      await page.keyboard.press('Escape');

      await viewButton(page, 'outline').click();
      const block = issueBlock(page, issue);
      await block.getByRole('group', { name: '決定の確認' }).getByRole('button', { name: '確定' }).click();
      await visible(block.getByRole('button', { name: '決定を見直す' }), '決定を見直す on the decided issue');
      await visible(block.getByText('佐藤が確定'), 'the confirmation');
      await shoot(page, 'board-decided');

      // A board that a Slack huddle created.
      const huddle = await startHuddle({ name: DEMO_SCRIPT.title });
      await huddleSay(huddle, ...lines(1, 14));
      await boardWhere(huddle, 'the huddle lines digested', (board) => board.items.some((item) => item.kind === 'issue' && item.status === 'tentative'));
      byText(await snapshot(huddle), issue);
      const slackPage = await env.open(huddle, { name: '佐藤', view: 'map' });
      await visible(viewLabel(slackPage, 'map'), 'the Slack board');
      await slackPage.getByRole('group', { name: 'ズーム' }).getByRole('button', { name: '全体を表示' }).click();
      await settled(card(slackPage, '選択肢', optionA), 'the map camera');
      await shoot(slackPage, 'board-slack');
      await endHuddle(huddle);
    },
  },
];
