/**
 * The product goals: G1 auto-start, G2 realtime, G3 sharing, G4 collaborative editing, G5 meeting end,
 * G6 resilience, G7 limits and errors. Every scenario records its own simulated Notion meeting.
 */
import { DEMO_SCRIPT } from '../src/local/demo-script.js';
import { absent, check, equal, eventually, http, visible } from './harness.js';
import {
  ADMIN_KEY, BASE, LINE, authHeader, boardWhere, byText, card, cardOf, cardText, clipboardText, decisionMade, detectedMeeting, issueBlock, lines, live, op, parseBoardUrl,
  sim, snapshot, speak, topicBlock, viewButton, viewLabel, type Meeting, type Scenario,
} from './world.js';

const TITLE = DEMO_SCRIPT.title;
const ISSUE1 = cardText(LINE.issue1);
const TOPIC1 = 'リリース時期';

/** Number of server log entries that report a repaired tick chain of the meeting. */
async function chainRepairs(meeting: Meeting): Promise<number> {
  const { readFileSync } = await import('node:fs');
  return readFileSync(process.env.E2E_SERVER_LOG as string, 'utf8')
    .split('\n')
    .filter((line) => line.includes('tick chain silent') && line.includes(meeting.meetingId)).length;
}

export const goals: Scenario[] = [
  {
    id: 'G1a',
    title: 'auto-start (webhook): a meeting note in Notion creates a meeting and the board link is posted back to the page',
    async run(env) {
      const { pageId } = await sim.startRecording('G1 Webhook 定例');
      equal(await sim.boardLinks(pageId), [], 'nothing is posted before Notion says anything');

      const delivered = await sim.notify(pageId);
      equal(delivered.status, 200, 'the signed webhook is accepted');
      const links = await eventually('board link posted to the page', () => sim.boardLinks(pageId), (found) => found.length === 1);
      const meeting = parseBoardUrl((links[0] as { url: string }).url);
      check((links[0] as { calloutBlockIds: string[] }).calloutBlockIds.length > 0, 'the posted link is a callout block of the Notion page');

      const board = await snapshot(meeting);
      equal([board.meeting.title, board.meeting.status], ['G1 Webhook 定例', 'live'], 'the meeting carries the title of the note and is live');

      // A second delivery for the same page (new event id) must not create a second meeting or a second link.
      equal((await sim.notify(pageId)).status, 200, 'a repeated webhook is accepted');
      equal((await sim.boardLinks(pageId)).length, 1, 'still exactly one board link');

      // A forged delivery (any path but the secret one) learns nothing, not even that this is a webhook.
      const forged = await http('POST', `${BASE}/webhooks/notion/not-the-secret`, JSON.stringify({ type: 'page.content_updated' }));
      equal(forged.status, 404, 'a webhook posted to a path without the secret is a plain 404');

      const page = await env.open(links[0]!.url, { name: '佐藤' });
      await visible(page.getByRole('banner').getByRole('heading', { name: 'G1 Webhook 定例', level: 1 }), 'the board header shows the note title');
      await visible(page.getByRole('banner').getByText('LIVE'), 'the LIVE pill');
    },
  },
  {
    id: 'G1b',
    title: 'auto-start (polling): the periodic sweep finds a meeting note nobody announced and posts the board link',
    async run(env) {
      const { pageId } = await sim.startRecording('G1 Sweep 定例');
      equal(await sim.boardLinks(pageId), [], 'nothing is posted yet');

      const swept = await sim.sweep();
      check(swept.created >= 1, `the sweep created the meeting (created ${swept.created})`);
      const links = await sim.boardLinks(pageId);
      equal(links.length, 1, 'one board link posted by the sweep');
      const meeting = parseBoardUrl((links[0] as { url: string }).url);
      equal((await snapshot(meeting)).meeting.title, 'G1 Sweep 定例', 'the swept meeting has the note title');

      await sim.sweep();
      equal((await sim.boardLinks(pageId)).length, 1, 'a second sweep does not post a second link');

      const page = await env.open(links[0]!.url, { name: '田中' });
      await visible(page.getByRole('banner').getByRole('heading', { name: 'G1 Sweep 定例', level: 1 }), 'the board opens from the posted link');
    },
  },
  {
    id: 'G2',
    title: 'realtime: transcript lines appear as topics, issues, options, pros/cons and a tentative decision without a reload; late and edited lines are reflected',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      await page.evaluate(() => ((window as unknown as { __stillHere: boolean }).__stillHere = true));
      await visible(viewLabel(page, 'outline'), 'the outline view');

      // Topic and issue.
      await sim.say(meeting.blockId, ...lines(1, 3));
      await visible(topicBlock(page, TOPIC1), 'the topic 「リリース時期」');
      const issue = issueBlock(page, ISSUE1);
      await visible(issue, 'the issue 「どちらにしますか？」');
      await visible(issue.getByText('排反・どれか 1 つ'), 'the issue is marked as either-or');

      // Options, pros and cons.
      await sim.say(meeting.blockId, ...lines(4, 8));
      await visible(card(page, '選択肢', cardText(LINE.optionA)), 'option A');
      await visible(card(page, '選択肢', cardText(LINE.optionB)), 'option B');
      await visible(card(page, '賛成の根拠', cardText(LINE.proA)), 'a pro of A');
      await visible(card(page, '懸念・反対', cardText(LINE.conA)), 'a con of A');

      // Tentative decision.
      await sim.say(meeting.blockId, ...lines(9, LINE.decideA));
      const check14 = issue.getByRole('group', { name: '決定の確認' });
      await visible(check14, 'the tentative decision with its confirm question');
      await visible(issue.getByText('仮決定').first(), 'the issue reads 仮決定');
      await visible(issue.getByText(cardText(LINE.optionA)).first(), 'the decision names option A');

      // A line that arrives late (after the board went quiet) is picked up by the next poll.
      await sim.say(meeting.blockId, ...lines(LINE.action1));
      await visible(card(page, 'アクション', cardText(LINE.action1)), 'the late action item');

      // Notion refines a line it delivered before: the change reaches the board and the transcript panel.
      const [sourceId] = await sim.say(meeting.blockId, { speaker: '鈴木', text: 'B案のメリットは、運用の手間が減ることです。' });
      await visible(card(page, '賛成の根拠', 'B案のメリットは、運用の手間が減ることです'), 'a pro of B from the new line');
      await sim.edit(meeting.blockId, sourceId as string, 'B案のメリットは、問い合わせが減ることです。');
      await visible(card(page, '賛成の根拠', 'B案のメリットは、問い合わせが減ることです'), 'the edited line produced the card with the corrected words');
      await page.getByRole('button', { name: '文字起こし' }).click();
      const panel = page.getByRole('tabpanel', { name: '文字起こし' });
      await visible(panel.getByText('B案のメリットは、問い合わせが減ることです。'), 'the transcript panel shows the corrected line');
      equal(await panel.getByText('B案のメリットは、運用の手間が減ることです。').count(), 0, 'the old wording is gone from the transcript');

      equal(await page.evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere), true, 'the page was never reloaded');
    },
  },
  {
    id: 'G3',
    title: 'sharing: a second browser sees the same board; wrong or missing keys are refused; no key in any URL query string or Referer',
    async run(env) {
      env.allowConsole(/status of (401|403|404)/);
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.decideA), decisionMade);

      const first = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const second = await env.open(meeting, { name: '鈴木', view: 'outline' });
      for (const page of [first, second]) {
        await visible(issueBlock(page, ISSUE1).getByRole('group', { name: '決定の確認' }), 'the same tentative decision on both boards');
        await visible(card(page, '選択肢', cardText(LINE.optionA)), 'the same options on both boards');
      }
      // Each context sees the other (the second context joined through the same link).
      await visible(first.getByTitle('鈴木', { exact: true }), 'the second participant shows up in the first browser');
      await visible(second.getByTitle('佐藤', { exact: true }), 'the first participant shows up in the second browser');
      const topics = async (page: typeof first): Promise<string[]> => page.getByRole('region', { name: /^議題 \d+：/ }).evaluateAll((nodes: Element[]) => nodes.map((n) => n.getAttribute('aria-label')));
      equal(await topics(second), await topics(first), 'both browsers list the same topics');

      // The key must never travel in a URL (query string) or a Referer header; WebSocket URLs carry no key either.
      await first.reload();
      await visible(first.getByRole('banner').getByRole('heading', { level: 1 }), 'the reloaded board');
      const recorded = await env.recorded();
      check(recorded.length > 0, 'the browsers made requests');
      for (const request of recorded) {
        check(!request.url.includes(meeting.key), `no request URL contains the key: ${request.method} ${request.url.replace(meeting.key, '<KEY>')}`);
        check(!new URL(request.url.replace(/^ws/, 'http')).search.includes('key'), `no key parameter in the query string: ${request.url}`);
        check(!(request.referer ?? '').includes(meeting.key), `no Referer contains the key (${request.method} ${request.url})`);
        check(request.referer === undefined, `no Referer is sent at all (${request.method} ${request.url}: ${request.referer})`);
      }
      check(recorded.some((request) => request.method === 'WS'), 'the boards use a WebSocket (and its URL was checked)');
      check(recorded.some((request) => request.url.includes(`/api/meetings/${meeting.meetingId}`)), 'the boards call the meeting API (and its URLs were checked)');

      // API refusals: no key, wrong key, key in the query string, the meeting key used as admin key.
      const url = `${BASE}/api/meetings/${meeting.meetingId}`;
      const refusal = (status: number): boolean => [401, 403, 404].includes(status);
      const missing = await http('GET', url);
      check(refusal(missing.status), `no key refused (got ${missing.status})`);
      const wrong = await http('GET', url, undefined, authHeader('definitely-not-the-key'));
      check(refusal(wrong.status), `wrong key refused (got ${wrong.status})`);
      equal(missing.status, wrong.status, 'a missing key and a wrong key are answered alike');
      check(!JSON.stringify(wrong.body).includes(TITLE), 'a refusal reveals nothing about the meeting');
      const inQuery = await http('GET', `${url}?key=${meeting.key}`);
      check(refusal(inQuery.status), `the key in the query string is not accepted (got ${inQuery.status})`);
      const unknown = await http('GET', `${BASE}/api/meetings/no-such-meeting`, undefined, authHeader(meeting.key));
      equal(unknown.status, wrong.status, 'an unknown meeting is indistinguishable from a wrong key');
      check(refusal((await http('GET', `${BASE}/api/admin/setup`, undefined, authHeader(meeting.key))).status), 'a meeting key is not an admin key');
      equal((await http('GET', `${BASE}/api/admin/setup`, undefined, authHeader(ADMIN_KEY))).status, 200, 'the admin key opens the admin API');
      const body = JSON.stringify((await http('GET', url, undefined, authHeader(meeting.key))).body);
      check(!body.includes(meeting.key), 'the snapshot never contains the key');

      // Browser: a wrong key shows the generic "not found", a link without a key an explanation; neither leaks the board.
      const wrongPage = await env.open(`${BASE}/#/m/${meeting.meetingId}/${'x'.repeat(32)}`, { name: '侵入者', board: false });
      await visible(wrongPage.getByRole('heading', { name: '会議が見つかりません' }), 'wrong key: meeting not found');
      equal(await wrongPage.getByText(TITLE).count(), 0, 'the meeting title is not shown for a wrong key');
      const keyless = await env.open(`${BASE}/#/m/${meeting.meetingId}`, { board: false });
      await visible(keyless.getByRole('heading', { name: '会議のリンクが正しくありません' }), 'missing key: the link is not valid');
    },
  },
  {
    id: 'G4',
    title: 'editing: edits show up in the other browser; human-edited fields survive later AI passes; 「AIに戻す」 unlocks; deleted cards can be restored',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 13), cardOf(LINE.risk));
      const a = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const b = await env.open(meeting, { name: '鈴木', view: 'outline' });
      const issue = ISSUE1;

      // 1. An edit in one browser appears in the other.
      const proText = cardText(LINE.proA);
      const proA = card(a, '賛成の根拠', proText);
      await proA.click();
      await proA.getByRole('button', { name: '編集', exact: true }).click();
      const form = a.getByRole('form', { name: '賛成の根拠を編集' });
      await form.getByRole('textbox', { name: '内容' }).fill('A案は年末商戦に確実に間に合う');
      await form.getByRole('button', { name: '保存' }).click();
      await visible(card(a, '賛成の根拠', 'A案は年末商戦に確実に間に合う'), 'the edit on the editor\'s own board');
      await visible(card(b, '賛成の根拠', 'A案は年末商戦に確実に間に合う'), 'the edit appears in the other browser without a reload');
      await visible(card(b, '賛成の根拠', 'A案は年末商戦に確実に間に合う').getByText('編集済み'), 'the card is marked as edited by a human');
      equal(await card(b, '賛成の根拠', proText).count(), 0, 'the old wording is gone');

      // 2. A human-edited field of an issue survives a later AI pass: the AI decides, but the status stays.
      const issueA = issueBlock(a, issue);
      await issueA.getByRole('heading', { name: issue }).click();
      await issueA.getByRole('button', { name: '編集', exact: true }).click();
      const issueForm = a.getByRole('form', { name: '論点を編集' });
      await issueForm.getByRole('combobox', { name: '状態' }).selectOption({ label: '収束中' });
      await issueForm.getByRole('button', { name: '保存' }).click();
      await visible(issueBlock(b, issue).getByText('収束中', { exact: true }).first(), 'the other browser sees the status the human set');
      const locked = byText(await snapshot(meeting), issue);
      check(locked.lockedFields.includes('status'), `the status of the issue is locked against the AI (locked: ${locked.lockedFields})`);

      await sim.say(meeting.blockId, ...lines(LINE.decideA, LINE.action1));
      await boardWhere(meeting, 'the AI digested the decision line and the line after it', cardOf(LINE.action1));
      const afterAi = byText(await snapshot(meeting), issue);
      equal(afterAi.status, 'converging', 'the AI did not overwrite the human-set status');
      equal(await issueBlock(b, issue).getByRole('group', { name: '決定の確認' }).count(), 0, 'no decision question appears for the locked issue');

      // 3. 「AIに戻す」 hands the field back: the next AI pass can set it again.
      await issueBlock(a, issue).getByRole('heading', { name: issue }).click();
      await issueBlock(a, issue).getByRole('button', { name: 'AIに戻す' }).click();
      await boardWhere(meeting, 'the status field unlocked', (board) => !byText(board, issue).lockedFields.includes('status'));
      await sim.say(meeting.blockId, ...lines(LINE.decideA));
      await visible(issueBlock(b, issue).getByRole('group', { name: '決定の確認' }), 'after unlocking, the AI decision (仮決定) comes through');
      equal(byText(await snapshot(meeting), issue).status, 'tentative', 'the AI set the status again');

      // 5. Delete in one browser, restore from the other.
      const riskText = cardText(LINE.risk);
      const riskA = card(a, 'リスク', riskText);
      await riskA.click();
      await riskA.getByRole('button', { name: '削除' }).click();
      await absent(card(b, 'リスク', riskText), 'the deleted card in the other browser');
      await b.getByText(/^削除済み（\d+）$/).click();
      await b.getByRole('listitem').filter({ hasText: riskText }).getByRole('button', { name: '復元' }).click();
      await visible(card(a, 'リスク', riskText), 'the restored card is back in the first browser');
    },
  },
  {
    id: 'G4b',
    title: 'editing (conflict): saving a card somebody else changed meanwhile is reported with their value; nothing is overwritten; the latest content can be adopted',
    async run(env) {
      env.allowConsole(/status of 409/); // the conflicting save is answered 409 by design
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 13), cardOf(LINE.risk));
      const a = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const b = await env.open(meeting, { name: '鈴木', view: 'outline' });
      const fact = cardText(LINE.fact);
      const factA = card(a, '前提・事実', fact);
      await factA.click();
      await factA.getByRole('button', { name: '編集', exact: true }).click();
      const factForm = a.getByRole('form', { name: '前提・事実を編集' });
      await factForm.getByRole('textbox', { name: '内容' }).fill('Aが先に編集した');
      const factB = card(b, '前提・事実', fact);
      await factB.click();
      await factB.getByRole('button', { name: '編集', exact: true }).click();
      const factFormB = b.getByRole('form', { name: '前提・事実を編集' });
      await factFormB.getByRole('textbox', { name: '内容' }).fill('Bが先に保存した');
      await factFormB.getByRole('button', { name: '保存' }).click();
      await visible(card(b, '前提・事実', 'Bが先に保存した'), 'B saved first');
      await factForm.getByRole('button', { name: '保存' }).click();
      await visible(a.getByRole('alert').getByText('他の参加者が先に更新しました'), 'A is told that somebody updated the card first');
      const theirs = a.getByRole('group', { name: '他の参加者の変更' });
      await visible(theirs.getByText(/Bが先に保存した/), 'A is shown the value B saved');
      await visible(factForm, 'A\'s editor stays open');
      equal(await factForm.getByRole('textbox', { name: '内容' }).inputValue(), 'Aが先に編集した', 'A\'s typed words are kept');
      equal(byText(await snapshot(meeting), 'Bが先に保存した').kind, 'fact', 'B\'s value was not overwritten on the server');
      equal((await snapshot(meeting)).items.some((item) => item.text === 'Aが先に編集した'), false, 'A\'s stale save was not applied');
      // Adopting the latest content replaces the draft with B's value.
      await theirs.getByRole('button', { name: '最新の内容を取り込む' }).click();
      equal(await factForm.getByRole('textbox', { name: '内容' }).inputValue(), 'Bが先に保存した', 'the draft now holds the latest content');
      await factForm.getByRole('button', { name: 'キャンセル' }).click();
      await visible(card(a, '前提・事実', 'Bが先に保存した'), 'A sees B\'s version');
    },
  },
  {
    id: 'G5a',
    title: 'meeting end (source): the note stops recording -> drain -> final pass -> ended state; Markdown export lists the decisions',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.open2), cardOf(LINE.open2));
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const issue = issueBlock(page, ISSUE1);
      await visible(issue.getByRole('group', { name: '決定の確認' }), 'the decision awaits its confirmation');
      await issue.getByRole('group', { name: '決定の確認' }).getByRole('button', { name: '確定' }).click();
      await visible(issue.getByText('佐藤が確定'), 'the decision is confirmed by the participant');
      const liveSummary = (await snapshot(meeting)).meeting.summary;

      await sim.stopRecording(meeting.blockId);
      await boardWhere(meeting, 'the final pass ran and the meeting ended', (board) => board.meeting.status === 'ended');
      const ended = await snapshot(meeting);
      check(ended.meeting.endedAt !== '', 'the end time is recorded');
      check(live(ended, 'topic').every((topic) => topic.status === 'done'), 'the final pass closed every topic');
      check(ended.meeting.summary !== liveSummary, 'the final pass wrote the outcome summary');
      equal(ended.meeting.nextUp, '', 'nothing is left to decide next after the end');
      equal(byText(ended, ISSUE1).status, 'decided', 'the confirmed decision survived the final pass');

      await visible(page.getByRole('banner').getByText('終了', { exact: true }), 'the ended pill');
      await visible(page.getByText('この会議は終了しました。AI による更新は止まっています。'), 'the ended banner');
      await visible(topicBlock(page, TOPIC1).getByText('済'), 'the finished topic is marked done');

      // Markdown export (clipboard) contains the decision and the open items.
      await page.getByRole('button', { name: 'その他の操作' }).click();
      await page.getByRole('menuitem', { name: 'Markdown をコピー' }).click();
      const markdown = await eventually('Markdown copied to the clipboard', () => clipboardText(page), (text) => text.includes('## 決定事項'));
      check(markdown.startsWith(`# ${TITLE}`), `the Markdown starts with the title: ${markdown.slice(0, 60)}`);
      const decisions = markdown.slice(markdown.indexOf('## 決定事項')).split('\n## ')[0] as string;
      check(markdown.indexOf('## 決定事項') < markdown.indexOf('## 未決事項'), 'the decisions come first');
      check(decisions.includes(`**${ISSUE1}**`), `the confirmed decision is listed: ${decisions}`);
      check(decisions.includes(`→ ${cardText(LINE.optionA)}`), 'the decision names the chosen option');
      check(!decisions.split('\n').find((l) => l.includes(ISSUE1))?.includes('仮決定'), 'a confirmed decision is not marked tentative');
      check(markdown.includes('## アクション') && markdown.includes(cardText(LINE.action1)), 'actions are exported too');
      check(markdown.includes('## 未決事項') && markdown.includes(cardText(LINE.open2)), 'open questions are exported too');
    },
  },
  {
    id: 'G5b',
    title: 'meeting end (button): 「会議を終了」 asks once, then the meeting ends with its final pass',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, 8), cardOf(8));
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      await page.getByRole('button', { name: 'その他の操作' }).click();
      await page.getByRole('menuitem', { name: '会議を終了' }).click();
      const confirm = page.getByRole('menu', { name: '会議の終了の確認' });
      await visible(confirm, 'the end confirmation');
      await confirm.getByRole('menuitem', { name: 'キャンセル' }).click();
      equal((await snapshot(meeting)).meeting.status, 'live', 'cancelling leaves the meeting live');

      await page.getByRole('button', { name: 'その他の操作' }).click();
      await page.getByRole('menuitem', { name: '会議を終了' }).click();
      await page.getByRole('menu', { name: '会議の終了の確認' }).getByRole('menuitem', { name: '終了する' }).click();
      await visible(page.getByText('会議を終了しました。まもなく AI の更新が止まります'), 'the toast after asking to end');
      await boardWhere(meeting, 'the meeting ended', (board) => board.meeting.status === 'ended');
      await visible(page.getByText('この会議は終了しました。AI による更新は止まっています。'), 'the ended banner');
      const board = await snapshot(meeting);
      check(live(board, 'topic').every((topic) => topic.status === 'done'), 'the final pass closed the topic');
      // A final board with no decision keeps the question open for the follow-up (持ち越し), not silently dropped.
      equal(byText(board, ISSUE1).status, 'deferred', 'an undecided issue is carried over');
    },
  },
  {
    id: 'G6a',
    title: 'resilience (tick chain): a lost tick message freezes the meeting; the next sweep revives it and the board catches up',
    async run(env) {
      const meeting = await detectedMeeting('チェーン復旧の確認');
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      await sim.say(meeting.blockId, ...lines(1, 2));
      await visible(issueBlock(page, ISSUE1), 'the board follows the meeting');

      await sim.sweep();
      equal(await chainRepairs(meeting), 0, 'a sweep leaves a healthy chain alone');

      // The queued tick is lost, as if it had died in the dead-letter queue (a tick that is running right now is retried).
      await eventually('the queued tick of the meeting is dropped', () => sim.killTickChain(meeting.meetingId), (answer) => answer.dropped === 1);
      await sim.say(meeting.blockId, ...lines(3, 8));
      // Frozen: for a while (several poll intervals) the board does not move.
      const frozenUntil = Date.now() + 1500;
      const revisionBefore = (await snapshot(meeting)).meeting.revision;
      while (Date.now() < frozenUntil) {
        equal((await snapshot(meeting)).meeting.revision, revisionBefore, 'the board of a meeting with a dead tick chain does not change');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      equal(await card(page, '選択肢', cardText(LINE.optionA)).count(), 0, 'the page shows nothing of the frozen lines');

      // The sweep notices the silent chain (after its stale time) and sends the tick again.
      await eventually('the sweep repairs the silent chain', async () => {
        await sim.sweep();
        return chainRepairs(meeting);
      }, (repairs) => repairs === 1);
      await visible(card(page, '選択肢', cardText(LINE.optionA)), 'the lines spoken while the chain was dead reach the board');
      await visible(card(page, '賛成の根拠', cardText(LINE.proA)), 'including the later ones');

      // And it keeps following the meeting by itself, and ends normally.
      await sim.say(meeting.blockId, ...lines(9));
      await visible(card(page, '前提・事実', cardText(LINE.fact)), 'live again after the repair');
      await sim.sweep();
      equal(await chainRepairs(meeting), 1, 'no further repair once the chain is alive');
      await sim.stopRecording(meeting.blockId);
      await visible(page.getByText('この会議は終了しました。AI による更新は止まっています。'), 'the revived meeting ends normally');
    },
  },
  {
    id: 'G6b',
    title: 'resilience (connection): dropped sockets reconnect and the client resyncs the board and the presence of others',
    async run(env) {
      const meeting = await detectedMeeting(TITLE);
      const a = await env.open(meeting, { name: '佐藤', view: 'outline', watchReconnect: true });
      const b = await env.open(meeting, { name: '鈴木', view: 'outline', watchReconnect: true });
      await sim.say(meeting.blockId, ...lines(1, 2));
      await visible(issueBlock(a, ISSUE1), 'the first board is live');
      await visible(issueBlock(b, ISSUE1), 'the second board is live');
      await visible(a.getByTitle('鈴木', { exact: true }), 'A sees B before the drop');

      const dropped = await sim.dropSockets();
      check(dropped.closed >= 2, `both WebSockets were dropped (closed ${dropped.closed})`);
      // The lines spoken during the outage reach both boards.
      await sim.say(meeting.blockId, ...lines(3, 5));
      for (const page of [a, b]) {
        await visible(card(page, '選択肢', cardText(LINE.optionA)), 'the lines spoken during the outage arrive');
        await visible(card(page, '選択肢', cardText(LINE.optionB)), 'both options arrive');
        await eventually('the client noticed the outage', () => page.evaluate(() => (window as unknown as { __sawReconnecting: boolean }).__sawReconnecting), (saw) => saw === true);
        await absent(page.getByRole('status').filter({ hasText: '再接続中' }), 'the "reconnecting" notice');
      }
      // Presence comes back only over the new WebSocket: each browser sees the other again.
      await visible(a.getByTitle('鈴木', { exact: true }), 'A sees B again after the reconnect');
      await visible(b.getByTitle('佐藤', { exact: true }), 'B sees A again after the reconnect');
      // New lines keep coming live over the new connection.
      await sim.say(meeting.blockId, ...lines(6));
      await visible(card(a, '賛成の根拠', cardText(LINE.proA)), 'live updates continue after the reconnect');
    },
  },
  {
    id: 'G7',
    title: 'limits: the per-meeting write rate limit answers 429 with Retry-After; the page retries, then says so (429 and 503)',
    async run(env) {
      env.allowConsole(/status of (429|503)/);
      const meeting = await detectedMeeting(TITLE);
      await speak(meeting, lines(1, LINE.action1), cardOf(LINE.action1));

      // API: a burst of writes beyond maxOpsPerSecond (20) is refused with 429 / Retry-After, nothing else goes wrong.
      const burst = await Promise.all(
        Array.from({ length: 80 }, (_, index) => op(meeting, { op: 'add', kind: 'note', text: `burst ${index}` })),
      );
      const statuses = burst.map((answer) => answer.status);
      check(statuses.every((status) => [200, 429, 503].includes(status)), `only 200, 429 and 503 answers (got ${[...new Set(statuses)]})`);
      const refused = burst.filter((answer) => answer.status !== 200);
      check(refused.length > 0, 'the burst was throttled');
      check(refused.length < burst.length, 'some writes of the burst went through');
      for (const answer of refused) {
        equal(answer.headers['retry-after'], '1', 'a throttled write says when to come back');
        check(['rate_limited', 'busy'].includes((answer.body as unknown as { error: string }).error), 'the error code names the reason');
      }
      const stored = live(await snapshot(meeting), 'note').length;
      equal(stored, burst.length - refused.length, 'exactly the accepted writes are on the board');

      // Browser: the client retries a throttled write (3 attempts in all), then tells the person; the next try works.
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      const checkbox = card(page, 'アクション', cardText(LINE.action1)).getByRole('checkbox', { name: '完了' });
      await visible(checkbox, 'the action item');
      for (const [status, error] of [[429, 'rate_limited'], [503, 'busy']] as const) {
        let attempts = 0;
        const handler = async (route: { request(): { method(): string }; fulfill(response: object): Promise<void>; fallback(): Promise<void> }): Promise<void> => {
          if (route.request().method() !== 'POST') return route.fallback();
          attempts += 1;
          return route.fulfill({ status, headers: { 'retry-after': '0', 'content-type': 'application/json' }, body: JSON.stringify({ error }) });
        };
        await page.route(/\/api\/meetings\/[^/]+\/ops$/, handler);
        await checkbox.click();
        await visible(page.getByRole('alert').getByText('操作が集中しています。少し待ってから、もう一度お試しください'), `${status}: the page tells the person to wait`);
        equal(attempts, 3, `${status}: the client tried three times before giving up`);
        await page.unroute(/\/api\/meetings\/[^/]+\/ops$/, handler);
        await page.getByRole('alert').getByRole('button', { name: 'お知らせを閉じる' }).first().click();
        equal(await checkbox.isChecked(), false, `${status}: the action item is not shown as done`);
      }
      await checkbox.click();
      await eventually('the action item is done once the server accepts', async () => byText(await snapshot(meeting), cardText(LINE.action1)).status, (status) => status === 'done');
      // A key holder's view keeps working: reading was never throttled.
      await visible(viewButton(page, 'outline'), 'the board is still usable');
    },
  },
];

