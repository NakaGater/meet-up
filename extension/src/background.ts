// Stryker disable all: logic-free service-worker bootstrap (chrome.* wiring only); the relay it wires is tested in api.test.ts and wiring is smoke-tested in content.test.ts.
import { createRelay } from './api.js';
import { fromStorage, STORAGE_KEYS } from './config.js';

const relay = createRelay(
  (input, init) => fetch(input, init),
  async () => fromStorage(await chrome.storage.local.get(STORAGE_KEYS)),
  chrome.runtime.id,
);

// Third audit, X1: content scripts (which share a renderer with the page) cannot read the storage that holds the push token.
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // The relay itself refuses senders other than this extension's content script on a Notion page, and anything but its calls.
  void relay(message, sender).then(sendResponse);
  return true; // keep the channel open for the async response
});
