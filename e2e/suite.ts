/**
 * End-to-end acceptance suite. Runs the whole system offline (local server = production router, app
 * and WebSocket lifecycle + in-memory stores + Notion simulator + rule-based summarizer) and drives
 * the real web board in Chromium.
 *
 *   node e2e/run.mjs            all scenarios
 *   node e2e/run.mjs G2 G4      only the named ones
 *
 * Scenarios are independent (each records its own simulated meeting) and map to the acceptance goals:
 *   G1 auto-detection  G2 realtime structuring  G3 sharing  G4 collaborative editing  G5 lifecycle
 *   G6 late transcript (Notion delivers the transcript only after the recording stopped)
 *   G7 chain recovery (a meeting whose poll chain died is brought back by the periodic sweep)
 * The result is also written to reports/e2e.json.
 * Screenshots for the user documentation are written to docs/assets/screenshots/.
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfig } from '../src/app/config.js';
import type { BoardSnapshot } from '../src/core/types.js';
import { RecordingLogger } from '../src/local/memory.js';
import { startLocalServer } from '../src/local/server.js';
import { NotionSimulator, absent, check, equal, eventually, http, launchChromium, pause, visible } from './harness.js';
import type { Browser, BrowserContext, Line, Locator, Page } from './harness.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(root, 'docs/assets/screenshots');
const FAILURES = path.join(root, 'reports/e2e');
const ADMIN_KEY = 'e2e-admin-key';
const script = JSON.parse(readFileSync(path.join(root, 'src/local/demo-script.json'), 'utf8')) as { title: string; lines: Line[] };
/** Lines `from`..`to` of the demo meeting (1-based, inclusive), as numbered in demo-script.json. */
const lines = (from: number, to: number): Line[] => script.lines.slice(from - 1, to);

const DESKTOP = { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 };
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

const SECTION = { summary: '全体サマリー', topics: '進捗', decisions: '決定事項', questions: '未決事項', actions: 'アクションアイテム' };
const LOCKED = '手動編集済み';

/* ---------- environment ---------- */

const log = new RecordingLogger();
const server = await startLocalServer({
  webRoot: path.join(root, 'dist/web'),
  // One scheduled second lasts 200 ms and every new line is summarized at once: the board follows within a blink.
  msPerSecond: 200,
  log,
  config: {
    adminKey: ADMIN_KEY,
    pollIntervalSeconds: 1,
    summarize: { minChars: 1, maxWaitSeconds: 0 },
    // Once the recording stopped, the meeting ends with the first poll that finds no new transcript.
    lifecycle: { ...defaultConfig().lifecycle, settleSeconds: 0 },
    // Real seconds (the clock is not scaled): a poll chain silent for 1 + 1 s counts as dead, and the
    // tick it stopped at may be run again 1 s after it was claimed (G7).
    chainStaleSeconds: 1,
    tickLeaseSeconds: 1,
  },
});
const base = server.url;
const sim = new NotionSimulator(base);
const browser: Browser = await launchChromium();
mkdirSync(SHOTS, { recursive: true });

interface Meeting {
  pageId: string;
  blockId: string;
  meetingId: string;
  key: string;
  /** The edit link. */
  url: string;
}

function parseBoardUrl(url: string): { meetingId: string; key: string } {
  const found = /^(.+)\/#\/m\/([^/]+)\/([^/]+)$/.exec(url);
  check(found, `board URL has the form <base>/#/m/<meetingId>/<key>: ${url}`);
  equal(found[1], base, 'board URL points at this server');
  return { meetingId: found[2] as string, key: found[3] as string };
}

/** Records a simulated Notion meeting and lets the app detect it through the signed webhook. */
async function detectedMeeting(title: string): Promise<Meeting> {
  const { pageId, blockId } = await sim.startRecording(title);
  equal((await sim.notify(pageId)).status, 200, 'signed webhook accepted');
  const links = await sim.boardLinks(pageId);
  equal(links.length, 1, 'one board link callout posted to the Notion page');
  const url = (links[0] as { editUrl: string }).editUrl;
  return { pageId, blockId, url, ...parseBoardUrl(url) };
}

async function snapshot(meeting: { meetingId: string; key: string }): Promise<BoardSnapshot> {
  const answer = await http('GET', `${base}/api/meetings/${meeting.meetingId}`, undefined, { authorization: `Bearer ${meeting.key}` });
  equal(answer.status, 200, 'snapshot readable');
  return answer.body as BoardSnapshot;
}

/** Speaks the lines and waits until the board has digested them. */
async function seed(meeting: Meeting, spoken: Line[], digested: (board: BoardSnapshot) => boolean): Promise<void> {
  await sim.say(meeting.blockId, ...spoken);
  await eventually('seed lines summarized', () => snapshot(meeting), digested);
}
const liveItems = (board: BoardSnapshot): number => board.items.filter((item) => !item.deleted).length;

/* ---------- page helpers (role / label / text locators only) ---------- */

const contexts: BrowserContext[] = [];
const pageErrors: string[] = [];

async function openBoard(url: string, options: { name?: string; device?: object } = {}): Promise<Page> {
  const context = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', colorScheme: 'light', ...(options.device ?? DESKTOP) });
  contexts.push(context);
  const page = await context.newPage();
  page.on('pageerror', (error: Error) => pageErrors.push(String(error)));
  await page.goto(url);
  if (options.name) {
    const form = page.getByRole('form', { name: '表示名の設定' });
    await form.getByLabel('表示名').fill(options.name);
    await form.getByRole('button', { name: '名前を保存' }).click();
    await visible(page.getByRole('button', { name: `表示名: ${options.name}` }), 'saved display name');
  }
  return page;
}

const section = (page: Page, name: string): Locator => page.getByRole('region', { name, exact: true });
const item = (page: Page, sectionName: string, text: string): Locator =>
  section(page, sectionName).getByRole('listitem').filter({ hasText: text });
const button = (scope: Locator, name: string): Locator => scope.getByRole('button', { name, exact: true });
const itemTexts = (page: Page, sectionName: string): Promise<string[]> =>
  section(page, sectionName)
    .getByRole('listitem')
    .evaluateAll((elements: Element[]) => elements.map((element) => element.getAttribute('aria-label')));

async function boardTexts(page: Page): Promise<Record<string, string[]>> {
  const texts: Record<string, string[]> = {};
  for (const name of [SECTION.topics, SECTION.decisions, SECTION.questions, SECTION.actions]) texts[name] = await itemTexts(page, name);
  return texts;
}

/** Waits until the "更新" highlights of earlier changes have faded, so a screenshot only marks what is new. */
const settled = (page: Page): Promise<void> => absent(page.getByText('更新', { exact: true }), 'change highlights');

async function shot(page: Page, file: string, fullPage = true): Promise<void> {
  await page.screenshot({ path: path.join(SHOTS, file), fullPage });
  console.log(`      screenshot docs/assets/screenshots/${file}`);
}

/** Edits an item through its form and saves. */
async function editItem(page: Page, row: Locator, fields: Record<string, string>): Promise<Locator> {
  await button(row, '編集').click();
  const form = page.getByRole('form', { name: /を編集$/ });
  for (const [label, value] of Object.entries(fields)) await form.getByLabel(label, { exact: true }).fill(value);
  return form;
}

/* ---------- scenarios ---------- */

async function g1(): Promise<void> {
  const event = (pageId: string): string => JSON.stringify({ type: 'page.content_updated', entity: { id: pageId, type: 'page' } });
  const post = (body: string, signature?: string) =>
    http('POST', `${base}/webhooks/notion`, body, signature === undefined ? {} : { 'x-notion-signature': signature });

  // A recording starts in Notion; nobody has told the app yet.
  const first = await sim.startRecording('週次定例（自動検知）');
  equal((await post(event(first.pageId))).status, 401, 'an event is rejected before the webhook was ever verified');
  equal(await sim.boardLinks(first.pageId), [], 'no meeting before the webhook');

  // Notion's signed webhook arrives: the meeting is created and its board link is posted into the page.
  const delivery = await sim.notify(first.pageId);
  equal([delivery.status, delivery.response], [200, { ok: true, result: 'page_changed' }], 'signed webhook accepted');
  const links = await sim.boardLinks(first.pageId);
  equal(links.map((link) => link.blockId), [first.blockId], 'exactly one board link posted, for the meeting block');
  const posted = links[0] as { editUrl: string; viewUrl: string };
  const meeting = parseBoardUrl(posted.editUrl);
  const board = await snapshot(meeting);
  equal([board.meeting.title, board.meeting.status, board.access], ['週次定例（自動検知）', 'live', 'edit'], 'the posted edit link opens the live board with edit access');
  // The view-only link of the same board is posted along with it.
  const viewing = parseBoardUrl(posted.viewUrl);
  equal(viewing.meetingId, meeting.meetingId, 'the posted view-only link points at the same meeting');
  check(viewing.key !== meeting.key, 'the view-only link carries its own key');
  equal((await snapshot(viewing)).access, 'view', 'the posted view-only link opens the board with view access');

  // Notion repeats webhooks freely (every content change): still one meeting.
  await sim.notify(first.pageId);
  await Promise.all([sim.notify(first.pageId), sim.notify(first.pageId), sim.notify(first.pageId)]);
  equal((await sim.boardLinks(first.pageId)).length, 1, 'repeated webhooks create no duplicate meeting');

  // Simultaneous first notifications of another meeting: still exactly one.
  const racing = await sim.startRecording('同時通知');
  await Promise.all([sim.notify(racing.pageId), sim.notify(racing.pageId), sim.notify(racing.pageId)]);
  equal((await sim.boardLinks(racing.pageId)).length, 1, 'concurrent webhooks create one meeting');

  // Forged webhooks are rejected and detect nothing.
  const second = await sim.startRecording('偽の通知');
  const body = event(second.pageId);
  const forged = `sha256=${createHmac('sha256', 'secret_guessed').update(body).digest('hex')}`;
  equal((await post(body)).status, 401, 'unsigned webhook rejected');
  equal((await post(body, forged)).status, 401, 'webhook signed with another secret rejected');
  equal((await post(body, delivery.signature)).status, 401, 'signature of another event rejected');
  equal((await post(body, 'sha256=')).status, 401, 'empty signature rejected');
  equal(await sim.boardLinks(second.pageId), [], 'rejected webhooks create no meeting');
  await sim.notify(second.pageId);
  equal((await sim.boardLinks(second.pageId)).length, 1, 'the genuine webhook for the same page is accepted');

  // The link posted to Notion opens the board in a browser.
  const page = await openBoard(posted.editUrl);
  await visible(page.getByRole('heading', { level: 1, name: '週次定例（自動検知）' }), 'board title');
  await visible(page.getByText('LIVE', { exact: true }), 'LIVE badge');
}

async function g2(): Promise<void> {
  const meeting = await detectedMeeting(script.title);
  const page = await openBoard(meeting.url, { name: '佐藤' });
  await visible(page.getByRole('heading', { level: 1, name: script.title }), 'meeting title');
  await visible(page.getByText('LIVE', { exact: true }), 'LIVE badge');
  await visible(page.getByText('接続中', { exact: true }), 'realtime connection');
  await visible(section(page, SECTION.summary).getByText('まだサマリーはありません'), 'empty summary');
  // Everything below must arrive without a reload: this marker would not survive one.
  await page.evaluate(() => Object.assign(window, { e2eLoadedOnce: true }));

  // The first topic is opened.
  await sim.say(meeting.blockId, ...lines(1, 2));
  const firstTopic = item(page, SECTION.topics, '前スプリントの振り返り');
  await visible(firstTopic.getByText('議論中', { exact: true }), 'first topic under discussion');
  await visible(section(page, SECTION.topics).getByText('0/1 完了'), 'progress 0/1');
  await visible(section(page, SECTION.summary).getByText('直近の議題は「前スプリントの振り返り」です。', { exact: false }), 'summary names the topic');

  // Discussion: two open questions, a decision, an action item with owner and due date.
  await sim.say(meeting.blockId, ...lines(3, 8));
  await visible(item(page, SECTION.questions, 'ステージング環境の増設は誰が判断できるか').getByText('未決', { exact: true }), 'open question 1');
  await visible(item(page, SECTION.questions, 'インフラ予算の枠が残っているか要確認です。'), 'open question 2');
  const daily = item(page, SECTION.decisions, 'デイリーでブロッカーを必ず共有することに決定で。');
  await visible(daily.getByText('トピック: 前スプリントの振り返り'), 'decision attached to its topic');
  const budget = item(page, SECTION.actions, 'インフラ予算は私が担当して');
  await visible(budget.getByText('担当: 高橋'), 'action item owner');
  await visible(budget.getByText('期限: 明日'), 'action item due');
  await visible(section(page, SECTION.summary).getByText('決定事項 1 件、未決事項 2 件、未完了のアクションアイテム 1 件。', { exact: false }), 'summary counts');

  // Topic change: progress advances.
  await sim.say(meeting.blockId, ...lines(9, 9));
  await visible(firstTopic.getByText('完了', { exact: true }), 'first topic done');
  await visible(item(page, SECTION.topics, '今スプリントのゴール').getByText('議論中', { exact: true }), 'second topic under discussion');
  await visible(section(page, SECTION.topics).getByText('1/2 完了'), 'progress 1/2');
  const bar = page.getByRole('progressbar', { name: '進捗率' });
  equal([await bar.getAttribute('value'), await bar.getAttribute('max')], ['1', '2'], 'progress bar 1 of 2');

  // More decisions; an open question gets resolved by the discussion.
  await sim.say(meeting.blockId, ...lines(10, 17));
  await visible(item(page, SECTION.decisions, '「定期購入を社内リリースできる状態にする」にしましょう'), 'sprint goal decision');
  await visible(item(page, SECTION.questions, '両方入れるのは厳しくないですか').getByText('解決済み', { exact: true }), 'question resolved');
  await visible(item(page, SECTION.actions, '定期購入の決済テストは私がやります').getByText('期限: 水曜'), 'second action item');

  // Third topic; the AI revises its own decision when the speaker corrects it.
  await sim.say(meeting.blockId, ...lines(18, 21));
  await visible(item(page, SECTION.decisions, '社内リリースは来週金曜15時に決定します'), 'release decision');
  await settled(page);
  await sim.say(meeting.blockId, ...lines(22, 24));
  await visible(item(page, SECTION.decisions, '社内リリースは来週金曜の16時に変更で決定です'), 'corrected release decision');
  await absent(item(page, SECTION.decisions, '来週金曜15時に決定します'), 'superseded decision text');
  await visible(section(page, SECTION.topics).getByText('2/3 完了'), 'progress 2/3');
  await visible(section(page, SECTION.summary).getByText('直近の議題は「リリース日程」です。決定事項 4 件、未決事項 3 件', { exact: false }), 'summary follows');
  equal((await itemTexts(page, SECTION.decisions)).length, 4, 'four decisions, none duplicated');

  equal(await page.evaluate(() => (window as unknown as { e2eLoadedOnce?: boolean }).e2eLoadedOnce), true, 'the page was never reloaded');
  await shot(page, 'board-live.png');

  // The same live board on a phone.
  const phone = await openBoard(meeting.url, { name: '鈴木', device: PHONE });
  await visible(item(phone, SECTION.decisions, '16時に変更で決定です'), 'board on a phone');
  await visible(phone.getByText('接続中', { exact: true }), 'phone connected');
  await settled(phone);
  await shot(phone, 'board-mobile.png', false);

  // The raw transcript is one click away.
  await button(section(page, '文字起こし'), '文字起こしを表示').click();
  await eventually('transcript lines', () => section(page, '文字起こし').getByRole('listitem').count() as Promise<number>, (n) => n === 24);
}

async function g3(): Promise<void> {
  // An admin creates the board for a Notion page by hand and gets both links (edit + view-only).
  const { pageId, blockId } = await sim.startRecording('プロダクト定例');
  const created = await http('POST', `${base}/api/meetings`, { notionPage: pageId }, { authorization: `Bearer ${ADMIN_KEY}` });
  equal(created.status, 201, 'manual creation accepted');
  const { editUrl } = created.body as { editUrl: string; viewUrl: string };
  const meeting: Meeting = { pageId, blockId, url: editUrl, ...parseBoardUrl(editUrl) };
  // Both links are also posted to the Notion page; the viewer below takes the view-only link from there.
  const posted = await sim.boardLinks(pageId);
  equal(posted.map((link) => [link.editUrl, link.viewUrl]), [[editUrl, (created.body as { viewUrl: string }).viewUrl]], 'the edit link and the view-only link are posted to the Notion page');
  const viewUrl = (posted[0] as { viewUrl: string }).viewUrl;
  const viewKey = parseBoardUrl(viewUrl).key;
  await seed(meeting, lines(1, 17), (board) => liveItems(board) === 10 && board.items.some((i) => i.status === 'resolved'));

  // Two participants open the same link in independent browsers and see the same board.
  const alice = await openBoard(editUrl, { name: '田中' });
  const bob = await openBoard(editUrl, { name: '鈴木' });
  await visible(item(alice, SECTION.decisions, 'デイリーでブロッカーを必ず共有'), 'board for participant A');
  await visible(item(bob, SECTION.decisions, 'デイリーでブロッカーを必ず共有'), 'board for participant B');
  const expected = await boardTexts(alice);
  equal([expected[SECTION.topics]?.length, expected[SECTION.decisions]?.length, expected[SECTION.questions]?.length, expected[SECTION.actions]?.length], [2, 3, 3, 2], 'board content');
  equal(await boardTexts(bob), expected, 'both participants see the same items');
  equal(await section(bob, SECTION.summary).getByRole('paragraph').textContent(), await section(alice, SECTION.summary).getByRole('paragraph').textContent(), 'same summary');

  // The view-only link from the Notion page shows the same board without any editing control.
  const viewer = await openBoard(viewUrl);
  await visible(viewer.getByText('閲覧のみ', { exact: true }), 'view-only badge');
  await visible(viewer.getByRole('heading', { level: 1, name: 'プロダクト定例' }), 'title for the viewer');
  await eventually('viewer sees the same items', () => boardTexts(viewer), (texts) => JSON.stringify(texts) === JSON.stringify(expected));
  for (const name of ['編集', '削除', '追加', 'AIに戻す', '名前を保存', '会議を終了', '復元']) {
    equal(await viewer.getByRole('button', { name, exact: true }).count(), 0, `no "${name}" button for a viewer`);
  }
  equal(await button(alice, '会議を終了').count(), 1, 'an editor is offered to end the meeting');
  equal(await viewer.getByRole('form').count(), 0, 'no form for a viewer');
  equal(await viewer.getByRole('button', { name: 'リンクをコピー' }).count(), 1, 'a viewer can still copy the link');
  const refused = await http(
    'POST',
    `${base}/api/meetings/${meeting.meetingId}/ops`,
    { editor: 'viewer', op: { op: 'add', kind: 'decision', text: '勝手に追加' } },
    { authorization: `Bearer ${viewKey}` },
  );
  equal(refused.status, 403, 'the view key cannot edit through the API either');

  // Viewers follow the meeting live as well.
  await sim.say(blockId, ...lines(18, 18));
  for (const [who, page] of [['A', alice], ['B', bob], ['viewer', viewer]] as const) {
    await visible(item(page, SECTION.topics, 'リリース日程'), `new topic for ${who}`);
  }
  await settled(viewer);
  await shot(viewer, 'board-viewonly.png');

  // A wrong key (or an unknown meeting) reveals nothing.
  for (const url of [`${base}/#/m/${meeting.meetingId}/not-the-key`, `${base}/#/m/no-such-meeting/${meeting.key}`]) {
    const stranger = await openBoard(url);
    await visible(stranger.getByRole('status').filter({ hasText: '会議が見つからないか、リンクが無効です' }), 'not-found screen');
    equal(await stranger.getByRole('region').count(), 0, 'no board content for a wrong link');
  }
  const landing = await openBoard(`${base}/`);
  await visible(landing.getByText('会議ごとに発行された共有リンクからこのページを開いてください。'), 'landing page without a link');
}

async function g4(): Promise<void> {
  const meeting = await detectedMeeting('スプリント23 振り返り');
  await seed(meeting, lines(1, 8), (board) => liveItems(board) === 5);
  const alice = await openBoard(meeting.url, { name: '田中' });
  const bob = await openBoard(meeting.url, { name: '鈴木' });
  const both = [['A', alice], ['B', bob]] as const;
  const AI_TEXT = 'デイリーでブロッカーを必ず共有することに決定で。';
  const HUMAN_TEXT = 'デイリーでブロッカーを共有する（毎朝10時・15分以内）';
  for (const [who, page] of both) await visible(item(page, SECTION.decisions, AI_TEXT), `seeded decision for ${who}`);

  // --- A corrects a decision; B sees it live, marked as manually edited.
  const form = await editItem(alice, item(alice, SECTION.decisions, AI_TEXT), { 内容: HUMAN_TEXT, 詳細: '朝会の最初に実施' });
  await shot(alice, 'board-editing.png');
  await button(form, '保存').click();
  for (const [who, page] of both) {
    await visible(item(page, SECTION.decisions, HUMAN_TEXT).getByText(LOCKED, { exact: true }), `edited decision with lock mark for ${who}`);
    await absent(item(page, SECTION.decisions, AI_TEXT), `old decision text for ${who}`);
  }

  // --- The AI keeps summarizing but does not overwrite the human correction.
  await sim.say(
    meeting.blockId,
    { speaker: '鈴木', text: '訂正です。デイリーでブロッカーを共有するのは夕方に決定です。' },
    { speaker: '佐藤', text: '議事録の共有は私が担当します。' },
  );
  for (const [who, page] of both) {
    await visible(item(page, SECTION.actions, '議事録の共有は私が担当します。'), `AI kept working for ${who}`);
    await visible(item(page, SECTION.decisions, HUMAN_TEXT), `human text kept for ${who}`);
    equal(await itemTexts(page, SECTION.decisions), [HUMAN_TEXT], `no competing AI decision for ${who}`);
  }

  // --- A deletes an item: gone for B, and the AI does not bring it back.
  const QUESTION = 'インフラ予算の枠が残っているか要確認です。';
  await visible(item(bob, SECTION.questions, QUESTION), 'question before deletion');
  await button(item(alice, SECTION.questions, QUESTION), '削除').click();
  await visible(alice.getByRole('status').filter({ hasText: `「${QUESTION}」を削除しました` }), 'deletion notice with undo');
  await visible(button(alice.getByRole('status'), '元に戻す'), 'undo button');
  for (const [who, page] of both) await absent(item(page, SECTION.questions, QUESTION), `deleted question for ${who}`);
  await sim.say(meeting.blockId, { speaker: '高橋', text: QUESTION }, { speaker: '佐藤', text: '次回の日程は未定です。' });
  for (const [who, page] of both) {
    await visible(item(page, SECTION.questions, '次回の日程は未定です。'), `AI kept working for ${who}`);
    equal(await item(page, SECTION.questions, QUESTION).count(), 0, `deleted question not resurrected for ${who}`);
  }

  // --- B adds an item by hand.
  await button(section(bob, SECTION.decisions), '追加').click();
  const addForm = bob.getByRole('form', { name: '決定事項を追加' });
  await addForm.getByLabel('内容', { exact: true }).fill('レトロスペクティブは隔週で実施する');
  await button(addForm, '保存').click();
  for (const [who, page] of both) {
    const added = item(page, SECTION.decisions, 'レトロスペクティブは隔週で実施する');
    await visible(added.getByText('手動追加', { exact: true }), `manually added decision for ${who}`);
    await visible(added.getByText(LOCKED, { exact: true }), `lock mark on the manual decision for ${who}`);
  }

  // --- A hands the corrected decision back to the AI; the next correction in the meeting applies again.
  await button(item(alice, SECTION.decisions, HUMAN_TEXT), 'AIに戻す').click();
  for (const [who, page] of both) {
    await eventually(`lock mark removed for ${who}`, () => item(page, SECTION.decisions, HUMAN_TEXT).getByText(LOCKED, { exact: true }).count() as Promise<number>, (n) => n === 0);
  }
  const REVISED = '訂正です。デイリーでブロッカーを共有するのは朝会の冒頭に決定です。';
  await sim.say(meeting.blockId, { speaker: '鈴木', text: REVISED });
  for (const [who, page] of both) {
    await visible(item(page, SECTION.decisions, REVISED), `AI revision after unlock for ${who}`);
    await absent(item(page, SECTION.decisions, HUMAN_TEXT), `handed-back text for ${who}`);
  }

  // --- A and B edit the same item at once: the second saver is told, and can retry.
  const ACTION = 'インフラ予算は私が担当して、明日までに経理へ確認します。';
  await settled(bob);
  const aliceForm = await editItem(alice, item(alice, SECTION.actions, ACTION), { 期限: '今日中' });
  const bobForm = await editItem(bob, item(bob, SECTION.actions, ACTION), { 内容: 'インフラ予算の残枠を経理に確認する' });
  await button(aliceForm, '保存').click();
  await visible(item(alice, SECTION.actions, ACTION).getByText('期限: 今日中'), "A's edit saved");
  await button(bobForm, '保存').click();
  const conflict = bobForm.getByRole('alert');
  await visible(conflict.filter({ hasText: '他の人が先に更新しました。' }), 'conflict notice for the second saver');
  await visible(conflict.filter({ hasText: `現在の内容: 「${ACTION}」` }), 'conflict notice shows the current content');
  equal(await bobForm.getByLabel('内容', { exact: true }).inputValue(), 'インフラ予算の残枠を経理に確認する', "B's draft is kept");
  await shot(bob, 'board-conflict.png');
  await button(bobForm, '保存').click();
  for (const [who, page] of both) {
    const merged = item(page, SECTION.actions, 'インフラ予算の残枠を経理に確認する');
    await visible(merged.getByText('期限: 今日中'), `both edits present after the retry for ${who}`);
    await absent(item(page, SECTION.actions, ACTION), `pre-conflict text for ${who}`);
  }

  // --- A rewrites the summary; the AI leaves it alone from then on.
  const SUMMARY = '振り返りの結論: ブロッカー共有を朝会に組み込む。予算確認は高橋さん。';
  const summary = section(alice, SECTION.summary);
  await button(summary, '編集').click();
  const summaryForm = alice.getByRole('form', { name: '全体サマリーを編集' });
  await summaryForm.getByLabel('サマリー').fill(SUMMARY);
  await button(summaryForm, '保存').click();
  for (const [who, page] of both) {
    await visible(section(page, SECTION.summary).getByText(SUMMARY, { exact: true }), `manual summary for ${who}`);
    await visible(section(page, SECTION.summary).getByText(LOCKED, { exact: true }), `lock mark on the summary for ${who}`);
  }
  await sim.say(meeting.blockId, { speaker: '佐藤', text: '次回の振り返りは月末に実施で決まりです。' });
  for (const [who, page] of both) {
    await visible(item(page, SECTION.decisions, '次回の振り返りは月末に実施で決まりです。'), `AI kept working for ${who}`);
    await visible(section(page, SECTION.summary).getByText(SUMMARY, { exact: true }), `manual summary kept for ${who}`);
  }
  equal(await boardTexts(alice), await boardTexts(bob), 'both participants end with the same board');

  // --- The deleted question is still listed under "削除済み"; B restores it from there, for everyone.
  const DELETED = '削除済み';
  for (const [who, page] of both) await visible(button(section(page, DELETED), '削除済み (1)'), `deleted items counter for ${who}`);
  equal(await section(bob, DELETED).getByRole('listitem').count(), 0, 'the deleted list is collapsed at first');
  await button(section(bob, DELETED), '削除済み (1)').click();
  const tombstone = section(bob, DELETED).getByRole('listitem').filter({ hasText: QUESTION });
  await visible(tombstone.getByText(SECTION.questions, { exact: true }), 'deleted question listed with its kind');
  await settled(bob);
  await shot(bob, 'board-deleted.png');
  await button(tombstone, '復元').click();
  await visible(bob.getByRole('status').filter({ hasText: `「${QUESTION}」を復元しました` }), 'restore notice');
  for (const [who, page] of both) {
    await visible(item(page, SECTION.questions, QUESTION).getByText('未決', { exact: true }), `restored question back in its section for ${who}`);
    await absent(section(page, DELETED), `deleted panel once nothing is deleted for ${who}`);
  }
  equal(await boardTexts(alice), await boardTexts(bob), 'both participants see the same board after the restore');
}

async function g5(): Promise<void> {
  const meeting = await detectedMeeting(script.title);
  await seed(meeting, lines(1, 17), (board) => liveItems(board) === 10 && board.items.some((i) => i.status === 'resolved'));
  const page = await openBoard(meeting.url, { name: '佐藤' });
  await visible(page.getByText('接続中', { exact: true }), 'connected');
  await visible(section(page, SECTION.topics).getByText('1/2 完了'), 'progress before the outage');
  await page.evaluate(() => Object.assign(window, { e2eLoadedOnce: true }));

  // The network drops; the meeting goes on meanwhile.
  check((await sim.dropSockets()).closed >= 1, 'the WebSocket was dropped');
  await visible(page.getByText('再接続中', { exact: true }), 'reconnecting indicator');
  await sim.say(meeting.blockId, ...lines(18, 21));
  await eventually('the board moved on while the page was offline', () => snapshot(meeting), (board) => liveItems(board) === 12);

  // The page reconnects by itself and catches up.
  await visible(page.getByText('接続中', { exact: true }), 'reconnected');
  await visible(item(page, SECTION.topics, 'リリース日程').getByText('議論中', { exact: true }), 'topic opened during the outage');
  await visible(item(page, SECTION.decisions, '社内リリースは来週金曜15時に決定します'), 'decision made during the outage');
  await visible(section(page, SECTION.topics).getByText('2/3 完了'), 'progress caught up');
  // ...and is live again.
  await sim.say(meeting.blockId, ...lines(22, 23));
  await visible(item(page, SECTION.decisions, '16時に変更で決定です'), 'live update after the reconnect');
  equal(await page.evaluate(() => (window as unknown as { e2eLoadedOnce?: boolean }).e2eLoadedOnce), true, 'recovered without a reload');

  // The recording ends in Notion: the board closes.
  await sim.say(meeting.blockId, ...lines(24, 27));
  await sim.stopRecording(meeting.blockId);
  await visible(page.getByText('終了', { exact: true }), 'ended badge');
  equal(await page.getByText('LIVE', { exact: true }).count(), 0, 'LIVE badge gone');
  await visible(item(page, SECTION.actions, 'QAチームへの日程連絡は私のTODOにします').getByText('担当: 鈴木'), 'last action item on the final board');
  const closed = await snapshot(meeting);
  equal(closed.meeting.status, 'ended', 'meeting ended on the server');
  // The final pass closes the board: no topic is left under discussion and the summary is the outcome.
  await visible(section(page, SECTION.topics).getByText('3/3 完了'), 'every topic done on the ended board');
  equal(await section(page, SECTION.topics).getByText('議論中', { exact: true }).count(), 0, 'no topic under discussion on the ended board');
  await visible(section(page, SECTION.summary).getByText('会議は終了しました。決定事項 4 件', { exact: false }), 'final summary');
  equal(closed.items.filter((i) => i.kind === 'topic' && !i.deleted).map((i) => i.status), ['done', 'done', 'done'], 'topics closed on the server');
  equal(await button(page, '会議を終了').count(), 0, 'an ended meeting cannot be ended again');
  await settled(page);
  await shot(page, 'board-ended.png');

  // An editor can also end a meeting from the board (no Notion involved): the next poll closes the board.
  const manual = await detectedMeeting('手動で終了する会議');
  await seed(manual, lines(1, 8), (board) => liveItems(board) === 5);
  const manualPage = await openBoard(manual.url, { name: '田中' });
  await visible(manualPage.getByText('LIVE', { exact: true }), 'LIVE before the end request');
  await visible(section(manualPage, SECTION.topics).getByText('0/1 完了'), 'topic still open before the end request');
  const strangers = await http('POST', `${base}/api/meetings/${manual.meetingId}/end`, undefined, { authorization: 'Bearer not-the-key' });
  equal(strangers.status, 404, 'ending needs the key');
  const viewKey = parseBoardUrl(((await sim.boardLinks(manual.pageId))[0] as { viewUrl: string }).viewUrl).key;
  const viewers = await http('POST', `${base}/api/meetings/${manual.meetingId}/end`, undefined, { authorization: `Bearer ${viewKey}` });
  equal(viewers.status, 403, 'the view key cannot end the meeting');
  // The button asks for confirmation in place; cancelling changes nothing.
  await button(manualPage, '会議を終了').click();
  const confirmation = manualPage.getByRole('group', { name: '会議の終了の確認' });
  await visible(confirmation, 'inline confirmation');
  await settled(manualPage);
  await shot(manualPage, 'board-end-confirm.png', false);
  await button(confirmation, 'キャンセル').click();
  await absent(confirmation, 'confirmation after cancelling');
  equal((await snapshot(manual)).meeting.status, 'live', 'still live after cancelling');
  // Confirming requests the end; the board closes with the next poll, final summary included.
  await button(manualPage, '会議を終了').click();
  await button(manualPage.getByRole('group', { name: '会議の終了の確認' }), '終了する').click();
  await visible(manualPage.getByRole('status').filter({ hasText: '終了をリクエストしました。まもなく最終まとめが反映されます' }), 'end request notice');
  await visible(manualPage.getByText('終了', { exact: true }), 'ended badge after the end request');
  await visible(item(manualPage, SECTION.decisions, 'デイリーでブロッカーを必ず共有'), 'board content kept after the end request');
  await visible(section(manualPage, SECTION.topics).getByText('1/1 完了'), 'topic closed by the final pass after the end request');
  await visible(section(manualPage, SECTION.summary).getByText('会議は終了しました。', { exact: false }), 'final summary after the end request');
  await absent(button(manualPage, '会議を終了'), 'end button on the ended board');

  // A late joiner still gets the final board.
  const late = await openBoard(meeting.url, { name: '高橋' });
  await visible(late.getByText('終了', { exact: true }), 'ended badge for a late joiner');
  equal(await boardTexts(late), await boardTexts(page), 'final board for a late joiner');
}

/** Polls made for the meeting so far (each claimed tick advances `tickSeq`). */
const ticksOf = async (meeting: Meeting): Promise<number> => (await server.world.meetings.getMeeting(meeting.meetingId))?.tickSeq ?? -1;

async function g6(): Promise<void> {
  const meeting = await detectedMeeting('経営会議（文字起こし遅延）');
  const page = await openBoard(meeting.url, { name: '佐藤' });
  await visible(page.getByText('LIVE', { exact: true }), 'LIVE badge');

  // The recording stops before Notion has delivered a single transcript line.
  await sim.stopRecording(meeting.blockId);
  const ticksAtStop = await ticksOf(meeting);
  await eventually('several polls after the recording stopped', () => ticksOf(meeting), (ticks) => ticks >= ticksAtStop + 4);
  const waiting = await snapshot(meeting);
  equal([waiting.meeting.status, waiting.items.length], ['live', 0], 'the meeting stays open while the transcript is still missing');
  await visible(page.getByText('LIVE', { exact: true }), 'still LIVE without a transcript');

  // The transcript shows up late: it is still structured, and only then the board closes.
  await sim.say(meeting.blockId, ...lines(1, 9));
  await visible(item(page, SECTION.decisions, 'デイリーでブロッカーを必ず共有することに決定で。'), 'decision from the late transcript');
  await visible(item(page, SECTION.actions, 'インフラ予算は私が担当して').getByText('担当: 高橋'), 'action item from the late transcript');
  await visible(page.getByText('終了', { exact: true }), 'ended badge once the late transcript was digested');
  await visible(section(page, SECTION.topics).getByText('2/2 完了'), 'topics from the late transcript, closed by the final pass');
  const final = await snapshot(meeting);
  equal([final.meeting.status, liveItems(final)], ['ended', 6], 'populated final board');
  check(final.items.every((i) => i.updatedAt <= final.meeting.endedAt), 'every item was on the board before the meeting ended');
  check(final.meeting.summary.includes('決定事項 1 件'), `summary written from the late transcript: ${final.meeting.summary}`);
}

async function g7(): Promise<void> {
  const meeting = await detectedMeeting('チェーン復旧の確認');
  const page = await openBoard(meeting.url, { name: '佐藤' });
  await sim.say(meeting.blockId, ...lines(1, 2));
  await visible(item(page, SECTION.topics, '前スプリントの振り返り'), 'board follows the meeting');
  const repairs = (): number =>
    log.entries.filter((entry) => entry.level === 'warn' && entry.data?.meetingId === meeting.meetingId && 'seq' in entry.data).length;

  // A sweep while the chain is healthy repairs nothing.
  await sim.sweep();
  equal(repairs(), 0, 'no repair for a healthy chain');

  // The meeting's queued tick message is lost (in production: dead-letter queue). Nothing polls it any more.
  equal(await sim.killTickChain(meeting.meetingId), { dropped: 1 }, 'the one queued tick of the meeting was dropped');
  const ticksAtDeath = await ticksOf(meeting);
  await sim.say(meeting.blockId, ...lines(3, 8));
  await pause(1500);
  const frozen = await snapshot(meeting);
  equal([await ticksOf(meeting), frozen.meeting.status, liveItems(frozen)], [ticksAtDeath, 'live', 1], 'the meeting is live but frozen: no poll, no new items');
  equal(await item(page, SECTION.decisions, 'デイリーでブロッカーを必ず共有').count(), 0, 'the board does not move');

  // The periodic sweep notices the silent chain and sends its tick again: the board catches up...
  await pause(1000);
  equal((await sim.sweep()).created, 0, 'the sweep created no meeting');
  equal(repairs(), 1, 'the sweep repaired the chain');
  await visible(item(page, SECTION.decisions, 'デイリーでブロッカーを必ず共有'), 'decision said while the chain was dead');
  await visible(item(page, SECTION.actions, 'インフラ予算は私が担当して').getByText('担当: 高橋'), 'action item said while the chain was dead');
  // ...and keeps following the meeting by itself again.
  await sim.say(meeting.blockId, ...lines(9, 9));
  await visible(item(page, SECTION.topics, '今スプリントのゴール').getByText('議論中', { exact: true }), 'live again after the repair');
  await eventually('polling goes on', () => ticksOf(meeting), (ticks) => ticks >= ticksAtDeath + 5);

  // Further sweeps leave the revived chain alone, and it still ends normally.
  await sim.sweep();
  await sim.sweep();
  equal(repairs(), 1, 'no further repair once the chain is alive');
  await sim.stopRecording(meeting.blockId);
  await visible(page.getByText('終了', { exact: true }), 'the revived meeting ends normally');
  await visible(section(page, SECTION.topics).getByText('2/2 完了'), 'and its board is closed');
}

/* ---------- runner ---------- */

const SCENARIOS: Array<[id: string, title: string, run: () => Promise<void>]> = [
  ['G1', 'auto-detection: signed Notion webhook -> one meeting, edit + view-only links posted, forgeries rejected', g1],
  ['G2', 'realtime: transcript -> topics / decisions / open questions / action items / summary, no reload', g2],
  ['G3', 'sharing: same board for every participant, view-only link posted to Notion, wrong key reveals nothing', g3],
  ['G4', 'editing: human edits win over the AI, delete, add, unlock, conflict + retry, summary, restore from the deleted list', g4],
  ['G5', 'lifecycle: reconnect catches up, recording end and the end button close the board (all topics done, final summary)', g5],
  ['G6', 'late transcript: lines arriving after the recording stopped still fill the board before it closes', g6],
  ['G7', 'chain recovery: a meeting whose poll chain died is frozen until the sweep revives it', g7],
];

const wanted = process.argv.slice(2).map((arg) => arg.toUpperCase());
const failures: string[] = [];
const results: Array<{ id: string; name: string; status: 'passed' | 'failed'; durationMs: number }> = [];
for (const [id, title, run] of SCENARIOS) {
  if (wanted.length > 0 && !wanted.includes(id)) continue;
  const started = Date.now();
  const logged = log.entries.length;
  try {
    await run();
    const errors = [...pageErrors, ...log.entries.slice(logged).filter((entry) => entry.level === 'error').map((entry) => JSON.stringify(entry))];
    if (errors.length > 0) throw new Error(`errors during the scenario:\n  ${errors.join('\n  ')}`);
    console.log(`PASS  ${id}  ${title}  (${Date.now() - started} ms)`);
    results.push({ id, name: title, status: 'passed', durationMs: Date.now() - started });
  } catch (error) {
    failures.push(id);
    results.push({ id, name: title, status: 'failed', durationMs: Date.now() - started });
    console.log(`FAIL  ${id}  ${title}\n${String((error as Error).stack ?? error)}`);
    mkdirSync(FAILURES, { recursive: true });
    for (const [index, context] of contexts.entries()) {
      for (const page of context.pages()) {
        const file = path.join(FAILURES, `${id}-page${index + 1}.png`);
        await page.screenshot({ path: file, fullPage: true }).catch(() => {});
        console.log(`      failure screenshot ${path.relative(root, file)}`);
      }
    }
  }
  pageErrors.length = 0;
  await Promise.all(contexts.splice(0).map((context) => context.close()));
}

await browser.close();
await server.close();
mkdirSync(path.join(root, 'reports'), { recursive: true });
writeFileSync(
  path.join(root, 'reports/e2e.json'),
  `${JSON.stringify({ scenarios: results, passed: results.length - failures.length, failed: failures.length, finishedAt: new Date().toISOString() }, null, 2)}\n`,
);
console.log(failures.length === 0 ? '\nE2E: all scenarios passed' : `\nE2E: FAILED ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
