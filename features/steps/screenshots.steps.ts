/** Steps of the documentation screenshots (docs/assets/screenshots, or E2E_SHOTS_DIR): the scene is checked, then photographed. */
import { When } from '@cucumber/cucumber';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { absent, visible } from '../support/harness.js';
import { SHOTS } from '../support/app.js';
import type { MeetUpWorld } from '../support/world.js';

When('{person}の画面を{text}としてドキュメント用に撮影する', async function (this: MeetUpWorld, name: string, file: string) {
  const page = this.page(name);
  // Highlights of fresh changes ("更新") fade after a moment; shoot the calm board.
  await absent(page.locator('[data-pulse]'), 'change highlights');
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${file}.png`) });
});

When('{person}がタイムラインの最後の印を押す（「撤回：」があればそれ、なければ「仮決定：」）', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  const mark = page.getByRole('button', { name: /撤回：|仮決定：/ });
  await visible(mark.last(), 'a mark on the timeline');
  const reverted = page.getByRole('button', { name: /撤回：/ });
  await ((await reverted.count()) > 0 ? reverted.last() : mark.last()).click();
});
