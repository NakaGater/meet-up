/** Steps about re-issuing the link and deleting the meeting. */
import { Then, When } from '@cucumber/cucumber';
import { check, equal, eventually, http, visible } from '../../e2e/harness.js';
import { BASE, authHeader, op, parseBoardUrl, sim, snapshot, type Meeting } from '../../e2e/world.js';
import type { MeetUpWorld } from '../support/world.js';

const refusal = (status: number): boolean => [401, 403, 404].includes(status);
const freshOf = (world: MeetUpWorld): Meeting => world.recall<Meeting>('fresh');

Then('古いリンクは今までどおり使える', async function (this: MeetUpWorld) {
  equal((await snapshot(this.current)).meeting.id, this.current.meetingId, 'cancelling keeps the old link working');
});

Then('Notionのページの囲みに新しいリンクが貼り替えられる', async function (this: MeetUpWorld) {
  const old = this.current;
  const links = await eventually('the Notion callout carries the new link', () => sim.boardLinks(old.pageId), (found) => found.length === 1 && found[0]!.url !== old.url);
  const url = (links[0] as { url: string }).url;
  this.remember('fresh', { ...old, ...parseBoardUrl(url), url } satisfies Meeting);
});

Then('新しい鍵が発行されている', function (this: MeetUpWorld) {
  check(freshOf(this).key !== this.current.key, 'a new key was made');
});

Then('再発行した{person}のブラウザは新しいリンクに移っている', async function (this: MeetUpWorld, name: string) {
  const fresh = freshOf(this);
  await eventually('the re-issuing browser moved to the new link', async () => this.page(name).url(), (url) => url.includes(fresh.key));
});

Then('古い鍵では会議のデータを読めない', async function (this: MeetUpWorld) {
  const old = await http('GET', `${BASE}/api/meetings/${this.current.meetingId}`, undefined, authHeader(this.current.key));
  check(refusal(old.status), `the old key is refused (got ${old.status})`);
});

When('古いリンクを{person}が開く', async function (this: MeetUpWorld, name: string) {
  this.pages.set(name, await this.env.open(this.current, { name, board: false }));
});

When('新しいリンクを{person}が開く', async function (this: MeetUpWorld, name: string) {
  this.pages.set(name, await this.env.open(freshOf(this), { name, view: 'outline' }));
});

Then('新しい鍵で読んだ会議のタイトルは{text}である', async function (this: MeetUpWorld, title: string) {
  equal((await snapshot(freshOf(this))).meeting.title, title, 'the new key reads the meeting through the API');
});

/* ---------- deleting ---------- */

const dangerZone = (world: MeetUpWorld, name: string) => world.page(name).getByRole('dialog', { name: '共有' }).getByRole('region', { name: '危険な操作' });
const deleteButton = (world: MeetUpWorld, name: string) => dangerZone(world, name).getByRole('button', { name: '完全に削除する' });

Then('{person}の共有ダイアログの危険な操作に{text}ボタンがあり、タイトルを入力するまで押せない', async function (this: MeetUpWorld, name: string, _button: string) {
  await visible(deleteButton(this, name), 'the delete button');
  equal(await deleteButton(this, name).isDisabled(), true, 'deleting is disabled until the title is typed');
});

When('{person}が共有ダイアログの確認欄に{text}を入力する', async function (this: MeetUpWorld, name: string, text: string) {
  await dangerZone(this, name).getByLabel(/確認のため/).fill(text);
});

Then('{person}の共有ダイアログの{text}ボタンはまだ押せない', async function (this: MeetUpWorld, name: string, _button: string) {
  equal(await deleteButton(this, name).isDisabled(), true, 'a different title does not enable it');
});

When('{person}が共有ダイアログの確認欄に{text}を入力して{text}を押す', async function (this: MeetUpWorld, name: string, title: string, _button: string) {
  await dangerZone(this, name).getByLabel(/確認のため/).fill(title);
  await deleteButton(this, name).click();
});

Then('Notionのページから囲みが消える', async function (this: MeetUpWorld) {
  await eventually('the Notion callout is removed', () => sim.boardLinks(this.current.pageId), (found) => found.length === 0);
});

Then('新旧どちらの鍵で読んでも、会議のデータは{text}と答えられる', async function (this: MeetUpWorld, _word: string) {
  for (const key of [freshOf(this).key, this.current.key]) {
    const gone = await http('GET', `${BASE}/api/meetings/${this.current.meetingId}`, undefined, authHeader(key));
    equal(gone.status, 404, 'the API answers 404 for a deleted meeting');
  }
});

Then('削除された会議への書き込みも拒否される', async function (this: MeetUpWorld) {
  equal((await op(freshOf(this), { op: 'add', kind: 'note', text: 'x' })).status, 404, 'writes are refused too');
});

Then('{person}の画面に見出し{text}または{text}が表示される', async function (this: MeetUpWorld, name: string, first: string, second: string) {
  await visible(this.page(name).getByRole('heading', { name: new RegExp(`${first}|${second}`) }), 'the other participants lose the board too');
});

Then('録音が続いていても、削除された会議は定期巡回で作り直されない', async function (this: MeetUpWorld) {
  // Detection must not bring the meeting back while its note is still recording.
  equal((await sim.boardLinks(this.current.pageId)).length, 0, 'the sweep does not re-create a deleted meeting');
});
