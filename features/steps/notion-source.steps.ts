/** Steps about Notion as the source of a meeting: a note being recorded, its webhook, the periodic sweep, the link in the page. */
import { Given, Then, When } from '@cucumber/cucumber';
import { BASE, parseBoardUrl, sim, snapshot, detectedMeeting, type Meeting } from '../../e2e/world.js';
import { check, equal, eventually, http } from '../../e2e/harness.js';
import { DEMO_TITLE } from '../support/parameters.js';
import type { MeetUpWorld } from '../support/world.js';

/** Starts a meeting the way the product does it: a note is recorded, Notion tells, the board link appears in the page. */
Given('会議{text}が始まり、ボードのリンクがNotionのページに貼られている', async function (this: MeetUpWorld, title: string) {
  this.meeting = await detectedMeeting(title);
});

Given('デモ会議が始まり、ボードのリンクがNotionのページに貼られている', async function (this: MeetUpWorld) {
  this.meeting = await detectedMeeting(DEMO_TITLE);
});

Given('Notionのページ{text}で会議ノートの文字起こしが始まっている', async function (this: MeetUpWorld, title: string) {
  this.note = { ...(await sim.startRecording(title)), title };
});

Then('Notionが何も知らせていないうちは、そのページにボードのリンクは貼られていない', async function (this: MeetUpWorld) {
  equal(await sim.boardLinks(this.note!.pageId), [], 'nothing is posted before Notion says anything');
});

When('Notionがそのページの更新を署名付きで知らせる', async function (this: MeetUpWorld) {
  equal((await sim.notify(this.note!.pageId)).status, 200, 'the signed webhook is accepted');
});

When('Notionが同じページの更新をもう一度署名付きで知らせる', async function (this: MeetUpWorld) {
  equal((await sim.notify(this.note!.pageId)).status, 200, 'a repeated webhook is accepted');
});

When('定期巡回が走る', async function (this: MeetUpWorld) {
  this.remember('swept', await sim.sweep());
});

When('定期巡回がもう一度走る', async function (this: MeetUpWorld) {
  await sim.sweep();
});

Then('定期巡回が会議を1件以上作った', function (this: MeetUpWorld) {
  const swept = this.recall<{ created: number }>('swept');
  check(swept.created >= 1, `the sweep created the meeting (created ${swept.created})`);
});

Then('ボードのリンクがNotionのページに1件だけ貼られる', async function (this: MeetUpWorld) {
  const note = this.note!;
  const links = await eventually('board link posted to the page', () => sim.boardLinks(note.pageId), (found) => found.length >= 1);
  equal(links.length, 1, 'exactly one board link posted into the Notion page');
  const url = (links[0] as { url: string }).url;
  this.remember('link', links[0]);
  this.meeting = { pageId: note.pageId, blockId: note.blockId, url, ...parseBoardUrl(url) } satisfies Meeting;
});

Then('貼られたリンクはNotionのページ上の囲みブロックである', function (this: MeetUpWorld) {
  check(this.recall<{ calloutBlockIds: string[] }>('link').calloutBlockIds.length > 0, 'the posted link is a callout block of the Notion page');
});

Then('Notionのページのボードのリンクは{int}件のままである', async function (this: MeetUpWorld, count: number) {
  equal((await sim.boardLinks(this.note!.pageId)).length, count, `still exactly ${count} board link`);
});

Then('会議のタイトルは{text}で、会議は進行中である', async function (this: MeetUpWorld, title: string) {
  const board = await snapshot(this.current);
  equal([board.meeting.title, board.meeting.status], [title, 'live'], 'the meeting carries the title of the note and is live');
});

When('秘密のパスを含まない宛先にNotionの通知を装った要求が届く', async function (this: MeetUpWorld) {
  this.remember('forged', await http('POST', `${BASE}/webhooks/notion/not-the-secret`, JSON.stringify({ type: 'page.content_updated' })));
});

Then('その要求は何も明かさずただの「見つかりません」として扱われる', function (this: MeetUpWorld) {
  equal(this.recall<{ status: number }>('forged').status, 404, 'a webhook posted to a path without the secret is a plain 404');
});
