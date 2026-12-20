// Behavioural accessibility checks of the design system's components, in real headless Chromium against the built Storybook:
// keyboard operation, visible focus, focus trap and return, names / roles / states, error association,
// prefers-reduced-motion and target size (WCAG 2.2: 2.1.1, 2.4.3, 2.4.7, 2.5.8, 3.3.1, 3.3.2, 4.1.2).
// What these cannot judge (reading order in a screen reader, whether a name makes sense, zoom and reflow) is listed in the docs page.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { launch, openStory, serve, stories, THEMES } from './support.mjs';

let server;
let browser;
const all = stories();
before(async () => {
  server = await serve();
  browser = await launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

/** Opens a story and runs `body(page)`; closes it afterwards. */
async function inStory(id, theme, body, options) {
  const opened = await openStory(browser, server.origin, id, theme, options);
  try {
    await body(opened.page);
    assert.deepEqual(opened.problems, [], 'the story logged errors');
  } finally {
    await opened.close();
  }
}
const active = (page) => page.evaluate(() => ({ tag: document.activeElement?.tagName, role: document.activeElement?.getAttribute('role'), text: document.activeElement?.textContent?.trim(), id: document.activeElement?.id, label: document.activeElement?.getAttribute('aria-label') }));
const FOCUSABLE = '#storybook-root :is(button:not(:disabled), a[href], input:not(:disabled):not([type=hidden]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]))';

describe('every story: keyboard reach, visible focus, target size', () => {
  for (const theme of THEMES) {
    for (const story of all) {
      it(`${story.title} / ${story.name} [${theme}]`, async () => {
        await inStory(story.id, theme, async (page) => {
          const count = await page.locator(FOCUSABLE).count();
          // The focus colour as the page resolves it (the token), to compare with what the ring really is.
          const ring = await page.evaluate(() => {
            const probe = document.createElement('i');
            probe.style.color = 'var(--c-focus)';
            document.body.append(probe);
            const colour = getComputedStyle(probe).color;
            probe.remove();
            return colour;
          });
          const seen = new Set();
          for (let step = 0; step < count + 1; step++) {
            await page.keyboard.press('Tab');
            const info = await page.evaluate(() => {
              const el = document.activeElement;
              if (!el || el === document.body) return null;
              const style = getComputedStyle(el);
              const box = el.getBoundingClientRect();
              const inline = el.tagName === 'A' && el.closest('p, li') !== null && getComputedStyle(el).display === 'inline';
              const label = el.closest('label');
              const labelBox = label?.getBoundingClientRect();
              return { key: `${el.tagName}|${el.textContent?.trim()}|${el.getAttribute('aria-label')}|${el.id}`, outlineStyle: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth), outlineColor: style.outlineColor, width: Math.max(box.width, labelBox?.width ?? 0), height: Math.max(box.height, labelBox?.height ?? 0), inline, visible: box.width > 0 && box.height > 0 };
            });
            if (info === null) continue;
            if (seen.has(info.key)) break;
            seen.add(info.key);
            const where = `${info.key}`;
            assert.ok(info.outlineStyle !== 'none' && info.outlineWidth >= 2, `focus is not visible on ${where} (outline ${info.outlineStyle} ${info.outlineWidth}px)`);
            assert.equal(info.outlineColor, ring, `the focus ring of ${where} is not the focus token`);
            // WCAG 2.5.8: 24 x 24 CSS px, except a link inside a sentence.
            if (!info.inline) assert.ok(info.width >= 24 && info.height >= 24, `${where} is ${info.width}x${info.height}px (< 24x24)`);
          }
          assert.ok(seen.size >= Math.min(count, 1), 'no focusable element could be reached by Tab');
        });
      });
    }
  }
});

describe('Button', () => {
  for (const theme of THEMES) {
    it(`is a native button: Enter and Space press it, a disabled one is skipped, a loading one says it is busy [${theme}]`, async () => {
      await inStory('ui-button--states', theme, async (page) => {
        await page.evaluate(() => {
          window.__clicks = [];
          document.addEventListener('click', (event) => window.__clicks.push(event.target.closest('button')?.textContent?.trim()), true);
        });
        const first = page.getByRole('button', { name: '保存', exact: true }).first();
        await first.focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Space');
        assert.deepEqual(await page.evaluate(() => window.__clicks), ['保存', '保存']);
        const disabled = page.getByRole('button', { name: '保存（無効）' });
        assert.equal(await disabled.isDisabled(), true);
        await first.focus();
        await page.keyboard.press('Tab');
        assert.notEqual((await active(page)).text, '保存（無効）', 'a disabled button took the focus');
        const loading = page.getByRole('button', { name: '送信中' }).first();
        assert.equal(await loading.getAttribute('aria-busy'), 'true');
        assert.equal(await loading.isDisabled(), true);
      });
    });
  }
  it('a link made to look like a button is a link (role=link), reachable and pressable with Enter', async () => {
    await inStory('ui-button--as-link', 'light', async (page) => {
      const link = page.getByRole('link', { name: 'サインイン' });
      assert.equal(await link.getAttribute('class'), 'btn');
      await link.focus();
      assert.equal((await active(page)).tag, 'A');
    });
  });
});

describe('IconButton and ToolbarButton', () => {
  it('have an accessible name from `label` even though they show only an icon, and expose pressed state', async () => {
    await inStory('ui-iconbutton--close', 'light', async (page) => {
      assert.equal(await page.getByRole('button', { name: '閉じる' }).count(), 1);
    });
    await inStory('ui-iconbutton--toolbar', 'light', async (page) => {
      assert.equal(await page.getByRole('button', { name: 'コピー' }).count(), 1);
      assert.equal(await page.getByRole('button', { name: 'キーボードショートカット' }).getAttribute('aria-pressed'), 'true');
      assert.equal(await page.getByRole('button', { name: '使えない操作' }).isDisabled(), true);
    });
  });
});

describe('Field', () => {
  for (const theme of THEMES) {
    it(`ties label, hint and error to the control, and marks the invalid state [${theme}]`, async () => {
      await inStory('ui-field--with-error', theme, async (page) => {
        const input = page.getByLabel('表示名');
        assert.equal(await input.getAttribute('aria-invalid'), 'true');
        const described = (await input.getAttribute('aria-describedby')).split(' ');
        assert.equal(described.length, 2);
        const texts = await Promise.all(described.map((id) => page.locator(`[id="${id}"]`).textContent()));
        assert.deepEqual(texts.map((text) => text.trim()), ['20 文字まで', '表示名を入力してください。']);
        assert.equal(await page.locator(`[id="${described[1]}"]`).getAttribute('role'), 'alert');
        // the error is not colour alone: it is words (and a × mark), at 4.5:1 (axe checks that)
        assert.match(await page.locator(`[id="${described[1]}"]`).evaluate((el) => getComputedStyle(el, '::before').content), /×/);
      });
    });
  }
  it('a field without error or hint has neither aria-invalid nor aria-describedby', async () => {
    await inStory('ui-field--default', 'light', async (page) => {
      const input = page.getByLabel('表示名');
      assert.equal(await input.getAttribute('aria-invalid'), null);
      assert.equal(await input.getAttribute('aria-describedby'), null);
    });
  });
  it('a hidden label is still the accessible name, and disabled / read-only controls say so', async () => {
    await inStory('ui-field--hidden-label', 'light', async (page) => {
      assert.equal(await page.getByRole('textbox', { name: '内容' }).count(), 1);
      assert.equal(await page.locator('label.sr').count(), 1);
    });
    await inStory('ui-field--disabled', 'light', async (page) => assert.equal(await page.getByLabel('表示名').isDisabled(), true));
    await inStory('ui-field--read-only', 'light', async (page) => assert.equal(await page.getByLabel('会議のリンク').getAttribute('readonly'), ''));
  });
  it('a checkbox toggles with Space and its label is part of the click target', async () => {
    await inStory('ui-field--checkboxes', 'light', async (page) => {
      const box = page.getByRole('checkbox', { name: '未完了' });
      await box.focus();
      assert.equal(await box.isChecked(), false);
      await page.keyboard.press('Space');
      assert.equal(await box.isChecked(), true);
      await page.getByText('未完了').click();
      assert.equal(await box.isChecked(), false);
      assert.equal(await page.getByRole('checkbox', { name: '変更できない' }).isDisabled(), true);
    });
  });
});

describe('Dialog', () => {
  for (const theme of THEMES) {
    it(`takes the focus, keeps Tab and Shift+Tab inside, closes with Escape and gives the focus back [${theme}]`, async () => {
      await inStory('ui-dialog--with-opener', theme, async (page) => {
        const opener = page.getByRole('button', { name: '表示名を変更' });
        await opener.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: '表示名の変更' });
        assert.equal(await dialog.getAttribute('aria-modal'), 'true');
        await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'dialog', null, { timeout: 2000 }).catch(() => {});
        assert.equal(await dialog.evaluate((el) => el === document.activeElement), true, 'the dialog does not hold the focus');
        for (let i = 0; i < 8; i++) {
          await page.keyboard.press('Tab');
          assert.equal(await dialog.evaluate((el) => el.contains(document.activeElement)), true, `Tab left the dialog at step ${i}`);
        }
        for (let i = 0; i < 8; i++) {
          await page.keyboard.press('Shift+Tab');
          assert.equal(await dialog.evaluate((el) => el.contains(document.activeElement)), true, `Shift+Tab left the dialog at step ${i}`);
        }
        await page.keyboard.press('Escape');
        assert.equal(await page.getByRole('dialog').count(), 0);
        await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '表示名を変更', null, { timeout: 2000 }).catch(() => {});
        assert.equal((await active(page)).text, '表示名を変更', 'the focus did not return to the opener');
        // the × button closes it too and also returns the focus
        await page.keyboard.press('Enter');
        await page.getByRole('button', { name: '閉じる' }).click();
        assert.equal(await page.getByRole('dialog').count(), 0);
        await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '表示名を変更', null, { timeout: 2000 }).catch(() => {});
        assert.equal((await active(page)).text, '表示名を変更');
      });
    });
  }
  it('has a heading and a named close button', async () => {
    await inStory('ui-dialog--open', 'light', async (page) => {
      assert.equal(await page.getByRole('heading', { name: '表示名の変更' }).count(), 1);
      assert.equal(await page.getByRole('button', { name: '閉じる' }).count(), 1);
    });
  });
});

describe('ConfirmGroup', () => {
  it('is a named group; the first press asks, Enter on the confirming button does it, Cancel goes back', async () => {
    await inStory('ui-confirmgroup--two-step', 'light', async (page) => {
      await page.getByRole('button', { name: 'アカウントを削除' }).focus();
      await page.keyboard.press('Enter');
      const group = page.getByRole('group', { name: 'アカウントの削除の確認' });
      assert.equal(await group.count(), 1);
      await page.getByRole('button', { name: 'やめる' }).focus();
      await page.keyboard.press('Space');
      assert.equal(await page.getByRole('group').count(), 0);
      await page.getByRole('button', { name: 'アカウントを削除' }).click();
      await page.getByRole('button', { name: '削除する' }).focus();
      await page.keyboard.press('Enter');
      assert.equal(await page.getByRole('status').textContent(), '削除しました。');
    });
  });
  it('a busy group cannot be pressed twice', async () => {
    await inStory('ui-confirmgroup--variants', 'light', async (page) => {
      const busy = page.getByRole('group', { name: '処理中' });
      assert.equal(await busy.getByRole('button', { name: '外す' }).isDisabled(), true);
      assert.equal(await busy.getByRole('button', { name: 'やめる' }).isDisabled(), true);
    });
  });
});

describe('Menu', () => {
  for (const theme of THEMES) {
    it(`opens on the first item, moves with the arrow keys (wrapping), closes with Escape and returns the focus [${theme}]`, async () => {
      await inStory('ui-menu--closed', theme, async (page) => {
        const toggle = page.getByRole('button', { name: 'その他の操作' });
        assert.equal(await toggle.getAttribute('aria-haspopup'), 'menu');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await toggle.focus();
        await page.keyboard.press('Enter');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        const menu = page.getByRole('menu', { name: 'その他の操作' });
        assert.equal(await menu.count(), 1);
        // the focus moves in an effect, a moment after the menu is drawn
        await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem', null, { timeout: 2000 });
        assert.equal((await active(page)).text, '元に戻す');
        await page.keyboard.press('ArrowDown');
        // "やり直す" is disabled and so skipped
        assert.equal((await active(page)).text, 'Markdown をコピー');
        await page.keyboard.press('ArrowDown');
        assert.equal((await active(page)).text, '元に戻す', 'the focus did not wrap to the first item');
        await page.keyboard.press('ArrowUp');
        assert.equal((await active(page)).text, 'Markdown をコピー', 'the focus did not wrap to the last item');
        await page.keyboard.press('Escape');
        assert.equal(await menu.count(), 0);
        assert.equal((await active(page)).label, 'その他の操作', 'the focus did not return to the button');
      });
    });
  }
  it('picking an item closes the menu and returns the focus; the items are menuitems; a click elsewhere closes it', async () => {
    await inStory('ui-menu--open', 'light', async (page) => {
      assert.equal(await page.getByRole('menuitem').count(), 3);
      await page.getByRole('menuitem', { name: '元に戻す' }).click();
      assert.equal(await page.getByRole('menu').count(), 0);
      assert.equal((await active(page)).label, 'その他の操作');
      await page.getByRole('button', { name: 'その他の操作' }).click();
      assert.equal(await page.getByRole('menu').count(), 1);
      await page.mouse.click(5, 5);
      assert.equal(await page.getByRole('menu').count(), 0);
    });
  });
});

describe('Tabs', () => {
  for (const theme of THEMES) {
    it(`only the selected tab is in the Tab order; Left / Right / Home / End move and select; each tab controls its panel [${theme}]`, async () => {
      await inStory('ui-tabs--side-panel', theme, async (page) => {
        const tabs = page.getByRole('tab');
        assert.equal(await tabs.count(), 3);
        assert.deepEqual(await tabs.evaluateAll((els) => els.map((el) => [el.getAttribute('aria-selected'), el.tabIndex])), [['true', 0], ['false', -1], ['false', -1]]);
        await tabs.first().focus();
        await page.keyboard.press('ArrowRight');
        assert.equal((await active(page)).text, '文字起こし');
        assert.equal(await page.getByRole('tab', { name: '文字起こし' }).getAttribute('aria-selected'), 'true');
        assert.match(await page.getByRole('tabpanel').textContent(), /発話を選ぶと/);
        await page.keyboard.press('End');
        assert.equal((await active(page)).text, 'ここまで');
        await page.keyboard.press('ArrowRight');
        assert.equal((await active(page)).text, '要確認', 'the focus did not wrap');
        await page.keyboard.press('ArrowLeft');
        assert.equal((await active(page)).text, 'ここまで');
        await page.keyboard.press('Home');
        assert.equal((await active(page)).text, '要確認');
        // Tab leaves the tab list for the panel's next control instead of walking through the tabs
        await page.keyboard.press('Tab');
        assert.equal((await active(page)).label, 'パネルを閉じる');
        const selected = page.getByRole('tab', { selected: true });
        const panel = page.getByRole('tabpanel');
        assert.equal(await panel.getAttribute('id'), await selected.getAttribute('aria-controls'));
        assert.equal(await panel.getAttribute('aria-labelledby'), await selected.getAttribute('id'));
        assert.equal(await page.getByRole('tablist').getByRole('button').count(), 0, 'the close button must not sit inside the tablist');
      });
    });
  }
});

describe('Spinner, Banner, Notice, Badge, Link, Wordmark', () => {
  it('a standalone spinner is announced with a name; one inside a button is decorative', async () => {
    await inStory('ui-spinner--standalone', 'light', async (page) => assert.equal(await page.getByRole('status', { name: '読み込み中' }).count(), 1));
    await inStory('ui-button--states', 'light', async (page) => {
      assert.equal(await page.locator('.btn .ui-spinner[aria-hidden="true"]').count() > 0, true);
      assert.equal(await page.locator('.btn .ui-spinner[role]').count(), 0);
    });
  });
  it('banners and notices carry the right live role (alert at once, status politely)', async () => {
    await inStory('ui-banner--tones', 'light', async (page) => {
      assert.equal(await page.getByRole('alert').count(), 1);
      assert.equal(await page.getByRole('status').count(), 3);
    });
    await inStory('ui-banner--notices', 'light', async (page) => {
      assert.equal(await page.getByRole('alert').count(), 1);
      assert.equal(await page.getByRole('status').count(), 2);
    });
  });
  it('a badge is words, not colour alone: every tone has text (or visually hidden text)', async () => {
    await inStory('ui-badge--tones', 'light', async (page) => {
      const names = await page.locator('.bd').evaluateAll((els) => els.map((el) => el.textContent.trim()));
      assert.deepEqual(names, ['要確認', '確認済み', '未回答', '編集済み']);
    });
  });
  it('links are underlined (not told apart by colour alone), and an external link opens safely', async () => {
    await inStory('ui-link--in-text', 'light', async (page) => {
      for (const link of await page.getByRole('link').all()) assert.match(await link.evaluate((el) => getComputedStyle(el).textDecorationLine), /underline/);
      const external = page.getByRole('link', { name: 'Notion のページ' });
      assert.equal(await external.getAttribute('target'), '_blank');
      assert.equal(await external.getAttribute('rel'), 'noopener noreferrer');
    });
  });
  it('the wordmark mark alone is decorative; the name comes from the text beside it', async () => {
    await inStory('ui-wordmark--variants', 'light', async (page) => {
      assert.equal(await page.locator('.brand svg[aria-hidden="true"]').count(), 1);
      assert.equal(await page.locator('.wordmark-name').count(), 1);
    });
  });
});

describe('prefers-reduced-motion', () => {
  it('animations run normally by default', async () => {
    await inStory('ui-spinner--standalone', 'light', async (page) => {
      const style = await page.locator('.ui-spinner').evaluate((el) => ({ duration: getComputedStyle(el).animationDuration, count: getComputedStyle(el).animationIterationCount }));
      assert.deepEqual(style, { duration: '1.6s', count: 'infinite' });
    });
  });
  for (const id of ['ui-spinner--standalone', 'ui-button--states', 'ui-dialog--open', 'ui-menu--open', 'ui-banner--tones']) {
    it(`no animation outlasts a millisecond when the person asks for reduced motion (${id})`, async () => {
      await inStory(
        id,
        'light',
        async (page) => {
          const offenders = await page.evaluate(() =>
            [...document.querySelectorAll('*, *::before, *::after')].flatMap((el) => {
              const style = getComputedStyle(el);
              const durations = [style.animationDuration, style.transitionDuration].flatMap((value) => value.split(',').map((part) => parseFloat(part) * (part.trim().endsWith('ms') ? 0.001 : 1)));
              return durations.some((seconds) => seconds > 0.001) || (style.animationName !== 'none' && style.animationIterationCount !== '1') ? [`${el.tagName}.${el.className}`] : [];
            }),
          );
          assert.deepEqual(offenders, []);
        },
        { reducedMotion: true },
      );
    });
  }
});
