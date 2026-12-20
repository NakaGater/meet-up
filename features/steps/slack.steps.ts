/** Steps about Slack huddles as a meeting source (played by the Slack simulator of the local server). */
import { Then, When } from '@cucumber/cucumber';
import { check, equal, http } from '../support/harness.js';
import { BASE, endHuddle, slackLinks } from '../support/app.js';
import { startHuddle } from '../support/app.js';
import type { MeetUpWorld } from '../support/world.js';

/** A huddle (with its AI notes, or with notes that come after it, or none) starts and the board link is replied in its thread. */
When(/^(AIノートのない|文字起こしがハドルのあとで届く)?Slackのハドル「([^」]*)」が始まり、ボードのリンクがスレッドに返信される$/, async function (this: MeetUpWorld, kind: string | undefined, name: string) {
  this.huddle = await startHuddle({ name, ...(kind === 'AIノートのない' ? { notes: 'off' as const } : {}), ...(kind ? (kind.startsWith('文字') ? { late: true } : {}) : {}) });
});

const huddleOf = (world: MeetUpWorld) => {
  check(world.huddle, 'a Slack huddle has been started in this scenario');
  return world.huddle;
};

/** Slack delivers every later change of the huddle message as one more event of the same huddle. */
When(/^ハドルが終わる(、Slackが同じハドルの通知をもう一度届ける)?$/, async function (this: MeetUpWorld, again: string | undefined) {
  await endHuddle(huddleOf(this));
  if (again) await endHuddle(huddleOf(this));
});

Then('ハドルのスレッドのボードのリンクは1件のままである', async function (this: MeetUpWorld) {
  equal((await slackLinks(huddleOf(this))).length, 1, 'still exactly one board link in the huddle thread');
});

Then('このハドルのボードへのリンクは、Slack全体でも1回しか返信されていない', async function (this: MeetUpWorld) {
  const state = await http('GET', `${BASE}/dev/state`);
  const mine = (state.body.slackLinks as Array<{ text: string }>).filter((reply) => reply.text.includes(`/m/${huddleOf(this).meetingId}/`));
  equal(mine.length, 1, 'the board of this huddle is linked once');
});
