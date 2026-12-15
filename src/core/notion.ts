/**
 * Pure parsing / formatting of Notion payloads. Every parser takes `unknown`
 * (untrusted JSON) and never throws: malformed parts degrade to ''/undefined.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { DetectedMeetingBlock, SourceTranscript } from './types.js';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null;
}

/** The value as an object, or an empty object when it is not one. */
function record(value: unknown): Json {
  return isRecord(value) ? value : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Concatenated `plain_text` of a Notion rich-text array ('' when malformed). */
function plainText(richText: unknown): string {
  if (!Array.isArray(richText)) return '';
  return richText.map((part: unknown) => str(record(part).plain_text)).join('');
}

const MEETING_STATES = new Map<string, DetectedMeetingBlock['state']>([
  ['transcription_in_progress', 'in_progress'],
  ['transcription_paused', 'in_progress'],
  ['summary_in_progress', 'ended'],
  ['notes_ready', 'ended'],
  ['transcription_failed', 'ended'],
]);

/**
 * Parses a Notion block of type `meeting_notes` (or legacy `transcription`).
 * Returns undefined for any other value, and for blocks without a string id.
 * `pageId` falls back to `block.parent.page_id` when '' is passed (and stays ''
 * when the parent is not a page).
 */
export function parseMeetingBlock(block: unknown, pageId: string): DetectedMeetingBlock | undefined {
  const b = record(block);
  const blockId = str(b.id);
  if ((b.type !== 'meeting_notes' && b.type !== 'transcription') || blockId === '') return undefined;
  const payload = record(b[b.type]);
  return {
    pageId: pageId || str(record(b.parent).page_id),
    blockId,
    title: plainText(payload.title),
    state: MEETING_STATES.get(str(payload.status)) ?? 'not_started',
    transcriptBlockId: str(record(payload.children).transcript_block_id),
    lastActivityAt: str(record(payload.recording).end_time) || str(b.last_edited_time),
  };
}

// The brief's pattern ends in `$`; with the `s` flag the greedy `.+` already
// runs to the end of the text, so the anchor is redundant and omitted.
const SPEAKER_PREFIX = /^([^:：]{1,40})[:：]\s*(.+)/s;

/**
 * Converts transcript child blocks to source segments.
 *  - sourceId = block.id; text = joined rich_text plain_text of block[block.type].
 *  - A leading "Name: " / "名前：" (at most 40 chars before the colon) is split off
 *    as the speaker; otherwise speaker is ''.
 *
 * Decisions: text and speaker are trimmed; blocks without a string id or
 * without any text (after trimming) are skipped.
 */
export function parseTranscriptBlocks(blocks: unknown[]): SourceTranscript['segments'] {
  const segments: SourceTranscript['segments'] = [];
  for (const block of blocks) {
    const b = record(block);
    const sourceId = str(b.id);
    const text = plainText(record(b[str(b.type)]).rich_text).trim();
    if (sourceId === '' || text === '') continue;
    const match = SPEAKER_PREFIX.exec(text);
    segments.push(
      match ? { sourceId, speaker: str(match[1]).trim(), text: str(match[2]) } : { sourceId, speaker: '', text },
    );
  }
  return segments;
}

export type WebhookAction =
  | { kind: 'verification'; token: string }
  | { kind: 'page_changed'; pageId: string }
  | { kind: 'ignore' };

/**
 * Classifies a parsed webhook body.
 *  - `{verification_token: "<non-empty string>"}` -> verification handshake
 *  - `page.created` / `page.content_updated` with `entity.type === 'page'` and a
 *    non-empty string `entity.id` -> page_changed (id passed through verbatim)
 *  - anything else -> ignore
 */
export function parseWebhook(body: unknown): WebhookAction {
  const b = record(body);
  const token = str(b.verification_token);
  if (token !== '') return { kind: 'verification', token };
  const entity = record(b.entity);
  const pageId = str(entity.id);
  if ((b.type === 'page.created' || b.type === 'page.content_updated') && entity.type === 'page' && pageId !== '') {
    return { kind: 'page_changed', pageId };
  }
  return { kind: 'ignore' };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Verifies `X-Notion-Signature: sha256=<lowercase hex HMAC-SHA256(rawBody, token)>`.
 * Constant-time: both sides are hashed to a fixed length before comparison.
 * A missing header or an empty token never verifies.
 */
export function verifySignature(rawBody: string, signatureHeader: string | undefined, token: string): boolean {
  const expected = `sha256=${createHmac('sha256', token).update(rawBody).digest('hex')}`;
  if (token === '' || signatureHeader === undefined) return false;
  return timingSafeEqual(sha256(signatureHeader), sha256(expected));
}

const PAGE_PARAM = /[?&]p=([0-9a-f]{32})(?:[&#]|$)/i;
const TRAILING_ID = /(?:^|[^0-9a-f])((?:-?[0-9a-f]){32})\/?$/i;

/**
 * Extracts a Notion page id from a bare id or a Notion URL and returns it as a
 * dashed lowercase UUID; undefined when none is found.
 *
 * Accepted: 32 hex digits (dashes optional) that form the whole input or the
 * end of the URL path (e.g. `/Workspace/Title-<id>`, optional trailing slash;
 * query and fragment are ignored). Decision: a `p=<32 hex>` query parameter
 * (page opened as a peek inside a database view) takes precedence over the path.
 */
export function parseNotionPageId(urlOrId: string): string | undefined {
  const input = urlOrId.trim();
  const found = PAGE_PARAM.exec(input) ?? TRAILING_ID.exec(input.replace(/[?#].*/s, ''));
  if (!found) return undefined;
  const hex = str(found[1]).replace(/-/g, '').toLowerCase();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** Notion block(s) to append to the page: a callout "📋 ライブ議事ボード" linking to the board. */
export function boardLinkBlocks(url: string): unknown[] {
  return [
    {
      object: 'block',
      type: 'callout',
      callout: {
        icon: { type: 'emoji', emoji: '📋' },
        color: 'blue_background',
        rich_text: [
          { type: 'text', text: { content: 'ライブ議事ボード: ' } },
          { type: 'text', text: { content: url, link: { url } } },
        ],
      },
    },
  ];
}
