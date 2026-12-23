/**
 * Which language a page speaks, and the words in it. One per page: Japanese until the page says otherwise
 * (the board does, from what the person chose or what their browser asks for; other pages stay Japanese).
 * Nothing of it is sent anywhere.
 */
import type { StorageLike } from '../prefs.js';
import { en } from './en.js';
import { ja, type Messages } from './ja.js';

export type Lang = 'ja' | 'en';
/** The languages on offer, each named in itself. */
export const LANGUAGES: ReadonlyArray<readonly [Lang, string]> = [
  ['ja', '日本語'],
  ['en', 'English'],
];
const CATALOGUES: Record<Lang, Messages> = { ja, en };
const KEY = 'meetup.lang';

/**
 * The person's stored choice; else Japanese when any of the languages they ask for is Japanese, English when
 * none is; Japanese when nothing is known.
 */
export function resolveLang(stored: string, preferred: readonly string[]): Lang {
  const chosen = LANGUAGES.find(([lang]) => lang === stored);
  if (chosen) return chosen[0];
  if (preferred.length === 0) return 'ja';
  return preferred.some((tag) => tag.toLowerCase().startsWith('ja')) ? 'ja' : 'en';
}

/** The stored choice ('' = none, or storage is unavailable). */
export function storedLang(storage: StorageLike): string {
  try {
    return storage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}

export function storeLang(storage: StorageLike, lang: Lang): void {
  try {
    storage.setItem(KEY, lang);
  } catch {
    // Storage unavailable: the choice lasts for this page only.
  }
}

let current: Lang = 'ja';
const listeners = new Set<() => void>();

/** The page's language as a small store (`useStoreState(language)` follows it). */
export const language = {
  getState: (): Lang => current,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  set(next: Lang): void {
    current = next;
    listeners.forEach((listener) => listener());
  },
};

/** The words in the page's language. Read them while rendering, never into a constant. */
export function t(): Messages {
  return CATALOGUES[current];
}

/**
 * A table (object or list) whose entries are read in the page's language each time they are looked at, so it
 * can be declared once. `pick` must give the same keys for every language (the types see to that).
 */
export function localized<T extends object>(pick: (messages: Messages) => T): T {
  const sample = pick(ja);
  const table = (Array.isArray(sample) ? [] : {}) as T;
  for (const key of Object.keys(sample) as Array<keyof T & string>) {
    Object.defineProperty(table, key, { enumerable: true, get: () => pick(t())[key] });
  }
  return table;
}
