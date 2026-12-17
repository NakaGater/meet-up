/**
 * Slack huddles as a meeting source: H1 a huddle starts and its transcript fills the board live, H2 the huddle
 * ends, H3 late notes and a huddle without notes, H4 the same huddle delivered twice. The huddle is played by the
 * Slack simulator (/dev/slack/*); the real events route, gateway and tick chain run against it.
 */
import { DEMO_SCRIPT } from '../src/local/demo-script.js';
import { absent, equal, http, visible } from './harness.js';
import {
  BASE, boardWhere, cardOf, cardText, endHuddle, huddleSay, lines, live, slackLinks, snapshot, startHuddle, topicBlock, card,
  type Scenario,
} from './world.js';

const TOPIC1 = 'リリース時期';

export const slack: Scenario[] = [
  {
    id: 'H1',
    title: 'Slack huddle: starting it creates a board and replies with its link; lines said in the huddle become cards, live',
    async run(env) {
      const huddle = await startHuddle({ name: '設計レビュー' });
      const board = await snapshot(huddle);
      equal([board.meeting.title, board.meeting.status], ['設計レビュー', 'live'], 'the board carries the huddle name and is live');
      const page = await env.open(huddle, { name: '佐藤', view: 'outline' });
      await visible(page.getByRole('banner').getByRole('heading', { name: '設計レビュー', level: 1 }), 'the board header shows the huddle name');
      await visible(page.getByRole('banner').getByText('LIVE'), 'the LIVE pill');
      await page.evaluate(() => ((window as unknown as { __stillHere: boolean }).__stillHere = true));

      await huddleSay(huddle, ...lines(1, 3));
      await visible(topicBlock(page, TOPIC1), 'the topic from the huddle');
      await huddleSay(huddle, ...lines(4, 5));
      await visible(card(page, '選択肢', cardText(4)), 'option A, said in the huddle');
      await visible(card(page, '選択肢', cardText(5)), 'option B, said in the huddle');
      equal(await page.evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere), true, 'the page was never reloaded');
    },
  },
  {
    id: 'H2',
    title: 'Slack huddle: when the huddle ends the board shows the meeting as ended',
    async run(env) {
      const huddle = await startHuddle({ name: '終了の確認' });
      await huddleSay(huddle, ...lines(1, 5));
      await boardWhere(huddle, 'the lines digested', cardOf(5));
      const page = await env.open(huddle, { name: '佐藤', view: 'outline' });
      await visible(page.getByRole('banner').getByText('LIVE'), 'the board is live while the huddle runs');
      await endHuddle(huddle);
      await boardWhere(huddle, 'the meeting ended', (board) => board.meeting.status === 'ended');
      await visible(page.getByRole('banner').getByText('終了', { exact: true }), 'the ended pill');
      await visible(page.getByText('この会議は終了しました。AI による更新は止まっています。'), 'the ended banner');
      await visible(card(page, '選択肢', cardText(4)), 'the cards of the huddle are kept');
    },
  },
  {
    id: 'H3',
    title: 'Slack huddle: transcript that only arrives after the end still fills the board; a huddle without notes gives an empty board and no error',
    async run(env) {
      // Notes (and with them the transcript) show up only once the huddle is over.
      const late = await startHuddle({ name: '後から届く文字起こし', late: true });
      await huddleSay(late, ...lines(1, 5));
      equal(live(await snapshot(late)).length, 0, 'nothing is on the board while the notes are not there');
      await endHuddle(late);
      await boardWhere(late, 'the late transcript filled the board', cardOf(5));
      const page = await env.open(late, { name: '佐藤', view: 'outline' });
      await visible(card(page, '選択肢', cardText(4)), 'a card of the late transcript is shown');
      await boardWhere(late, 'the meeting ended', (board) => board.meeting.status === 'ended');

      // No AI notes at all: there is no transcript, the board stays empty and nothing fails.
      const bare = await startHuddle({ name: 'ノートなし', notes: 'off' });
      await huddleSay(bare, ...lines(1, 3));
      await endHuddle(bare);
      await boardWhere(bare, 'the meeting ended without notes', (board) => board.meeting.status === 'ended');
      equal(live(await snapshot(bare)).length, 0, 'a huddle without notes has no cards');
      const empty = await env.open(bare, { name: '鈴木', view: 'outline' });
      await visible(empty.getByRole('banner').getByRole('heading', { name: 'ノートなし', level: 1 }), 'the board opens');
      await visible(empty.getByText('この会議は終了しました。AI による更新は止まっています。'), 'the ended banner');
      await absent(empty.getByText(/読み込めませんでした|エラー/), 'an error message');
    },
  },
  {
    id: 'H4',
    title: 'Slack huddle: delivering the same huddle again (a later event for it) creates no second board and no second link',
    async run() {
      const huddle = await startHuddle({ name: '二重配信' });
      await huddleSay(huddle, ...lines(1, 3));
      // Slack delivers every later change of the huddle message as one more event of the same huddle.
      await endHuddle(huddle);
      await endHuddle(huddle);
      await boardWhere(huddle, 'the meeting ended', (board) => board.meeting.status === 'ended');
      equal((await slackLinks(huddle)).length, 1, 'still exactly one board link in the huddle thread');
      const state = await http('GET', `${BASE}/dev/state`);
      const mine = (state.body.slackLinks as Array<{ text: string }>).filter((reply) => reply.text.includes(`/m/${huddle.meetingId}/`));
      equal(mine.length, 1, 'the board of this huddle is linked once');
      equal((await snapshot(huddle)).meeting.title, '二重配信', 'the one board is the huddle board');
    },
  },
];
