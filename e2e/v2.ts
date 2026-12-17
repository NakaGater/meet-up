/**
 * v2 features: V1 map, V2 decision flow, V3 replay, V4 presence, V5 summary + catch-up, V6 keys + deletion,
 * V7 keyboard + accessibility, V8 map add, V9 focus add, V10 reopen a decision, V11 transcript follows.
 */
import { DEMO_SCRIPT } from '../src/local/demo-script.js';
import { absent, check, equal, eventually, http, visible } from './harness.js';
import type { Locator, Page } from './harness.js';
import {
  BASE, LINE, authHeader, boardWhere, byText, card, cardOf, cardText, decisionMade, detectedMeeting, issueBlock, issueFrame, lines, live, op, parseBoardUrl, sim,
  settled, snapshot, speak, viewButton, viewLabel, type Scenario,
} from './world.js';


/** The editor takes the focus a moment after it appears; keys pressed before that would go to the card behind it. */
async function focusInEditor(page: Page): Promise<void> {
  await eventually('the focus to move into the editor', () => page.evaluate(() => Boolean(document.activeElement?.closest('form'))), (inside) => inside === true);
}

const TITLE = DEMO_SCRIPT.title;
const ISSUE1 = cardText(LINE.issue1);
const TOPIC1 = 'リリース時期';
const ISSUE2 = cardText(LINE.issue2);
const refusal = (status: number): boolean => [401, 403, 404].includes(status);

/** A point of the map canvas where nothing but the background is (for placing a sticky note). */
async function emptyPoint(page: Page): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(() => {
    const canvas = document.querySelector('[role="region"][aria-label="マップ"]') as HTMLElement;
    const box = canvas.getBoundingClientRect();
    for (let y = box.top + 60; y < box.bottom - 60; y += 25) {
      for (let x = box.left + 90; x < box.right - 260; x += 25) {
        const hit = document.elementFromPoint(x, y);
        if (hit && !hit.closest('article, button, [role="button"], [role="toolbar"], [role="group"], [role="dialog"], header, h1, h2, h3, ul, [data-id]')) return { x, y };
      }
    }
    return null;
  });
  check(point, 'the map has an empty spot for a sticky note');
  return point;
}

/** Centre of the card's own text (clear of its buttons), as a drag / click point. */
async function textPoint(locator: Locator, text: string): Promise<{ x: number; y: number }> {
  const box = await settled(locator.getByText(text, { exact: true }), `the text of "${text}"`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Map set up for steady geometry: live follow off, the whole board in view. */
async function steadyMap(page: Page): Promise<void> {
  await visible(viewLabel(page, 'map'), 'the map');
  const follow = page.getByRole('button', { name: 'ライブ追従' });
  await visible(follow, 'the live-follow toggle');
  if ((await follow.getAttribute('aria-pressed')) === 'true') await follow.click();
  await page.getByRole('group', { name: 'ズーム' }).getByRole('button', { name: '全体を表示' }).click();
}

/** Position of `moved` relative to `anchor`, in card widths (independent of zoom and camera). */
async function relative(moved: Locator, anchor: Locator): Promise<{ dx: number; dy: number }> {
  const [m, a] = [await settled(moved, 'the moved card'), await settled(anchor, 'the anchor card')];
  return { dx: (m.x - a.x) / a.width, dy: (m.y - a.y) / a.width };
}
const near = (a: { dx: number; dy: number }, b: { dx: number; dy: number }): boolean => Math.abs(a.dx - b.dx) < 0.05 && Math.abs(a.dy - b.dy) < 0.05;

/** Interactive elements without an accessible name, as the browser computes them (the ARIA snapshot omits the quotes then). */
export async function unnamedInteractive(page: Page): Promise<string[]> {
  const snapshotText: string = await page.locator('body').ariaSnapshot();
  const roles = 'button|link|textbox|checkbox|combobox|slider|tab|menuitem|radio|switch|spinbutton|searchbox|option';
  const bare = new RegExp(`^\\s*- (?:${roles})(?: \\[[^\\]]*\\])*(?::|$)`);
  return snapshotText.split('\n').filter((line) => bare.test(line));
}

async function activeLabel(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    const labelled = (el as HTMLInputElement | null)?.labels?.[0]?.textContent?.trim();
    return el ? (el.getAttribute('aria-label') ?? (labelled || (el.textContent ?? '').trim())) : '';
  });
}

/** Presses Tab until the focused element is labelled `label` (fails after `max` presses). */
async function tabTo(page: Page, label: string | RegExp, max = 300): Promise<void> {
  const matches = (value: string): boolean => (typeof label === 'string' ? value === label : label.test(value));
  for (let presses = 0; presses < max; presses++) {
    if (matches(await activeLabel(page))) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`keyboard: Tab never reached "${String(label)}" in ${max} presses (focus is on "${await activeLabel(page)}")`);
}

export const v2: Scenario[] = [
  {
    id: 'V1',
    title: 'map: drag a card (persists, shared), add a note, connect with 対立, delete the link, undo / redo',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 11), cardOf(11));
      const a = await env.open(meeting, { name: '佐藤', view: 'map' });
      const b = await env.open(meeting, { name: '鈴木', view: 'map' });
      for (const page of [a, b]) await steadyMap(page);
      const textA = cardText(LINE.optionA);
      const textB = cardText(LINE.optionB);
      const factText = cardText(LINE.fact);
      const fact = (page: Page): Locator => card(page, '前提・事実', factText);
      const optionA = (page: Page): Locator => card(page, '選択肢', textA);
      const optionB = (page: Page): Locator => card(page, '選択肢', textB);

      // 1. Drag a card: it is pinned where it was dropped.
      const before = await settled(fact(a), 'the fact card');
      const from = await textPoint(fact(a), factText);
      equal(byText(await snapshot(meeting), factText).pos, null, 'the fact card starts in auto-layout');
      await a.mouse.move(from.x, from.y);
      await a.mouse.down();
      await a.mouse.move(from.x + 30, from.y + 20, { steps: 5 });
      await a.mouse.move(from.x + 90, from.y + 60, { steps: 5 });
      await a.mouse.up();
      const pinned = await eventually('the dragged card is pinned on the server', async () => byText(await snapshot(meeting), factText).pos, (pos) => pos !== null);
      check(pinned && Number.isFinite(pinned.x) && Number.isFinite(pinned.y), 'the pinned position is a coordinate');
      const after = await settled(fact(a), 'the dropped card');
      check(Math.abs(after.x - before.x - 90) < 3 && Math.abs(after.y - before.y - 60) < 3, `the card followed the pointer (moved ${after.x - before.x}, ${after.y - before.y})`);
      const placed = await relative(fact(a), optionA(a));

      // ... and it is where it was dropped after a reload, and in the other browser.
      await a.reload();
      await steadyMap(a);
      await visible(fact(a).getByText('位置固定'), 'the card is marked as pinned after the reload');
      check(near(await relative(fact(a), optionA(a)), placed), 'the position survives a reload');
      await visible(fact(b).getByText('位置固定'), 'the other browser sees the card pinned');
      check(near(await relative(fact(b), optionA(b)), placed), 'the other browser shows the card at the same place');

      // 2. Un-pin through the selection bar.
      await fact(a).click({ position: { x: 20, y: 12 } });
      const bar = a.getByRole('group', { name: '選択中のカード' });
      await visible(bar, 'the selection bar');
      await bar.getByRole('button', { name: '自動配置に戻す' }).click().catch(async () => {
        // A single card's bar lives in its toolbar (「自動配置に戻す」 there).
        await a.getByRole('toolbar', { name: 'カードの操作' }).getByRole('button', { name: '自動配置に戻す' }).click();
      });
      await eventually('the card is back in auto-layout', async () => byText(await snapshot(meeting), factText).pos, (pos) => pos === null);

      // 3. Add a note with the note tool.
      await a.getByRole('toolbar', { name: 'マップの道具' }).getByRole('button', { name: '付箋' }).click();
      const spot = await emptyPoint(a);
      await a.mouse.click(spot.x, spot.y);
      const noteForm = a.getByRole('form', { name: 'メモを編集' });
      await visible(noteForm, 'the note editor opens on the new note');
      await noteForm.getByRole('textbox', { name: '内容' }).fill('次回までに価格を確認');
      await noteForm.getByRole('button', { name: '保存' }).click();
      await visible(card(a, 'メモ', '次回までに価格を確認'), 'the note on the map');
      await visible(card(b, 'メモ', '次回までに価格を確認'), 'the note in the other browser');
      const note = byText(await snapshot(meeting), '次回までに価格を確認');
      equal([note.kind, note.origin], ['note', 'human'], 'the note is a human sticky note');
      check(note.pos !== null, 'the note stays where it was placed');

      // 4. Connect option A and B with 対立.
      // (The connector tool starts from the selected card, so select option A first, then choose its partner.)
      const pa = await textPoint(optionA(a), textA);
      await a.mouse.click(pa.x, pa.y);
      await a.getByRole('toolbar', { name: 'マップの道具' }).getByRole('button', { name: '線' }).click();
      const pb = await textPoint(optionB(a), textB);
      await a.mouse.click(pb.x, pb.y);
      const picker = a.getByRole('dialog', { name: '関係の種類' });
      await visible(picker, 'the relation picker');
      await picker.getByRole('button', { name: /^対立/ }).click();
      const edgeName = `対立：${textA} ⇄ ${textB}`;
      const edge = (page: Page): Locator => page.getByRole('button', { name: edgeName, exact: true });
      await visible(edge(a), 'the 対立 line on the map');
      await visible(edge(b), 'the 対立 line in the other browser');
      equal(live(await snapshot(meeting), 'link').filter((link) => link.linkType === 'opposes').length, 1, 'one 対立 relation is stored');

      // 5. Delete the link.
      await edge(a).focus();
      await a.keyboard.press('Enter');
      const details = a.getByRole('dialog', { name: '関係' });
      await visible(details, 'the relation details');
      await details.getByRole('button', { name: 'この関係を外す' }).click();
      await absent(edge(a), 'the removed line on the map');
      await absent(edge(b), 'the removed line in the other browser');
      equal(live(await snapshot(meeting), 'link').filter((link) => link.linkType === 'opposes').length, 0, 'the 対立 relation is no longer stored');

      // 6. Undo brings it back, redo removes it again.
      const tools = a.getByRole('toolbar', { name: 'マップの道具' });
      await tools.getByRole('button', { name: '元に戻す' }).click();
      await visible(edge(a), 'the line after undo');
      await visible(edge(b), 'the line after undo, in the other browser');
      await tools.getByRole('button', { name: 'やり直す' }).click();
      await absent(edge(a), 'the line after redo');
      await absent(edge(b), 'the line after redo, in the other browser');
    },
  },
  {
    id: 'V2',
    title: 'decision flow: confirm a tentative decision (the AI cannot revert it), reject another one, reject an option with a reason',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.decideBoth), (board) => live(board, 'issue').filter((i) => i.status === 'tentative').length === 2);
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const first = issueBlock(page, ISSUE1);
      const second = issueBlock(page, ISSUE2);

      // Confirm.
      await first.getByRole('group', { name: '決定の確認' }).getByRole('button', { name: '確定' }).click();
      await visible(first.getByText('佐藤が確定'), 'the decision names who confirmed it');
      await absent(first.getByRole('group', { name: '決定の確認' }), 'the confirm question');
      const decided = byText(await snapshot(meeting), ISSUE1);
      equal([decided.status, decided.confirmedBy, decided.chosen.length], ['decided', '佐藤', 1], 'the issue is decided, with the chosen option');

      // The AI argues for a different outcome; the confirmed decision stays and gets a reconsider suggestion.
      await sim.say(meeting.blockId, ...lines(26, 31));
      await boardWhere(meeting, 'the AI digested the reversal lines and a later one', (board) => cardOf(31)(board) && byText(board, ISSUE1).reconsider !== '');
      const kept = byText(await snapshot(meeting), ISSUE1);
      equal([kept.status, kept.chosen, kept.confirmedBy], ['decided', decided.chosen, '佐藤'], 'the AI did not change the confirmed decision');
      await visible(first.getByRole('note').getByText('再検討の提案：'), 'the reconsider suggestion is shown');
      await first.getByRole('button', { name: '提案を閉じる' }).click();
      await absent(first.getByRole('note'), 'the dismissed suggestion');
      equal(byText(await snapshot(meeting), ISSUE1).status, 'decided', 'dismissing the suggestion keeps the decision');

      // Reject the other tentative decision (「まだ」).
      const pending = byText(await snapshot(meeting), ISSUE2);
      equal(pending.status, 'tentative', 'the second issue is tentative');
      await second.getByRole('group', { name: '決定の確認' }).getByRole('button', { name: 'まだ' }).click();
      await absent(second.getByRole('group', { name: '決定の確認' }), 'the confirm question of the rejected decision');
      const rejected = byText(await snapshot(meeting), ISSUE2);
      equal([rejected.status, rejected.chosen], ['converging', []], 'a rejected decision goes back to converging without a chosen option');
      check(rejected.rejectedEvidence.length > 0, 'the evidence of the rejected decision is remembered for the AI');
      await visible(second.getByText('収束中', { exact: true }).first(), 'the issue reads 収束中');

      // A low-confidence card is confirmed with 「合っている」.
      const concern = card(page, '懸念・反対', cardText(LINE.conMail));
      await visible(concern, 'the unsure concern');
      await concern.getByRole('group', { name: '内容の確認' }).getByRole('button', { name: '合っている' }).click();
      await absent(concern.getByRole('group', { name: '内容の確認' }), 'the content check');
      equal(byText(await snapshot(meeting), cardText(LINE.conMail)).confidence, 'high', 'a confirmed card is no longer unsure');
      // Reject an option, giving the reason.
      const mailText = cardText(18);
      const mail = card(page, '選択肢', mailText);
      await mail.click();
      await mail.getByRole('button', { name: '編集', exact: true }).click();
      const form = page.getByRole('form', { name: '選択肢を編集' });
      await form.getByRole('combobox', { name: '状態' }).selectOption({ label: '不採用' });
      await form.getByRole('textbox', { name: '不採用・撤回の理由' }).fill('配信停止が増えるため');
      await form.getByRole('button', { name: '保存' }).click();
      await visible(card(page, '選択肢', mailText).getByText('理由：配信停止が増えるため'), 'the reason is shown on the option');
      await visible(card(page, '選択肢', mailText).getByText('不採用'), 'the option is sealed 不採用');
      const option = byText(await snapshot(meeting), mailText);
      equal([option.status, option.rejectedReason], ['rejected', '配信停止が増えるため'], 'status and reason are stored');

    },
  },
  {
    id: 'V3',
    title: 'replay: scrub the timeline back and return to live; clear history shows the notice and keeps the board',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      // Staged, so that the history holds several changes.
      await speak(meeting, lines(1, 3), cardOf(LINE.issue1));
      await speak(meeting, lines(4, 8), cardOf(8));
      await speak(meeting, lines(9, 14), decisionMade);
      await speak(meeting, lines(15), cardOf(15));
      const page = await env.open(meeting, { name: '佐藤', view: 'map' });
      await visible(issueFrame(page, ISSUE1), 'the issue frame');
      const tools = page.getByRole('toolbar', { name: 'マップの道具' });
      await visible(tools.getByRole('button', { name: '付箋' }), 'the note tool while live');

      await page.getByRole('contentinfo', { name: 'タイムライン' }).getByRole('button', { name: 'タイムライン', exact: true }).click();
      const slider = page.getByRole('slider', { name: /^会議の時間/ });
      await visible(slider, 'the timeline slider');
      const last = Number(await slider.getAttribute('aria-valuemax'));
      check(last >= 2, `the history holds several changes (${last + 1})`);
      equal(await slider.getAttribute('aria-valuenow'), String(last), 'the playhead is at the live end');

      // Back to the beginning: an early board, read-only.
      await slider.focus();
      await page.keyboard.press('Home');
      await visible(page.getByText('過去の時点を表示中'), 'the replay banner');
      equal(await slider.getAttribute('aria-valuenow'), '0', 'the playhead is at the first change');
      equal(await page.getByRole('group', { name: '決定の確認' }).count(), 0, 'the early board has no decision yet');
      equal(await page.getByRole('article', { name: /^選択肢：/ }).count(), 0, 'the early board has no options yet');
      equal(await tools.getByRole('button', { name: '付箋' }).count(), 0, 'no editing tools while replaying the past');
      await visible(page.getByRole('contentinfo').getByRole('button', { name: 'ライブに戻る' }), 'the way back to live');

      // Step forward a few changes: the board grows.
      for (let step = 0; step < last - 1; step++) await page.keyboard.press('ArrowRight');
      await visible(page.getByRole('article', { name: /^選択肢：/ }).first(), 'options appear when scrubbing forward');
      await visible(page.getByText('過去の時点を表示中'), 'still replaying');

      // Jump to the tentative decision through its mark, then back to live with the button.
      await page.getByRole('button', { name: /仮決定：/ }).first().click();
      await visible(issueFrame(page, ISSUE1).getByText('仮決定').first(), 'the board at the moment of the tentative decision');
      await page.getByRole('contentinfo').getByRole('button', { name: 'ライブに戻る' }).click();
      await absent(page.getByText('過去の時点を表示中'), 'the replay banner');
      await visible(tools.getByRole('button', { name: '付箋' }), 'the editing tools are back');
      equal(await slider.getAttribute('aria-valuenow'), String(last), 'the playhead is live again');
      // End key does the same.
      await slider.focus();
      await page.keyboard.press('Home');
      await visible(page.getByText('過去の時点を表示中'), 'replaying again');
      await page.keyboard.press('End');
      await absent(page.getByText('過去の時点を表示中'), 'the End key returns to live');

      // Clear the history: notice, and the board stays.
      const cards = live(await snapshot(meeting)).length;
      await page.getByRole('button', { name: '共有' }).click();
      const share = page.getByRole('dialog', { name: '共有' });
      const danger = share.getByRole('region', { name: '危険な操作' });
      await danger.getByRole('button', { name: '履歴を消去' }).click();
      const confirm = danger.getByRole('group', { name: '履歴の消去の確認' });
      await confirm.getByRole('button', { name: 'やめる' }).click();
      equal(await confirm.count(), 0, 'cancelling closes the confirmation');
      equal((await snapshot(meeting)).meeting.historyClearedAt, '', 'nothing was cleared yet');
      await danger.getByRole('button', { name: '履歴を消去' }).click();
      await confirm.getByRole('button', { name: '消去する' }).click();
      await visible(page.getByText('履歴を消去しました'), 'the confirmation toast');
      await share.getByRole('button', { name: '閉じる' }).click();
      await visible(page.getByRole('list', { name: '履歴についての注記' }).getByText(/履歴は .* に消去されました/), 'the timeline says the history was cleared');
      check((await snapshot(meeting)).meeting.historyClearedAt !== '', 'the server records when it was cleared');
      equal(live(await snapshot(meeting)).length, cards, 'the board is untouched');
      await visible(issueFrame(page, ISSUE1), 'the board is still shown');
      const events = await http('GET', `${BASE}/api/meetings/${meeting.meetingId}/events`, undefined, authHeader(meeting.key));
      equal(events.body.events.length, 0, 'the stored history is gone');
    },
  },
  {
    id: 'V4',
    title: 'presence: participants see each other by name; a hostile display name is rendered as text and no dialog fires',
    async run(env) {
      const hostile = '<img src=x onerror=alert(1)>';
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.decideA), decisionMade);
      const a = await env.open(meeting, { name: '佐藤', view: 'map' });
      const b = await env.open(meeting, { name: hostile, view: 'map' });
      await visible(a.getByTitle(hostile, { exact: true }), 'the hostile name shows up as an avatar, as text');
      await visible(b.getByTitle('佐藤', { exact: true }), 'the first participant shows up for the hostile one');

      // The hostile participant selects a card (shown to others) and confirms the decision (their name is stored and shown).
      await steadyMap(b);
      await steadyMap(a);
      const target = card(b, '選択肢', cardText(LINE.optionA));
      await target.click({ position: { x: 30, y: 12 } });
      await visible(a.getByText(`${hostile}が選択中`), 'the selection of the hostile peer is labelled with its name, as text');
      await issueFrame(b, ISSUE1).getByRole('group', { name: '決定の確認' }).getByRole('button', { name: '確定' }).click();
      await visible(a.getByText(`${hostile}が確定`), 'the confirmer\'s name is shown as text on the other board');
      equal(byText(await snapshot(meeting), ISSUE1).confirmedBy, hostile, 'the name is stored verbatim');

      for (const page of [a, b]) {
        equal(await page.locator('img[src="x"]').count(), 0, 'no element was injected through the name');
        equal(await page.locator('[onerror]').count(), 0, 'no event handler attribute was injected');
      }
      // Give a late alert a chance to fire: a round trip through the server after all of the above.
      await sim.say(meeting.blockId, ...lines(LINE.action1));
      await visible(card(a, 'アクション', cardText(LINE.action1)), 'the board still updates');
      // (Dialogs, console errors and page errors fail the scenario in Env.)
    },
  },
  {
    id: 'V5',
    title: 'summary editing (lock / 「AI に任せる」) and the catch-up panel content',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.open2), cardOf(LINE.open2));
      const a = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const b = await env.open(meeting, { name: '鈴木', view: 'outline' });
      const summaryOf = (page: Page): Locator => page.getByRole('group', { name: '全体の要約' });
      const aiSummary = (await snapshot(meeting)).meeting.summary;
      check(aiSummary !== '', 'the AI wrote a summary');
      await visible(summaryOf(a).getByText(aiSummary), 'the AI summary is shown');

      // Edit: a human summary is shown to everybody and locks against the AI.
      await summaryOf(a).getByRole('button', { name: '要約を編集' }).click();
      const form = a.getByRole('form', { name: '要約の編集' });
      await form.getByRole('textbox', { name: '要約' }).fill('リリースはA案で進め、告知はメールとアプリの両方で行う。');
      await form.getByRole('button', { name: '保存' }).click();
      await eventually('focus is back on the summary edit button', () => activeLabel(a), (label) => label === '要約を編集');
      for (const page of [a, b]) {
        await visible(summaryOf(page).getByText('リリースはA案で進め、告知はメールとアプリの両方で行う。'), 'the edited summary');
        await visible(summaryOf(page).getByText('人が編集した要約です。AI は書き換えません'), 'the lock note');
      }
      // The AI keeps going but leaves the summary alone.
      await sim.say(meeting.blockId, ...lines(26, 28));
      await boardWhere(meeting, 'more lines digested', cardOf(28));
      const locked = (await snapshot(meeting)).meeting;
      equal([locked.summaryLocked, locked.summary], [true, 'リリースはA案で進め、告知はメールとアプリの両方で行う。'], 'the AI did not overwrite the human summary');
      // 「AI に任せる」 hands it back: the next pass rewrites it.
      await summaryOf(a).getByRole('button', { name: 'AI に任せる' }).click();
      await absent(summaryOf(b).getByText('人が編集した要約です。AI は書き換えません'), 'the lock note after handing back');
      await sim.say(meeting.blockId, ...lines(32, 33));
      await boardWhere(meeting, 'the AI rewrote the summary', (board) => !board.meeting.summaryLocked && board.meeting.summary !== locked.summary);
      await visible(summaryOf(b).getByText((await snapshot(meeting)).meeting.summary), 'the AI summary is shown again');

      // Cancel leaves it alone.
      await summaryOf(a).getByRole('button', { name: '要約を編集' }).click();
      await a.getByRole('form', { name: '要約の編集' }).getByRole('textbox', { name: '要約' }).fill('捨てる');
      await a.getByRole('form', { name: '要約の編集' }).getByRole('button', { name: 'キャンセル' }).click();
      equal((await snapshot(meeting)).meeting.summaryLocked, false, 'cancelling does not lock the summary');

      // Catch-up: confirm one decision so that all sections have content.
      await issueBlock(a, ISSUE1).getByRole('group', { name: '決定の確認' }).getByRole('button', { name: '確定' }).click();
      await boardWhere(meeting, 'the decision is confirmed', (board) => byText(board, ISSUE1).status === 'decided');
      await a.getByRole('button', { name: 'ここまでの要点' }).click();
      const panel = a.getByRole('tabpanel', { name: 'ここまでの要点' });
      const state = (await snapshot(meeting)).meeting;
      const region = (name: string): Locator => panel.getByRole('region', { name, exact: true });
      await visible(region('いまの議題').getByText('サポート体制'), 'the current topic');
      await visible(region('全体の要約').getByText(state.summary), 'the summary');
      await visible(region('決定したこと').getByRole('button', { name: new RegExp(ISSUE1.slice(0, 12)) }), 'the confirmed decision');
      await visible(region('仮決定').getByRole('button', { name: new RegExp(ISSUE2.slice(0, 10)) }), 'the tentative decision');
      await visible(region('未決の問い').getByRole('button', { name: new RegExp(cardText(LINE.open2)) }), 'the open question');
      await visible(region('アクション').getByRole('button', { name: new RegExp(cardText(LINE.action1).slice(0, 12)) }), 'the action item');
      check(state.nextUp !== '', 'the AI suggests what to settle next');
      await visible(region('次に決めるべきこと').getByText(state.nextUp), 'what to decide next');
      // An entry takes you to its card.
      await region('未決の問い').getByRole('button', { name: new RegExp(cardText(LINE.open2)) }).click();
      await visible(card(a, '未決', cardText(LINE.open2)).getByRole('toolbar', { name: 'カードの操作' }), 'the card of the entry is selected');
    },
  },
  {
    id: 'V6',
    title: 'keys and deletion: re-issuing the link ends the old one (Notion updated); deleting the meeting shows "gone" and the API answers 404',
    async run(env) {
      env.allowConsole(/status of (401|403|404)/);
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 8), cardOf(8));
      const a = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const b = await env.open(meeting, { name: '鈴木', view: 'outline' });
      await visible(a.getByTitle('鈴木', { exact: true }), 'both are connected');

      // Re-issue the link.
      await a.getByRole('button', { name: '共有' }).click();
      const share = a.getByRole('dialog', { name: '共有' });
      await share.getByRole('button', { name: 'リンクを再発行' }).click();
      const confirm = share.getByRole('group', { name: 'リンクの再発行の確認' });
      await confirm.getByRole('button', { name: 'やめる' }).click();
      equal((await snapshot(meeting)).meeting.id, meeting.meetingId, 'cancelling keeps the old link working');
      await share.getByRole('button', { name: 'リンクを再発行' }).click();
      await confirm.getByRole('button', { name: '再発行する' }).click();

      const links = await eventually('the Notion callout carries the new link', () => sim.boardLinks(meeting.pageId), (found) => found.length === 1 && found[0]!.url !== meeting.url);
      const fresh = { ...meeting, ...parseBoardUrl((links[0] as { url: string }).url), url: (links[0] as { url: string }).url };
      check(fresh.key !== meeting.key, 'a new key was made');
      await eventually('the re-issuing browser moved to the new link', async () => a.url(), (url) => url.includes(fresh.key));
      // (The new link has no view in it: the device default applies.)
      await viewButton(a, 'outline').click();
      await visible(issueBlock(a, ISSUE1), 'the re-issuing browser still shows the board');
      // Old link: API refuses, the other browser is cut off, and a new visitor learns nothing.
      const old = await http('GET', `${BASE}/api/meetings/${meeting.meetingId}`, undefined, authHeader(meeting.key));
      check(refusal(old.status), `the old key is refused (got ${old.status})`);
      await visible(b.getByRole('heading', { name: '会議が見つかりません' }), 'the browser on the old link is told the meeting was not found');
      const stranger = await env.open(meeting, { name: '侵入者', board: false });
      await visible(stranger.getByRole('heading', { name: '会議が見つかりません' }), 'the old link leads nowhere');
      // New link works for a fresh browser, live.
      const joiner = await env.open(fresh, { name: '高橋', view: 'outline' });
      await visible(issueBlock(joiner, ISSUE1), 'the new link opens the board');
      await sim.say(fresh.blockId, ...lines(9));
      await visible(card(joiner, '前提・事実', cardText(LINE.fact)), 'the board is live on the new link');
      equal((await snapshot(fresh)).meeting.title, TITLE, 'the new key reads the meeting through the API');

      // Delete the meeting.
      await a.getByRole('button', { name: '共有' }).click();
      const danger = a.getByRole('dialog', { name: '共有' }).getByRole('region', { name: '危険な操作' });
      const deleteButton = danger.getByRole('button', { name: '完全に削除する' });
      await visible(deleteButton, 'the delete button');
      equal(await deleteButton.isDisabled(), true, 'deleting is disabled until the title is typed');
      await danger.getByLabel(/確認のため/).fill('違う名前');
      equal(await deleteButton.isDisabled(), true, 'a different title does not enable it');
      await danger.getByLabel(/確認のため/).fill(TITLE);
      await deleteButton.click();
      await visible(a.getByRole('heading', { name: '会議データを削除しました' }), 'the page says the data is gone');
      await eventually('the Notion callout is removed', () => sim.boardLinks(meeting.pageId), (found) => found.length === 0);
      for (const key of [fresh.key, meeting.key]) {
        const gone = await http('GET', `${BASE}/api/meetings/${meeting.meetingId}`, undefined, authHeader(key));
        equal(gone.status, 404, 'the API answers 404 for a deleted meeting');
      }
      equal((await op(fresh, { op: 'add', kind: 'note', text: 'x' })).status, 404, 'writes are refused too');
      await visible(joiner.getByRole('heading', { name: /会議データを削除しました|会議が見つかりません/ }), 'the other participants lose the board too');
      // Detection must not bring the meeting back while its note is still recording.
      await sim.sweep();
      equal((await sim.boardLinks(meeting.pageId)).length, 0, 'the sweep does not re-create a deleted meeting');
    },
  },
  {
    id: 'V7',
    title: 'keyboard and accessibility: switch views and edit a card with the keyboard only; every interactive element has an accessible name',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.decideA), decisionMade);
      const page = await env.open(meeting, { board: false });

      // Join with the keyboard.
      await visible(page.getByRole('form', { name: '表示名の入力' }), 'the name form');
      await tabTo(page, '表示名', 5);
      await page.keyboard.type('佐藤');
      await page.keyboard.press('Enter');
      await visible(viewLabel(page, 'map'), 'the map is the default view');

      // Views by shortcut keys and through the focusable navigation buttons.
      await page.keyboard.press('f');
      await visible(viewLabel(page, 'focus'), 'F shows the focus view');
      await page.keyboard.press('o');
      await visible(viewLabel(page, 'outline'), 'O shows the outline');
      await page.keyboard.press('m');
      await visible(viewLabel(page, 'map'), 'M shows the map');
      await tabTo(page, 'フォーカス');
      await page.keyboard.press('Enter');
      await visible(viewLabel(page, 'focus'), 'Tab + Enter on the navigation button shows the focus view');
      await tabTo(page, 'アウトライン');
      await page.keyboard.press('Space');
      await visible(viewLabel(page, 'outline'), 'Tab + Space shows the outline');
      equal(await viewButton(page, 'outline').getAttribute('aria-current'), 'page', 'the active view is exposed to assistive technology');

      // Edit a card with the keyboard only.
      const riskText = cardText(LINE.risk);
      await page.keyboard.press('Tab');
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await tabTo(page, `リスク：${riskText}`);
      await page.keyboard.press('Enter');
      await tabTo(page, '編集');
      await page.keyboard.press('Enter');
      await visible(page.getByRole('form', { name: 'リスクを編集' }), 'the editor opens');
      equal(await page.evaluate(() => (document.activeElement as HTMLTextAreaElement).value), riskText, 'the editor has the focus on the card text');
      await page.keyboard.press('Control+A');
      await page.keyboard.type('キーボードだけで直したリスク');
      await tabTo(page, '保存');
      await page.keyboard.press('Enter');
      await visible(card(page, 'リスク', 'キーボードだけで直したリスク'), 'the keyboard edit is shown');
      equal(await activeLabel(page), 'リスク：キーボードだけで直したリスク', 'after saving, the focus is back on the card');
      equal(byText(await snapshot(meeting), 'キーボードだけで直したリスク').kind, 'risk', 'and stored');
      // Escape closes an editor without saving, and the focus stays on the card.
      await page.keyboard.press('Enter');
      await tabTo(page, '編集');
      await page.keyboard.press('Enter');
      await visible(page.getByRole('form', { name: 'リスクを編集' }), 'the editor opens again');
      await focusInEditor(page);
      await page.keyboard.press('Control+A');
      await page.keyboard.type('保存しない');
      await page.keyboard.press('Escape');
      await absent(page.getByRole('form', { name: 'リスクを編集' }), 'the editor after Escape');
      await visible(card(page, 'リスク', 'キーボードだけで直したリスク'), 'Escape did not save');
      equal(await activeLabel(page), 'リスク：キーボードだけで直したリスク', 'after Escape, the focus is back on the card');

      // Map: select a card with the keyboard, zoom and toggle follow with keys.
      await page.keyboard.press('m');
      await visible(viewLabel(page, 'map'), 'back on the map');
      await tabTo(page, `選択肢：${cardText(LINE.optionA)}`);
      await page.keyboard.press('Enter');
      await visible(page.getByRole('form', { name: '選択肢を編集' }), 'Enter on a map card opens its editor');
      await focusInEditor(page);
      await page.keyboard.press('Escape');
      await absent(page.getByRole('form', { name: '選択肢を編集' }), 'the editor after Escape');
      equal(await activeLabel(page), `選択肢：${cardText(LINE.optionA)}`, 'the focus returns to the map card');
      await visible(page.getByRole('group', { name: '選択中のカード' }), 'the card stays selected');
      await page.keyboard.press('Escape');
      await absent(page.getByRole('group', { name: '選択中のカード' }), 'Escape clears the selection');
      const zoom = page.getByRole('group', { name: 'ズーム' }).getByRole('button', { name: /^表示倍率/ });
      const level = await zoom.getAttribute('aria-label');
      await page.keyboard.press('0');
      await eventually('the 0 key resets the zoom to 100%', async () => zoom.getAttribute('aria-label'), (label) => label === '表示倍率 100%（押すと 100%）' && label !== level);

      // Accessible names: the three views, with the panel and the dialogs of the shell.
      const probe = async (what: string): Promise<void> => {
        const bare = await unnamedInteractive(page);
        equal(bare, [], `every interactive element has an accessible name (${what})`);
      };
      for (const view of ['map', 'focus', 'outline'] as const) {
        await viewButton(page, view).click();
        await visible(viewLabel(page, view), `the ${view} view`);
        await probe(`${view} view`);
      }
      await page.keyboard.press('g');
      await visible(page.getByRole('tabpanel', { name: 'ここまでの要点' }), 'G opens the catch-up panel');
      await probe('catch-up panel');
      await page.getByRole('tab', { name: '文字起こし' }).click();
      await visible(page.getByRole('tabpanel', { name: '文字起こし' }).getByRole('listitem').first(), 'the transcript');
      await probe('transcript panel');
      await page.getByRole('button', { name: '共有' }).click();
      await visible(page.getByRole('dialog', { name: '共有' }), 'the share dialog');
      await probe('share dialog');
      await page.keyboard.press('Escape');
      // The check itself works: an unnamed button is found.
      await page.evaluate(() => document.body.append(document.createElement('button')));
      check((await unnamedInteractive(page)).length === 1, 'the probe flags an unnamed button (negative control)');
    },
  },
  {
    id: 'V8',
    title: 'map: ＋ 追加 in the selection bar adds a card under a selected option, issue or topic; the second participant sees it',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 11), cardOf(11));
      const a = await env.open(meeting, { name: '佐藤', view: 'map' });
      const b = await env.open(meeting, { name: '鈴木', view: 'map' });
      for (const page of [a, b]) await steadyMap(page);
      const bar = a.getByRole('group', { name: '選択中のカード' });
      const addTo = async (text: string, kind: string, body: string): Promise<void> => {
        await bar.getByRole('button', { name: `「${text}」に追加` }).click();
        const form = bar.getByRole('form', { name: `「${text}」に追加` });
        await visible(form, `the add form under 「${text}」`);
        await focusInEditor(a);
        await form.getByRole('combobox', { name: '種類' }).selectOption({ label: kind });
        await form.getByRole('textbox', { name: '内容' }).fill(body);
        await a.keyboard.press('Enter');
        await absent(a.getByRole('form'), 'the add form after saving');
      };

      // A card: a reason under an option.
      const textA = cardText(LINE.optionA);
      await card(a, '選択肢', textA).click({ position: { x: 20, y: 12 } });
      await addTo(textA, '懸念・反対', '追加の費用がかかる');
      for (const page of [a, b]) await visible(card(page, '懸念・反対', '追加の費用がかかる'), 'the new concern under option A');
      const added = byText(await snapshot(meeting), '追加の費用がかかる');
      equal([added.kind, added.parentId], ['con', byText(await snapshot(meeting), textA).id], 'it is stored under option A');
      await eventually('the new card is selected', async () => card(a, '懸念・反対', '追加の費用がかかる').getAttribute('data-selected'), (selected) => selected === 'true');

      // An issue frame.
      await a.getByRole('heading', { name: ISSUE1, exact: true }).click();
      await addTo(ISSUE1, 'パーキングロット', '価格改定は別の機会に');
      for (const page of [a, b]) await visible(card(page, 'パーキングロット', '価格改定は別の機会に'), 'the new parking-lot card under the issue');
      equal(byText(await snapshot(meeting), '価格改定は別の機会に').parentId, byText(await snapshot(meeting), ISSUE1).id, 'it is stored under the issue');

      // A topic frame.
      await a.getByRole('heading', { name: TOPIC1, exact: true }).click();
      await addTo(TOPIC1, 'メモ', '議事録は佐藤さんが書く');
      for (const page of [a, b]) await visible(card(page, 'メモ', '議事録は佐藤さんが書く'), 'the new note under the topic');
    },
  },
  {
    id: 'V9',
    title: 'focus: ＋ 追加 under the shown issue and under an option; the pencil hint 「…」を編集 opens the editor',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 11), cardOf(11));
      const a = await env.open(meeting, { name: '佐藤', view: 'focus' });
      const b = await env.open(meeting, { name: '鈴木', view: 'outline' });
      await visible(viewLabel(a, 'focus'), 'the focus view');
      const main = viewLabel(a, 'focus');
      const textA = cardText(LINE.optionA);

      // Under the shown issue.
      await main.getByRole('button', { name: `「${ISSUE1}」に追加` }).click();
      const issueForm = a.getByRole('form', { name: `「${ISSUE1}」に追加` });
      await visible(issueForm, 'the add form under the issue');
      await focusInEditor(a);
      await issueForm.getByRole('combobox', { name: '種類' }).selectOption({ label: 'リスク' });
      await issueForm.getByRole('textbox', { name: '内容' }).fill('在庫が足りなくなる');
      await a.keyboard.press('Enter');
      await absent(a.getByRole('form'), 'the add form after saving');
      await visible(card(a, 'リスク', '在庫が足りなくなる'), 'the new risk in the focus view');
      await visible(card(b, 'リスク', '在庫が足りなくなる'), 'the new risk for the second participant');

      // Under an option.
      await main.getByRole('button', { name: `「${textA}」に追加` }).click();
      const optionForm = a.getByRole('form', { name: `「${textA}」に追加` });
      await visible(optionForm, 'the add form under option A');
      await focusInEditor(a);
      await optionForm.getByRole('combobox', { name: '種類' }).selectOption({ label: '賛成の根拠' });
      await optionForm.getByRole('textbox', { name: '内容' }).fill('広告と時期が合う');
      await a.keyboard.press('Enter');
      await absent(a.getByRole('form'), 'the add form after saving');
      await visible(card(a, '賛成の根拠', '広告と時期が合う'), 'the new reason under option A');
      equal(byText(await snapshot(meeting), '広告と時期が合う').parentId, byText(await snapshot(meeting), textA).id, 'it is stored under option A');

      // The pencil on a card opens the editor.
      const proText = cardText(LINE.proA);
      await main.getByRole('button', { name: `「${proText}」を編集` }).click();
      const editor = a.getByRole('form', { name: '賛成の根拠を編集' });
      await visible(editor, 'the editor opened by the pencil');
      await focusInEditor(a);
      await editor.getByRole('textbox', { name: '内容' }).fill(`${proText}（確認済み）`);
      await editor.getByRole('button', { name: '保存' }).click();
      await visible(card(b, '賛成の根拠', `${proText}（確認済み）`), 'the edit reached the second participant');
    },
  },
  {
    id: 'V10',
    title: 'decision flow: after 確定, 決定を見直す puts the issue back to 収束中 for both participants',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.decideA), (board) => live(board, 'issue').some((issue) => issue.status === 'tentative'));
      const a = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const b = await env.open(meeting, { name: '鈴木', view: 'outline' });
      await issueBlock(a, ISSUE1).getByRole('group', { name: '決定の確認' }).getByRole('button', { name: '確定' }).click();
      await boardWhere(meeting, 'the decision is confirmed', (board) => byText(board, ISSUE1).status === 'decided');
      await visible(issueBlock(b, ISSUE1).getByText('佐藤が確定'), 'the other participant sees the confirmation');

      await issueBlock(a, ISSUE1).getByRole('button', { name: '決定を見直す' }).click();
      const reopened = await boardWhere(meeting, 'the issue is back in discussion', (board) => byText(board, ISSUE1).status === 'converging');
      equal(byText(reopened, ISSUE1).status, 'converging', 'the issue is converging again');
      for (const page of [a, b]) {
        await visible(issueBlock(page, ISSUE1).getByText('収束中', { exact: true }).first(), 'the issue reads 収束中');
        await absent(issueBlock(page, ISSUE1).getByRole('button', { name: '決定を見直す' }), '決定を見直す on a reopened issue');
      }
    },
  },
  {
    id: 'V11',
    title: 'transcript tab follows the meeting: a new line appears without pressing 更新',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 2), cardOf(2));
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      await page.getByRole('button', { name: '文字起こし' }).click();
      const panel = page.getByRole('tabpanel', { name: '文字起こし' });
      await visible(panel.getByText(lines(2)[0]!.text), 'the transcript so far');
      const fresh = lines(4)[0]!;
      await sim.say(meeting.blockId, fresh);
      // The client fetches when the board revision moves (at least 10 s after its last request): no 更新, no reload.
      await eventually('the new line in the open transcript', () => panel.getByText(fresh.text).count() as Promise<number>, (count) => count > 0, 25_000);
    },
  },
];

