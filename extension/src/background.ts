// Stryker disable all: logic-free service-worker bootstrap (chrome.* wiring only); the relay it wires is tested in api.test.ts and wiring is smoke-tested in content.test.ts.
import { createRelay } from './api.js';
import { normalizeSettings } from './config.js';

const relay = createRelay(
  (input, init) => fetch(input, init),
  async () => normalizeSettings((await chrome.storage.local.get('settings')).settings),
  chrome.runtime.id,
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // The relay itself refuses senders other than this extension and anything but its three API calls.
  void relay(message, sender).then(sendResponse);
  return true; // keep the channel open for the async response
});
