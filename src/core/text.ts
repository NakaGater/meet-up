/**
 * Text hygiene shared by the board, the display names and the prompt (second audit, N1 / N7). Pure and
 * browser-safe (no node modules).
 *
 * Decision: characters nobody can see, but which make a text longer, reorder it on screen or let one name
 * pass for another, never reach the store. Removed everywhere: the C0 and C1 control characters and DEL
 * (Unicode Cc), every format character (Unicode Cf: zero-width space / joiner, bidi marks, embeddings,
 * overrides and isolates, soft hyphen, BOM, tag characters ...), the line / paragraph separators
 * U+2028 / U+2029, the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0 (they render as nothing) and the
 * object replacement character U+FFFC. A multi-line field keeps U+000A (line feed) and nothing else.
 * Side effect, accepted: emoji sequences joined with U+200D fall apart into their parts.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029\u115F\u1160\u3164\uFFA0\uFFFC]/gu;
const INVISIBLE_BUT_LINE_FEED = /(?!\n)[\p{Cc}\p{Cf}\u2028\u2029\u115F\u1160\u3164\uFFA0\uFFFC]/gu;

/** `value` without control / format / invisible characters; `multiline` keeps line feeds. Not trimmed. */
export function stripInvisible(value: string, multiline = false): string {
  return value.replace(multiline ? INVISIBLE_BUT_LINE_FEED : INVISIBLE, '');
}

const encoder = new TextEncoder();

/** Length of `value` in UTF-8 bytes (a lone surrogate counts as the 3 bytes of U+FFFD). */
export function utf8Bytes(value: string): number {
  return encoder.encode(value).length;
}
