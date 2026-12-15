// Stryker disable all: logic-free service-worker bootstrap (chrome.* wiring only); the relay it wires is tested in api.test.ts and wiring is smoke-tested in content.test.ts.
import { createRelay, type ApiRequest } from './api.js';
import { normalizeSettings } from './config.js';

const relay = createRelay(
  (input, init) => fetch(input, init),
  async () => normalizeSettings((await chrome.storage.local.get('settings')).settings),
);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void relay(message as ApiRequest).then(sendResponse);
  return true; // keep the channel open for the async response
});
