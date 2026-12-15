/**
 * Pure parsing / formatting of Notion payloads. Every parser takes `unknown`
 * (untrusted JSON) and never throws: malformed parts degrade to ''/undefined.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { BoardLinks } from './ports.js';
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
 *  - `pageId` falls back to `block.parent.page_id` when '' is passed (and stays ''
 *    when the parent is not a page).
 *  - `parentId` is the direct parent: `parent.page_id`, else `parent.block_id`, else ''.
 */
export function parseMeetingBlock(block: unknown, pageId: string): DetectedMeetingBlock | undefined {
  const b = record(block);
  const blockId = str(b.id);
  if ((b.type !== 'meeting_notes' && b.type !== 'transcription') || blockId === '') return undefined;
  const payload = record(b[b.type]);
  const parent = record(b.parent);
  const parentPageId = str(parent.page_id);
  return {
    pageId: pageId || parentPageId,
    blockId,
    parentId: parentPageId || str(parent.block_id),
    title: plainText(payload.title),
    state: MEETING_STATES.get(str(payload.status)) ?? 'not_started',
    transcriptBlockId: str(record(payload.children).transcript_block_id),
    lastActivityAt: str(record(payload.recording).end_time) || str(b.last_edited_time),
  };
}

const LINE_BREAK = /[\r\n\u2028\u2029]/;
// The brief's pattern ends in `$`; it is applied to single lines and the greedy
// `.+` already runs to the end of the line, so the anchor is redundant and omitted.
const SPEAKER_PREFIX = /^([^:：]{1,40})[:：]\s*(.+)/;
/** A whole line, or the shortest piece of at least 200 characters followed by a run of sentence terminators. */
const CHUNKS = /.{200,}?[。．！？!?]+|.+/g;

/**
 * Converts transcript child blocks to source segments. A block's text is cut
 * into chunks, each its own segment with `sourceId = <block.id>:<index>`
 * (index counts the block's chunks from 0), so that a block that keeps
 * growing only yields new (or one changed) segments instead of being
 * re-processed as a whole:
 *  - text = joined rich_text plain_text of block[block.type];
 *  - every line is a chunk of its own (blank lines are dropped);
 *  - a leading "Name: " / "名前：" of a line (at most 40 chars before the colon) is
 *    split off as the speaker of all chunks of that line; otherwise speaker is '';
 *  - a long line is additionally cut after a run of sentence terminators
 *    (。．！？!?) as soon as the chunk holds at least 200 characters before it.
 *    Lines of up to 200 characters are never cut.
 *
 * Decisions:
 *  - Where a chunk ends depends only on the text before that point, so text
 *    appended to a block never changes the ids or texts of earlier chunks
 *    (only the last chunk can grow). That is why a long line is cut greedily
 *    from its start rather than at every sentence end.
 *  - Text and speaker are trimmed; blocks without a string id or without any
 *    text are skipped.
 */
export function parseTranscriptBlocks(blocks: unknown[]): SourceTranscript['segments'] {
  const segments: SourceTranscript['segments'] = [];
  for (const block of blocks) {
    const b = record(block);
    const blockId = str(b.id);
    if (blockId === '') continue;
    let index = 0;
    for (const rawLine of plainText(record(b[str(b.type)]).rich_text).split(LINE_BREAK)) {
      const line = rawLine.trim();
      const match = SPEAKER_PREFIX.exec(line);
      const speaker = match ? str(match[1]).trim() : '';
      const said = match ? str(match[2]) : line;
      for (const chunk of said.match(CHUNKS) ?? []) {
        segments.push({ sourceId: `${blockId}:${index}`, speaker, text: chunk.trim() });
        index += 1;
      }
    }
  }
  return segments;
}

/** Most block ids taken from one webhook event. */
export const MAX_WEBHOOK_BLOCK_HINTS = 20;

/** Ids of the `updated_blocks` entries of type 'block'. */
function blockHints(updatedBlocks: unknown[]): string[] {
  return updatedBlocks
    .map((entry) => (record(entry).type === 'block' ? str(record(entry).id) : ''))
    .filter((id) => id !== '')
    .slice(0, MAX_WEBHOOK_BLOCK_HINTS);
}

export type WebhookAction =
  | { kind: 'verification'; token: string }
  | { kind: 'page_changed'; pageId: string; blockIds: string[] }
  | { kind: 'ignore' };

/**
 * Classifies a parsed webhook body.
 *  - `{verification_token: "<non-empty string>"}` -> verification handshake
 *  - `page.created` / `page.content_updated` with `entity.type === 'page'` and a
 *    non-empty string `entity.id` -> page_changed (id passed through verbatim).
 *    `blockIds` are the ids of the `data.updated_blocks` entries of type
 *    'block' (at most MAX_WEBHOOK_BLOCK_HINTS, in order): hints where in the
 *    page a meeting block may be, even when it is nested.
 *  - anything else -> ignore
 */
export function parseWebhook(body: unknown): WebhookAction {
  const b = record(body);
  const token = str(b.verification_token);
  if (token !== '') return { kind: 'verification', token };
  const entity = record(b.entity);
  const pageId = str(entity.id);
  if ((b.type === 'page.created' || b.type === 'page.content_updated') && entity.type === 'page' && pageId !== '') {
    const updated: unknown = record(b.data).updated_blocks;
    return { kind: 'page_changed', pageId, blockIds: Array.isArray(updated) ? blockHints(updated) : [] };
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

/**
 * Notion block(s) to append to the page: a callout "📋 ライブ議事ボード" with the edit link
 * (for the participants) and the view-only link of the board, one per line.
 */
export function boardLinkBlocks(links: BoardLinks): unknown[] {
  const text = (content: string): unknown => ({ type: 'text', text: { content } });
  const link = (url: string): unknown => ({ type: 'text', text: { content: url, link: { url } } });
  return [
    {
      object: 'block',
      type: 'callout',
      callout: {
        icon: { type: 'emoji', emoji: '📋' },
        color: 'blue_background',
        rich_text: [
          text('ライブ議事ボード\n編集できるリンク（参加者向け）: '),
          link(links.editUrl),
          text('\n閲覧専用リンク: '),
          link(links.viewUrl),
        ],
      },
    },
  ];
}
