/** Steps about presence and hostile display names. */
import { Then, When } from '@cucumber/cucumber';
import { equal } from '../../e2e/harness.js';
import { byText, issueFrame, snapshot } from '../../e2e/world.js';
import type { MeetUpWorld } from '../support/world.js';

When('{person}がマップで論点の枠{text}の決定の確認で{text}を押す', async function (this: MeetUpWorld, name: string, question: string, button: string) {
  await issueFrame(this.page(name), question).getByRole('group', { name: '決定の確認' }).getByRole('button', { name: button }).click();
});

Then('論点{text}を確定した人の名前は{person}のまま保存されている', async function (this: MeetUpWorld, question: string, who: string) {
  equal(byText(await snapshot(this.current), question).confirmedBy, who, 'the name is stored verbatim');
});

Then('{person}の画面には名前から作られた要素もイベント属性もない', async function (this: MeetUpWorld, name: string) {
  equal(await this.page(name).locator('img[src="x"]').count(), 0, 'no element was injected through the name');
  equal(await this.page(name).locator('[onerror]').count(), 0, 'no event handler attribute was injected');
});
