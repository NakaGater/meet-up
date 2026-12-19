/** Small browser helpers of the keyboard and focus steps (the old suite keeps the same helpers privately in e2e/v2.ts). */
import { check, eventually } from '../../e2e/harness.js';
import type { Page } from '../../e2e/harness.js';

/** The editor takes the focus a moment after it appears; keys pressed before that would go to the card behind it. */
export async function focusInEditor(page: Page): Promise<void> {
  await eventually('the focus to move into the editor', () => page.evaluate(() => Boolean(document.activeElement?.closest('form'))), (inside) => inside === true);
}

/** What the focused element is called for a person: its aria-label, its label or its text. */
export async function activeLabel(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    const labelled = (el as HTMLInputElement | null)?.labels?.[0]?.textContent?.trim();
    return el ? (el.getAttribute('aria-label') ?? (labelled || (el.textContent ?? '').trim())) : '';
  });
}

/** Presses Tab until the focused element is labelled `label` (fails after `max` presses). */
export async function tabTo(page: Page, label: string | RegExp, max = 300): Promise<void> {
  const matches = (value: string): boolean => (typeof label === 'string' ? value === label : label.test(value));
  for (let presses = 0; presses < max; presses++) {
    if (matches(await activeLabel(page))) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`keyboard: Tab never reached "${String(label)}" in ${max} presses (focus is on "${await activeLabel(page)}")`);
}

/** Interactive elements without an accessible name, as the browser computes them (the ARIA snapshot omits the quotes then). */
export async function unnamedInteractive(page: Page): Promise<string[]> {
  const snapshotText: string = await page.locator('body').ariaSnapshot();
  const roles = 'button|link|textbox|checkbox|combobox|slider|tab|menuitem|radio|switch|spinbutton|searchbox|option';
  const bare = new RegExp(`^\\s*- (?:${roles})(?: \\[[^\\]]*\\])*(?::|$)`);
  return snapshotText.split('\n').filter((line) => bare.test(line));
}

/** A point of the map canvas where nothing but the background is (for placing a sticky note). */
export async function emptyPoint(page: Page): Promise<{ x: number; y: number }> {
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
