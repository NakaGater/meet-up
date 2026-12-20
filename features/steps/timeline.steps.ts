/** Steps about the timeline (replay) and what clearing the history leaves behind. */
import { Then, When } from '@cucumber/cucumber';
import { check, equal, http } from '../support/harness.js';
import { BASE, authHeader, live, snapshot } from '../support/app.js';
import type { MeetUpWorld } from '../support/world.js';

const slider = (world: MeetUpWorld, name: string) => world.page(name).getByRole('slider', { name: /^会議の時間/ });

Then('{person}のタイムラインには3件以上の変更があり、再生位置は最新にある', async function (this: MeetUpWorld, name: string) {
  const last = this.remember('last', Number(await slider(this, name).getAttribute('aria-valuemax')));
  check(last >= 2, `the history holds several changes (${last + 1})`);
  equal(await slider(this, name).getAttribute('aria-valuenow'), String(last), 'the playhead is at the live end');
});

When('{person}が{text}キーで最新の一つ手前まで進める', async function (this: MeetUpWorld, name: string, key: string) {
  for (let step = 0; step < this.recall<number>('last') - 1; step++) await this.page(name).keyboard.press(key);
});

Then('{person}のタイムラインの再生位置は{text}にある', async function (this: MeetUpWorld, name: string, where: string) {
  equal(await slider(this, name).getAttribute('aria-valuenow'), where === '最初の変更' ? '0' : String(this.recall<number>('last')), `the playhead is at ${where}`);
});

When('ボードのカードの数を覚えておく', async function (this: MeetUpWorld) {
  this.remember('cards', live(await snapshot(this.current)).length);
});

Then('ボードのカードの数は変わっていない', async function (this: MeetUpWorld) {
  equal(live(await snapshot(this.current)).length, this.recall('cards'), 'the board is untouched');
});

Then('サーバーに保存された履歴は空である', async function (this: MeetUpWorld) {
  const events = await http('GET', `${BASE}/api/meetings/${this.current.meetingId}/events`, undefined, authHeader(this.current.key));
  equal(events.body.events.length, 0, 'the stored history is gone');
});
