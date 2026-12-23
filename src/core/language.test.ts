import { describe, expect, it } from 'vitest';
import { card } from './fixture.test.helper.js';
import { boardText, languageOf } from './language.js';

describe('languageOf', () => {
  it.each(['ひらがな', 'カタカナ', 'ﾊﾝｶｸ', '会議', 'Sprint の planning'])('is Japanese for a text with any kana or kanji (%s)', (text) => {
    expect(languageOf(text)).toBe('ja');
  });

  it.each(['Weekly sync', 'Réunion', '2026-12-23', '（）。'])('is English for any other text (%s)', (text) => {
    expect(languageOf(text)).toBe('en');
  });

  it.each(['', '  \n '])('is Japanese when there is no text (%j)', (text) => {
    expect(languageOf(text)).toBe('ja');
  });
});

describe('boardText', () => {
  it('is the summary and the words of the cards', () => {
    expect(boardText('We ship.', [card({ id: 'i1', text: '出荷' }), card({ id: 'i2', text: 'Friday' })])).toBe('We ship. 出荷 Friday');
  });

  it('leaves out the cards the board does not show', () => {
    const items = [card({ id: 'i1', text: 'Ship it' }), card({ id: 'i2', text: '消した', deleted: true }), card({ id: 'i3', parentId: 'i2', text: 'その下' })];
    expect(boardText('', items)).toBe('Ship it');
  });

  it('is empty while the board has no words', () => {
    expect(boardText('  ', [card({ id: 'i1', text: '' })])).toBe('');
    expect(boardText('', [])).toBe('');
  });
});
