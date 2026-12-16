import { describe, expect, it } from 'vitest';
import { stripInvisible, utf8Bytes } from './text.js';

const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

/** One representative (or the edges) of every class the audit named. */
const INVISIBLE: Array<[string, number]> = [
  ['NUL (C0)', 0x00],
  ['TAB (C0)', 0x09],
  ['CR (C0)', 0x0d],
  ['ESC (C0)', 0x1b],
  ['US (C0, last)', 0x1f],
  ['DEL', 0x7f],
  ['C1 first', 0x80],
  ['NEL (C1)', 0x85],
  ['C1 last', 0x9f],
  ['soft hyphen (Cf)', 0xad],
  ['zero-width space', 0x200b],
  ['zero-width non-joiner', 0x200c],
  ['zero-width joiner', 0x200d],
  ['left-to-right mark', 0x200e],
  ['right-to-left mark', 0x200f],
  ['left-to-right embedding', 0x202a],
  ['right-to-left override', 0x202e],
  ['word joiner', 0x2060],
  ['left-to-right isolate', 0x2066],
  ['pop directional isolate', 0x2069],
  ['byte order mark', 0xfeff],
  ['arabic letter mark', 0x061c],
  ['tag character (astral Cf)', 0xe0041],
  ['line separator', 0x2028],
  ['paragraph separator', 0x2029],
  ['hangul choseong filler', 0x115f],
  ['hangul jungseong filler', 0x1160],
  ['hangul filler', 0x3164],
  ['halfwidth hangul filler', 0xffa0],
  ['object replacement character', 0xfffc],
];

describe('stripInvisible', () => {
  it.each(INVISIBLE)('removes %s, wherever it stands and however often', (_name, code) => {
    const c = cp(code);
    expect(stripInvisible(`${c}a${c}${c}b${c}`)).toBe('ab');
    expect(stripInvisible(`${c}a${c}${c}b${c}`, true)).toBe('ab');
  });

  it('keeps line feeds in multi-line text only', () => {
    expect(stripInvisible('a\nb\n\nc')).toBe('abc');
    expect(stripInvisible('a\nb\n\nc', true)).toBe('a\nb\n\nc');
    expect(stripInvisible('a\r\nb\tc\n', true)).toBe('a\nbc\n');
  });

  it('keeps everything a reader can see', () => {
    const visible = `Aa zZ09 !"#~ 日本語 かな カナ ｶﾅ 한글 é ß Ω Я 🎉 ${cp(0xa0)}${cp(0x3000)}${cp(0xa1)}${cp(0x7e)}${cp(0x20)}${cp(0x1161)}${cp(0x3165)}${cp(0xfffd)}${cp(0x2027)}${cp(0x202f)}`;
    expect(stripInvisible(visible)).toBe(visible);
    expect(stripInvisible(visible, true)).toBe(visible);
  });

  it('does not trim and copes with the empty string', () => {
    expect(stripInvisible('  a  ')).toBe('  a  ');
    expect(stripInvisible('')).toBe('');
    expect(stripInvisible(cp(0x200b, 0x202e))).toBe('');
  });
});

describe('utf8Bytes', () => {
  it('counts bytes, not characters', () => {
    expect(utf8Bytes('')).toBe(0);
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('é')).toBe(2);
    expect(utf8Bytes('あ')).toBe(3);
    expect(utf8Bytes('🎉')).toBe(4);
    expect(utf8Bytes('aあ🎉')).toBe(8);
  });

  it('counts a lone surrogate as the replacement character', () => {
    expect(utf8Bytes(cp(0xd800))).toBe(3);
  });
});
