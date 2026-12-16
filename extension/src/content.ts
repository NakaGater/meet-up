// Stryker disable all: logic-free content-script bootstrap (MutationObserver/timer/chrome.* wiring only); every module it wires is mutation-tested and the wiring is smoke-tested in content.test.ts.
import { createApi, SETTINGS_REQUEST, type ApiResponse } from './api.js';
import { coalesce } from './coalesce.js';
import { END_GRACE_MS, normalizePageSettings } from './config.js';
import { extract } from './extract.js';
import { createPanel } from './panel.js';
import { createSession } from './session.js';

void (async () => {
  // Third audit, X1: the page context never reads storage (it is closed to content scripts); the background
  // hands over the non-secret settings and keeps the push token to itself.
  const answer = (await chrome.runtime.sendMessage(SETTINGS_REQUEST)) as ApiResponse | undefined;
  const { selectors, boardOrigin } = normalizePageSettings(answer?.body);
  const panel = createPanel(document, { copy: (text) => void navigator.clipboard.writeText(text) });
  const session = createSession({
    read: () => extract(document, selectors),
    api: createApi(async (request) => (await chrome.runtime.sendMessage(request)) as ApiResponse, boardOrigin),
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
