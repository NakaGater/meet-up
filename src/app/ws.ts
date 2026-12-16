/**
 * WebSocket protocol v2, transport-independent pure parts: validation of client messages,
 * display names and the presence rate limiter. The use cases live in `app.wsMessage` /
 * `app.disconnect`.
 */
import { ID_PATTERN, MAX_COORD } from '../core/board.js';
import { stripInvisible } from '../core/text.js';
import type { ClientMessage } from '../core/types.js';
import { ID_FORMAT, MAX_NAME, MAX_PRESENCE_BYTES, MAX_WS_MESSAGE_BYTES, RESERVED_NAME_REPLACEMENT } from './config.js';

/** Everything that is neither a letter, a digit nor the bar (which reads as a capital I). */
const NOT_GLYPH = /[^\p{L}\p{N}|]/gu;
/**
 * What reads as "AI" once folded to lower case: a Latin, Cyrillic (U+0430) or Greek (U+03B1) a, followed by
 * anything that looks like a capital I: i, l, 1, the bar, the Cyrillic (U+0456) and Greek (U+03B9) i.
 */
const READS_AS_AI = /^[a\u0430\u03B1][il1|\u0456\u03B9]$/u;

/**
 * A participant's display name as stored and shown: control / invisible characters removed (the same
 * set as in card texts, `stripInvisible`), trimmed, at most MAX_NAME characters (code points).
 * Anything that is not a string is ''.
 *
 * Second audit, N7: a name that READS as the reserved author "AI" is replaced, so that a human can
 * never pass for the AI. It is compared after compatibility decomposition (NFKD: fullwidth and
 * styled letters, the Roman numeral), without anything that is not a letter, digit or bar
 * (whitespace, punctuation, combining marks), in lower case, against the confusable set above.
 * Decision: that also costs the names "Al", "\u0430" and "A.I." - a small price next to a forged author.
 */
export function displayName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const name = [...stripInvisible(raw).trim()].slice(0, MAX_NAME).join('').trim();
  const plain = name.normalize('NFKD').replace(NOT_GLYPH, '').toLowerCase();
  return READS_AS_AI.test(plain) ? RESERVED_NAME_REPLACEMENT : name;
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
