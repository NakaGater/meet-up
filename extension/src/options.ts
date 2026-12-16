// Stryker disable all: logic-free options-page DOM wiring (form <-> chrome.storage); normalisation and permission-pattern logic live in config.ts and are mutation-tested there.
import { DEFAULT_SELECTORS, fromStorage, normalizeSettings, originPattern, STORAGE_KEYS, toStorage, type Settings } from './config.js';

const field = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
const SELECTOR_KEYS = ['root', 'recording', 'line', 'title'] as const;

const fill = (settings: Settings): void => {
  field('apiBase').value = settings.apiBase;
  field('pushToken').value = settings.pushToken;
  for (const key of SELECTOR_KEYS) field(key).value = settings.selectors[key];
};

const say = (message: string): void => {
  document.getElementById('message')!.textContent = message;
};

document.getElementById('form')!.addEventListener('submit', (event) => {
  event.preventDefault();
  const settings = normalizeSettings({
    apiBase: field('apiBase').value,
    pushToken: field('pushToken').value,
    selectors: Object.fromEntries(SELECTOR_KEYS.map((key) => [key, field(key).value])),
  });
  const pattern = originPattern(settings.apiBase);
  if (pattern === '') return say('Board URL must be an https:// URL (http:// only for localhost).');
  // Must be requested synchronously inside the click/submit gesture.
  void chrome.permissions
    .request({ origins: [pattern] })
    .then(async (granted) => {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      await chrome.storage.local.set(toStorage(settings));
      fill(settings);
      say(granted ? 'Saved. Reload open Notion tabs to apply.' : `Saved, but access to ${pattern} was denied - pushes will fail.`);
    })
    .catch((error: unknown) => say(String(error)));
});

document.getElementById('reset')!.addEventListener('click', () => {
  for (const key of SELECTOR_KEYS) field(key).value = DEFAULT_SELECTORS[key];
  say('Default selectors restored (not saved yet).');
});

void chrome.storage.local.get(STORAGE_KEYS).then((stored) => fill(fromStorage(stored)));
