/**
 * WebSocket protocol v2, transport-independent pure parts: validation of client messages,
 * display names and the presence rate limiter. The use cases live in `app.wsMessage` /
 * `app.disconnect`.
 */
import { ID_PATTERN, MAX_COORD } from '../core/board.js';
import { stripInvisible } from '../core/text.js';
import type { ClientMessage } from '../core/types.js';
import { ID_FORMAT, MAX_NAME, MAX_PRESENCE_BYTES, MAX_WS_MESSAGE_BYTES, RESERVED_NAME_REPLACEMENT } from './config.js';

/**
 * Third audit, R3. Characters that READ as a capital A or a capital I although they are something else,
 * as they are after NFKD (which already turns fullwidth, styled and enclosed letters and the Roman
 * numeral into plain ones), without combining marks, in lower case. Latin, Greek, Cyrillic, Coptic,
 * Cherokee (upper and lower case), Lisu, Canadian syllabics, Carian, small capitals; for I also the digit
 * one, the lower-case L, bars and strokes of several scripts.
 */
const LIKE_A = 'a\u0251\u1D00\u03B1\u0430\u2C81\u13AA\uAB7A\uA4EE\u15C5\u{102A0}';
const LIKE_I =
  'il1|\u0131\u026A\u0269\u01C0\u03B9\u0456\u04CF\u04C0\u2C93\u13C6\uAB96\uA4F2\u16C1\u{10309}\uA647\u2D4F\u05D5\u05DF\u0627\u2223\u23D0\u2502\u4E28\u3163\u1175';
const CONFUSABLE = new Map<string, string>([...[...LIKE_A].map((c): [string, string] => [c, 'a']), ...[...LIKE_I].map((c): [string, string] => [c, 'i'])]);
const MARKS = /\p{M}/gu;
/**
 * The folded name starts with "ai" (anything that is not a letter may stand before, between and after
 * the two) and the word ends there: no lower-case letter follows. "AI", "A.I.", "AI (bot)", "AI-assistant",
 * "AI2" and "AIアシスタント" read as the AI; "Aiko" and "Aidan" do not.
 */
const READS_AS_AI = /^\P{L}*a\P{L}*i(?!\p{Ll})/u;

/**
 * A participant's display name as stored and shown: control / invisible characters removed (the same
 * set as in card texts, `stripInvisible`), trimmed, at most MAX_NAME characters (code points).
 * Anything that is not a string is ''.
 *
 * Second audit N7, third audit R3: a name that READS as the reserved author "AI" is replaced, so that a
 * human can never pass for the AI. The name is folded (NFKD, combining marks dropped, lower case, the
 * confusables above mapped to `a` / `i`) and refused when it is, or begins with the word, "ai".
 * Decision: that also costs "Al", "A1", "A.I." and names like "Al Smith" or "Al-Amin", whose first word
 * is indistinguishable from "AI" in most typefaces - a small price next to a forged author. The list of
 * confusables can never be complete; it does not have to be: what the clients show as the AI's work is
 * decided by fields the server sets (`origin`, `BoardEvent.actor`), not by a name (see docs/security.html).
 */
export function displayName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const name = [...stripInvisible(raw).trim()].slice(0, MAX_NAME).join('').trim();
  const folded = [...name.normalize('NFKD').replace(MARKS, '').toLowerCase()].map((c) => CONFUSABLE.get(c) ?? c).join('');
  return READS_AS_AI.test(folded) ? RESERVED_NAME_REPLACEMENT : name;
}

/** A finite number within the canvas (`Number.isFinite` is false for everything that is not a number). */
function isCoord(value: unknown): value is number {
  return Number.isFinite(value) && Math.abs(value as number) <= MAX_COORD;
}

function parseCursor(value: unknown): { x: number; y: number } | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { x, y } = value as Record<string, unknown>;
  return isCoord(x) && isCoord(y) ? { x, y } : undefined;
}

export type ParsedFrame = ClientMessage | { type: 'too_large' } | { type: 'malformed' };
const TOO_LARGE: ParsedFrame = { type: 'too_large' };
const MALFORMED: ParsedFrame = { type: 'malformed' };
const PING: ParsedFrame = { type: 'ping' };

/**
 * Strict validation of one raw client frame (never throws). Unknown properties are not carried over.
 *  - `{type: 'too_large'}`: not a string, or more than MAX_WS_MESSAGE_BYTES bytes (nothing was parsed);
 *  - `{type: 'malformed'}`: anything else that is not exactly a well-formed message;
 *  - auth: `meetingId` in the id format we hand out, `key` a non-empty string, `name` a string
 *    (returned as `displayName`);
 *  - presence: at most MAX_PRESENCE_BYTES bytes, `cursor` null or finite `{x, y}` within ±MAX_COORD,
 *    `selection` '' or a card id;
 *  - ping: the keepalive a client sends every 4 minutes (the gateway drops a connection that was
 *    idle for 10 minutes); it carries nothing.
 */
export function parseClientMessage(raw: unknown): ParsedFrame {
  if (typeof raw !== 'string') return TOO_LARGE;
  const bytes = Buffer.byteLength(raw);
  if (bytes > MAX_WS_MESSAGE_BYTES) return TOO_LARGE;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not JSON: stays null.
  }
  // JSON null has no fields; of any other value (numbers and strings included) they can be read.
  const { type, meetingId, key, name, cursor, selection } = (parsed ?? {}) as Record<string, unknown>;
  if (type === 'auth') {
    const valid =
      typeof meetingId === 'string' &&
      ID_FORMAT.test(meetingId) &&
      typeof key === 'string' &&
      key !== '' &&
      typeof name === 'string';
    return valid ? { type, meetingId, key, name: displayName(name) } : MALFORMED;
  }
  if (type === 'presence' && bytes <= MAX_PRESENCE_BYTES) {
    const point = parseCursor(cursor);
    const valid = point !== undefined && typeof selection === 'string' && (selection === '' || ID_PATTERN.test(selection));
    return valid ? { type, cursor: point, selection } : MALFORMED;
  }
  return type === 'ping' ? PING : MALFORMED;
}

/**
 * Per-process presence rate limit: `allow(id, nowMs)` is true at most once per `intervalMs` for one
 * connection. It remembers the last allowed time of at most `capacity` connections; when a new one
 * would exceed that, everything is forgotten (the limit loosens for a moment instead of memory growing).
 */
export class RelayLimiter {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly intervalMs: number,
    private readonly capacity: number,
  ) {}

  allow(connectionId: string, nowMs: number): boolean {
    const last = this.last.get(connectionId);
    if (last !== undefined) {
      if (nowMs - last < this.intervalMs) return false;
    } else if (this.last.size >= this.capacity) {
      this.last.clear();
    }
    this.last.set(connectionId, nowMs);
    return true;
  }
}
