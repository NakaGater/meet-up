/**
 * The language of what is written for everyone who reads a meeting (pure): told from the script of the
 * meeting's own words, since nothing says which language a meeting is held in.
 */
import type { BoardItem } from './types.js';
import { isHidden } from './view.js';

export type Language = 'ja' | 'en';

/** Japanese when the text has any kana or kanji, or says nothing at all; English otherwise. */
export function languageOf(text: string): Language {
  return text.trim() === '' || /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text) ? 'ja' : 'en';
}

/** The words the board shows: the summary and the text of every card on it ('' while it has none). */
export function boardText(summary: string, items: BoardItem[]): string {
  const byId = new Map(items.map((item) => [item.id, item]));
  return [summary, ...items.filter((item) => !isHidden(item, byId)).map((item) => item.text)].join(' ').trim();
}
