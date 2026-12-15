// Stryker disable all: logic-free content-script bootstrap (MutationObserver/timer/chrome.* wiring only); every module it wires is mutation-tested and the wiring is smoke-tested in content.test.ts.
import { createApi, type ApiResponse } from './api.js';
import { coalesce } from './coalesce.js';
import { END_GRACE_MS, normalizeSettings } from './config.js';
import { extract } from './extract.js';
import { createPanel } from './panel.js';
import { createSession } from './session.js';

void (async () => {
  const { selectors } = normalizeSettings((await chrome.storage.local.get('settings')).settings);
  const panel = createPanel(document, { copy: (text) => void navigator.clipboard.writeText(text) });
  const session = createSession({
    read: () => extract(document, selectors),
    api: createApi(async (request) => (await chrome.runtime.sendMessage(request)) as ApiResponse),
    now: Date.now,
    onStatus: panel.render,
    endGraceMs: END_GRACE_MS,
  });
  const tick = (): void => void session.tick();
  new MutationObserver(coalesce(tick, 1000, setTimeout)).observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  setInterval(tick, 5000); // retries + grace-period expiry even when the page is quiet
  tick();
})();
