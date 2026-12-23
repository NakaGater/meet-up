import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OrgNotConnectedError } from './org.js';
import {
  boardLinkBlocks,
  isDefinitelyUnreadable,
  MAX_VERIFICATION_TOKEN,
  MAX_WEBHOOK_BLOCK_HINTS,
  noteBlocks,
  parseMeetingBlock,
  parseNotionPageId,
  parseTranscriptBlocks,
  parseWebhook,
  verifySignature,
} from './notion.js';

const rt = (...parts: string[]) => parts.map((plain_text) => ({ type: 'text', plain_text }));
const MALFORMED: unknown[] = [undefined, null, 0, 42, true, 'text', [], [1], {}, () => 1];

describe('parseMeetingBlock', () => {
  const full = {
    object: 'block',
    id: 'block-1',
    type: 'meeting_notes',
    parent: { type: 'page_id', page_id: 'parent-page' },
    last_edited_time: '2026-01-01T10:00:00.000Z',
    meeting_notes: {
      title: rt('週次', '定例'),
      status: 'transcription_in_progress',
      children: { summary_block_id: 's', notes_block_id: 'n', transcript_block_id: 'transcript-1' },
      recording: { start_time: '2026-01-01T09:00:00.000Z', end_time: '2026-01-01T09:55:00.000Z' },
    },
  };

  it('parses a complete meeting_notes block', () => {
    expect(parseMeetingBlock(full, 'page-1')).toEqual({
      pageId: 'page-1',
      blockId: 'block-1',
      parentId: 'parent-page',
      title: '週次定例',
      state: 'in_progress',
      transcriptBlockId: 'transcript-1',
      lastActivityAt: '2026-01-01T09:55:00.000Z',
    });
  });

  it('accepts the legacy transcription type with the same payload', () => {
    const legacy = { id: 'b', type: 'transcription', transcription: full.meeting_notes };
    expect(parseMeetingBlock(legacy, 'p')).toMatchObject({ blockId: 'b', title: '週次定例', state: 'in_progress' });
  });

  it('reads the payload only from the key named by the block type', () => {
    const mixed = { id: 'b', type: 'transcription', meeting_notes: full.meeting_notes };
    expect(parseMeetingBlock(mixed, 'p')).toMatchObject({ title: '', state: 'not_started' });
  });

  it('falls back to the parent page id only when no page id is given', () => {
    expect(parseMeetingBlock(full, '')?.pageId).toBe('parent-page');
    expect(parseMeetingBlock({ ...full, parent: { type: 'block_id', block_id: 'x' } }, '')?.pageId).toBe('');
    expect(parseMeetingBlock({ ...full, parent: 'nope' }, '')?.pageId).toBe('');
  });

  it('reports the direct parent, page or block', () => {
    expect(parseMeetingBlock(full, 'page-1')?.parentId).toBe('parent-page');
    expect(parseMeetingBlock({ ...full, parent: { type: 'block_id', block_id: 'column-1' } }, 'page-1')).toMatchObject({
      pageId: 'page-1',
      parentId: 'column-1',
    });
    expect(parseMeetingBlock({ ...full, parent: { type: 'database_id', database_id: 'db' } }, 'page-1')?.parentId).toBe('');
    expect(parseMeetingBlock({ ...full, parent: { page_id: 7, block_id: 8 } }, 'page-1')?.parentId).toBe('');
    expect(parseMeetingBlock({ ...full, parent: 'nope' }, 'page-1')?.parentId).toBe('');
  });

  it.each([
    ['transcription_not_started', 'not_started'],
    ['transcription_in_progress', 'in_progress'],
    ['transcription_paused', 'in_progress'],
    ['summary_in_progress', 'ended'],
    ['notes_ready', 'ended'],
    ['transcription_failed', 'ended'],
    ['something_new', 'not_started'],
    ['constructor', 'not_started'],
    [undefined, 'not_started'],
    [7, 'not_started'],
  ])('maps status %s to state %s', (status, state) => {
    const block = { ...full, meeting_notes: { ...full.meeting_notes, status } };
    expect(parseMeetingBlock(block, 'p')?.state).toBe(state);
  });

  it('uses last_edited_time when the recording has no end time', () => {
    const block = { ...full, meeting_notes: { ...full.meeting_notes, recording: { start_time: 'x' } } };
    expect(parseMeetingBlock(block, 'p')?.lastActivityAt).toBe('2026-01-01T10:00:00.000Z');
  });

  it('degrades missing or malformed payload parts to empty values', () => {
    const expected = {
      pageId: 'p',
      blockId: 'b',
      parentId: '',
      title: '',
      state: 'not_started',
      transcriptBlockId: '',
      lastActivityAt: '',
    };
    expect(parseMeetingBlock({ id: 'b', type: 'meeting_notes' }, 'p')).toEqual(expected);
    for (const bad of MALFORMED.filter((value) => typeof value !== 'string')) {
      expect(parseMeetingBlock({ id: 'b', type: 'meeting_notes', meeting_notes: bad }, 'p')).toEqual(expected);
      const payload = { title: bad, status: bad, children: bad, recording: bad };
      const block = { id: 'b', type: 'meeting_notes', meeting_notes: payload, parent: bad, last_edited_time: bad };
      expect(parseMeetingBlock(block, 'p')).toEqual(expected);
      const nested = { title: [bad], children: { transcript_block_id: bad }, recording: { end_time: bad } };
      expect(parseMeetingBlock({ id: 'b', type: 'meeting_notes', meeting_notes: nested }, 'p')).toEqual(expected);
    }
  });

  it('returns undefined for other block types, blocks without an id and non-objects', () => {
    expect(parseMeetingBlock({ id: 'b', type: 'paragraph', paragraph: {} }, 'p')).toBeUndefined();
    expect(parseMeetingBlock({ id: 'b' }, 'p')).toBeUndefined();
    expect(parseMeetingBlock({ type: 'meeting_notes', meeting_notes: {} }, 'p')).toBeUndefined();
    expect(parseMeetingBlock({ id: 5, type: 'meeting_notes' }, 'p')).toBeUndefined();
    expect(parseMeetingBlock({ id: '', type: 'transcription' }, 'p')).toBeUndefined();
    for (const bad of MALFORMED) expect(parseMeetingBlock(bad, 'p')).toBeUndefined();
  });
});

describe('parseTranscriptBlocks', () => {
  const para = (id: unknown, ...parts: string[]) => ({ id, type: 'paragraph', paragraph: { rich_text: rt(...parts) } });
  const texts = (raw: string): string[] => parseTranscriptBlocks([para('a', raw)]).map((s) => s.text);

  it('joins the rich text of each block using the block type as the payload key', () => {
    const blocks = [para('a', 'こんにちは', '、皆さん'), { id: 'b', type: 'quote', quote: { rich_text: rt('引用') } }];
    expect(parseTranscriptBlocks(blocks)).toEqual([
      { sourceId: 'a:0', speaker: '', text: 'こんにちは、皆さん' },
      { sourceId: 'b:0', speaker: '', text: '引用' },
    ]);
  });

  it.each([
    ['田中: 始めましょう', '田中', '始めましょう'],
    ['田中：始めましょう', '田中', '始めましょう'],
    ['Speaker 1 :   hello there', 'Speaker 1', 'hello there'],
    ['A:b', 'A', 'b'],
    ['A: 時刻は 10:30 です', 'A', '時刻は 10:30 です'],
    [`${'x'.repeat(40)}: hi`, 'x'.repeat(40), 'hi'],
  ])('splits the speaker off %j', (raw, speaker, text) => {
    expect(parseTranscriptBlocks([para('a', raw)])).toEqual([{ sourceId: 'a:0', speaker, text }]);
  });

  it.each([
    ['コロンなしの発言'],
    [': 話者なし'],
    ['話者のみ:'],
    [`${'x'.repeat(41)}: 長すぎる名前`],
    [`${'x'.repeat(50)}: 長すぎる名前`],
  ])('keeps %j whole with no speaker', (raw) => {
    expect(parseTranscriptBlocks([para('a', raw)])).toEqual([{ sourceId: 'a:0', speaker: '', text: raw }]);
  });

  it('trims surrounding whitespace from the text', () => {
    expect(parseTranscriptBlocks([para('a', '  hello  ')])).toEqual([{ sourceId: 'a:0', speaker: '', text: 'hello' }]);
    expect(parseTranscriptBlocks([para('a', '  B: hello  ')])).toEqual([{ sourceId: 'a:0', speaker: 'B', text: 'hello' }]);
  });

  it('makes every line a segment of its own, numbered within the block, each with its own speaker', () => {
    const raw = '田中: 始めます\n\n  続きです  \r\n佐藤：はい\u2028次\u2029最後';
    expect(parseTranscriptBlocks([para('a', raw), para('b', '別のブロック')])).toEqual([
      { sourceId: 'a:0', speaker: '田中', text: '始めます' },
      { sourceId: 'a:1', speaker: '', text: '続きです' },
      { sourceId: 'a:2', speaker: '佐藤', text: 'はい' },
      { sourceId: 'a:3', speaker: '', text: '次' },
      { sourceId: 'a:4', speaker: '', text: '最後' },
      { sourceId: 'b:0', speaker: '', text: '別のブロック' },
    ]);
  });

  it('does not look for a speaker across lines', () => {
    expect(parseTranscriptBlocks([para('a', '前置き\n: 続き')])).toEqual([
      { sourceId: 'a:0', speaker: '', text: '前置き' },
      { sourceId: 'a:1', speaker: '', text: ': 続き' },
    ]);
  });

  it('never cuts a line of up to 200 characters, however many sentences it has', () => {
    const line = `${'あ。'.repeat(99)}いい`;
    expect(line).toHaveLength(200);
    expect(texts(line)).toEqual([line]);
    expect(texts(`${'あ'.repeat(199)}。`)).toEqual([`${'あ'.repeat(199)}。`]);
  });

  it.each(['。', '．', '！', '？', '!', '?'])('cuts a long line after the sentence end %j', (end) => {
    const first = `${'あ'.repeat(200)}${end}`;
    expect(texts(`${first}つづき`)).toEqual([first, 'つづき']);
  });

  it('cuts only after a sentence end that is at least 200 characters into the chunk', () => {
    const early = `${'あ'.repeat(198)}。`;
    const first = `${early}${'い'.repeat(50)}。`;
    expect(texts(`${early}${'い'.repeat(300)}`)).toEqual([`${early}${'い'.repeat(300)}`]);
    expect(texts(`${first}う。え。`)).toEqual([first, 'う。え。']);
  });

  it('keeps cutting the rest of a long line the same way', () => {
    const sentence = (char: string): string => `${char.repeat(200)}。`;
    expect(texts(`${sentence('あ')} ${sentence('い')}短い。${sentence('う')}おわり`)).toEqual([
      sentence('あ'),
      sentence('い'),
      `短い。${sentence('う')}`,
      'おわり',
    ]);
  });

  it('keeps a run of sentence terminators together', () => {
    const first = `${'あ'.repeat(200)}！？!`;
    expect(texts(`${first}つぎ`)).toEqual([first, 'つぎ']);
  });

  it('gives every chunk of a long line that line\'s speaker and consecutive ids', () => {
    const first = `${'あ'.repeat(200)}。`;
    expect(parseTranscriptBlocks([para('a', `前の行\n田中: ${first}つづき\n次の行`)])).toEqual([
      { sourceId: 'a:0', speaker: '', text: '前の行' },
      { sourceId: 'a:1', speaker: '田中', text: first },
      { sourceId: 'a:2', speaker: '田中', text: 'つづき' },
      { sourceId: 'a:3', speaker: '', text: '次の行' },
    ]);
  });

  it('leaves earlier chunks untouched when a block grows', () => {
    const sentence = (char: string): string => `${char.repeat(120)}。`;
    const full = `田中: ${sentence('あ')}${sentence('い')}${sentence('う')}${sentence('え')}\n佐藤: ${sentence('お')}${sentence('か')}おわり`;
    let previous: ReturnType<typeof parseTranscriptBlocks> = [];
    for (let length = 1; length <= full.length; length += 1) {
      const current = parseTranscriptBlocks([para('a', full.slice(0, length))]);
      // Everything but the last chunk of the shorter text is final.
      expect(current.slice(0, Math.max(previous.length - 1, 0))).toEqual(previous.slice(0, -1));
      previous = current;
    }
    expect(previous.map((s) => s.sourceId)).toEqual(['a:0', 'a:1', 'a:2', 'a:3']);
  });

  it('skips blocks without text, without a string id, and malformed entries', () => {
    const blocks = [
      para('empty'),
      para('blank', '  ', '\n'),
      para(undefined, 'no id'),
      para(12, 'numeric id'),
      para('', 'empty id'),
      { id: 'no-type', paragraph: { rich_text: rt('x') } },
      { id: 'wrong-key', type: 'heading_1', paragraph: { rich_text: rt('x') } },
      { id: 'no-payload', type: 'divider' },
      { id: 'bad-rich-text', type: 'paragraph', paragraph: { rich_text: 'x' } },
      { id: 'bad-parts', type: 'paragraph', paragraph: { rich_text: [null, 3, {}, { plain_text: 9 }] } },
      ...MALFORMED,
      para('ok', 'kept'),
    ];
    expect(parseTranscriptBlocks(blocks)).toEqual([{ sourceId: 'ok:0', speaker: '', text: 'kept' }]);
  });

  it('ignores malformed rich-text parts but keeps the valid ones', () => {
    const block = { id: 'a', type: 'paragraph', paragraph: { rich_text: [null, { plain_text: 'x' }, 'y', ...rt('z')] } };
    expect(parseTranscriptBlocks([block])).toEqual([{ sourceId: 'a:0', speaker: '', text: 'xz' }]);
  });
});

describe('parseWebhook', () => {
  const PAGE = '11111111-2222-4333-8444-555555555555';
  const EVENT = 'aaaaaaaa-0000-4000-8000-000000000001';
  const blk = (n: number): string => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const event = (type: unknown, entity: unknown, data: unknown = {}, more: Record<string, unknown> = {}) => ({
    id: EVENT,
    timestamp: '2026-01-01T00:00:00.000Z',
    type,
    entity,
    data,
    ...more,
  });
  const page = { id: PAGE, type: 'page' };
  const changed = { kind: 'page_changed', eventId: EVENT, timestamp: '2026-01-01T00:00:00.000Z', pageId: PAGE, blockIds: [], workspaceId: '' };
  const ignore = { kind: 'ignore' };

  it('recognises the verification handshake', () => {
    expect(parseWebhook({ verification_token: 'secret_abc' })).toEqual({ kind: 'verification', token: 'secret_abc' });
  });

  it('accepts a verification token of up to 512 characters only', () => {
    expect(parseWebhook({ verification_token: 'x'.repeat(512) })).toEqual({ kind: 'verification', token: 'x'.repeat(512) });
    expect(parseWebhook({ verification_token: 'x'.repeat(513) })).toEqual(ignore);
    // An over-long token does not turn the body into an event either.
    expect(parseWebhook({ ...event('page.created', page), verification_token: 'x'.repeat(513) })).toEqual(ignore);
  });

  it.each(['page.created', 'page.content_updated'])('maps %s on a page to page_changed', (type) => {
    expect(parseWebhook(event(type, page))).toEqual(changed);
  });

  it('normalises the page id and the event id to dashed lowercase UUIDs', () => {
    const compact = (id: string): string => id.replaceAll('-', '').toUpperCase();
    expect(parseWebhook(event('page.created', { id: compact(PAGE), type: 'page' }, {}, { id: compact(EVENT) }))).toEqual(changed);
  });

  it('ignores an event whose page id or event id is not a UUID', () => {
    for (const id of ['page-1', '', 5, null, undefined, '../../v1/users', `${PAGE}/children`, { id: PAGE }, [PAGE]]) {
      expect(parseWebhook(event('page.created', { id, type: 'page' }))).toEqual(ignore);
      expect(parseWebhook(event('page.created', page, {}, { id }))).toEqual(ignore);
    }
  });

  it('passes on the workspace the event is about, normalised; one that is missing or not a UUID is no workspace', () => {
    const WORKSPACE = 'cccccccc-0000-4000-8000-00000000000c';
    expect(parseWebhook(event('page.created', page, {}, { workspace_id: WORKSPACE }))).toEqual({ ...changed, workspaceId: WORKSPACE });
    expect(parseWebhook(event('page.content_updated', page, {}, { workspace_id: WORKSPACE.replaceAll('-', '').toUpperCase() }))).toEqual({ ...changed, workspaceId: WORKSPACE });
    for (const workspace_id of [undefined, null, '', 'local-workspace', 7, { id: WORKSPACE }, [WORKSPACE], `${WORKSPACE}/x`, '../../orgmap']) {
      expect(parseWebhook(event('page.created', page, {}, { workspace_id }))).toEqual(changed);
    }
    // Only the top-level field counts: a workspace named anywhere else is not the event's.
    expect(parseWebhook(event('page.created', { ...page, workspace_id: WORKSPACE }, { workspace_id: WORKSPACE }))).toEqual(changed);
  });

  it('passes the timestamp on verbatim, and an unusable one as empty', () => {
    expect(parseWebhook(event('page.created', page, {}, { timestamp: 'whenever' }))).toEqual({ ...changed, timestamp: 'whenever' });
    for (const timestamp of [undefined, null, 5, { t: 1 }]) {
      expect(parseWebhook(event('page.created', page, {}, { timestamp }))).toEqual({ ...changed, timestamp: '' });
    }
  });

  it('passes on the normalised ids of the updated blocks, in order, and drops what is not a UUID', () => {
    const updated_blocks = [
      { id: blk(2), type: 'block' },
      { id: blk(9), type: 'page' },
      { id: blk(1).replaceAll('-', '').toUpperCase(), type: 'block' },
      { id: '', type: 'block' },
      { id: 'blk-1', type: 'block' },
      { id: '../../v1/blocks', type: 'block' },
      { id: 7, type: 'block' },
      { id: [blk(5)], type: 'block' },
      { type: 'block' },
      { id: blk(6) },
      ...MALFORMED,
    ];
    expect(parseWebhook(event('page.content_updated', page, { updated_blocks }))).toEqual({ ...changed, blockIds: [blk(2), blk(1)] });
  });

  it('passes on at most 20 block ids', () => {
    const updated_blocks = Array.from({ length: 25 }, (_, i) => ({ id: blk(i), type: 'block' }));
    const action = parseWebhook(event('page.content_updated', page, { updated_blocks }));
    expect(action).toMatchObject({ blockIds: updated_blocks.slice(0, 20).map((b) => b.id) });
  });

  it('reports no block ids for malformed event data', () => {
    for (const bad of [...MALFORMED, 'block']) {
      expect(parseWebhook(event('page.created', page, bad))).toEqual(changed);
      expect(parseWebhook(event('page.created', page, { updated_blocks: bad }))).toEqual(changed);
    }
    expect(parseWebhook({ id: EVENT, timestamp: changed.timestamp, type: 'page.created', entity: page })).toEqual(changed);
  });

  it('ignores other events, non-page entities and malformed bodies', () => {
    expect(parseWebhook(event('page.deleted', page))).toEqual(ignore);
    expect(parseWebhook(event('page.created', { id: PAGE, type: 'database' }))).toEqual(ignore);
    expect(parseWebhook(event('page.created', { id: PAGE }))).toEqual(ignore);
    expect(parseWebhook(event('page.created', { type: 'page' }))).toEqual(ignore);
    expect(parseWebhook(event(undefined, page))).toEqual(ignore);
    expect(parseWebhook(event(['page.created'], page))).toEqual(ignore);
    expect(parseWebhook({ verification_token: '' })).toEqual(ignore);
    expect(parseWebhook({ verification_token: 123 })).toEqual(ignore);
    for (const bad of MALFORMED) {
      expect(parseWebhook(bad)).toEqual(ignore);
      expect(parseWebhook(event('page.created', bad))).toEqual(ignore);
    }
  });
});

describe('verifySignature', () => {
  const body = '{"type":"page.created","entity":{"id":"p","type":"page"}}';
  const token = 'secret_token';
  const sign = (b: string, t: string) => `sha256=${createHmac('sha256', t).update(b).digest('hex')}`;

  it('accepts the HMAC-SHA256 of the raw body keyed with the token', () => {
    expect(verifySignature(body, sign(body, token), token)).toBe(true);
  });

  it('rejects a signature for a different body or token', () => {
    expect(verifySignature(`${body} `, sign(body, token), token)).toBe(false);
    expect(verifySignature(body, sign(body, 'other'), token)).toBe(false);
  });

  it('rejects missing, empty, truncated, unprefixed and wrong-length headers without throwing', () => {
    const good = sign(body, token);
    expect(verifySignature(body, undefined, token)).toBe(false);
    expect(verifySignature(body, '', token)).toBe(false);
    expect(verifySignature(body, good.slice(0, -1), token)).toBe(false);
    expect(verifySignature(body, good.slice('sha256='.length), token)).toBe(false);
    expect(verifySignature(body, `${good}00`, token)).toBe(false);
    expect(verifySignature(body, good.toUpperCase(), token)).toBe(false);
  });

  it('never verifies with an empty token, even for a matching HMAC', () => {
    expect(verifySignature(body, sign(body, ''), '')).toBe(false);
  });
});

describe('parseNotionPageId', () => {
  const HEX = '0123456789abcdef0123456789ABCDEF';
  const UUID = '01234567-89ab-cdef-0123-456789abcdef';
  const OTHER = 'ffffffffffffffffffffffffffffffff';
  const OTHER_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

  it.each([
    HEX,
    UUID,
    UUID.toUpperCase(),
    `  ${HEX}\n`,
    `https://www.notion.so/${HEX}`,
    `https://www.notion.so/workspace/Weekly-Sync-${HEX}`,
    `https://www.notion.so/workspace/Decade-Facade-${HEX}`,
    `https://www.notion.so/workspace/Title-${HEX}/`,
    `https://www.notion.so/workspace/${UUID}`,
    `https://www.notion.so/workspace/Title-${HEX}?pvs=4`,
    `https://www.notion.so/workspace/Title-${HEX}#${OTHER}`,
    `https://www.notion.so/workspace/Title-${HEX}?pvs=4\n#frag`,
    `https://www.notion.so/workspace/Title-${HEX}?zp=${OTHER}`,
    `https://www.notion.so/workspace/Title-${HEX}?p=${OTHER}f`,
    `https://www.notion.so/workspace/Title-${HEX}?p=${OTHER}x`,
    `https://www.notion.so/workspace/Title-${HEX}?p=${OTHER.slice(1)}`,
    `https://www.notion.so/workspace/Title-${HEX}?q=${OTHER}&x=1`,
  ])('extracts the dashed lowercase uuid from %j', (input) => {
    expect(parseNotionPageId(input)).toBe(UUID);
  });

  it.each([
    `https://www.notion.so/ws/${HEX}?v=${HEX}&p=${OTHER}&pm=s`,
    `https://www.notion.so/ws/${HEX}?p=${OTHER}`,
    `https://www.notion.so/ws/${HEX}?p=${OTHER}#section`,
    `https://www.notion.so/ws/${HEX}?p=${OTHER.toUpperCase()}`,
    `https://www.notion.so/ws/view?x=1&p=${OTHER}`,
  ])('prefers the p= page parameter in %j', (input) => {
    expect(parseNotionPageId(input)).toBe(OTHER_UUID);
  });

  it.each([
    '',
    'not an id',
    HEX.slice(1),
    `${HEX}0`,
    `a${HEX}`,
    `${HEX}-`,
    `${HEX}//`,
    `${HEX} trailing`,
    HEX.replace('0', 'g'),
    'https://www.notion.so/workspace/Just-A-Title',
    `https://www.notion.so/${HEX}/child`,
    `https://www.notion.so/page?q=${HEX}`,
    `https://www.notion.so/page#${HEX}`,
  ])('returns undefined for %j', (input) => {
    expect(parseNotionPageId(input)).toBeUndefined();
  });
});

describe('boardLinkBlocks', () => {
  it('builds a single callout block titled ライブ議事ボード carrying the one board link', () => {
    const url = 'https://example.com/#/m/abc/key';
    expect(boardLinkBlocks(url)).toEqual([
      {
        object: 'block',
        type: 'callout',
        callout: {
          icon: { type: 'emoji', emoji: '📋' },
          color: 'blue_background',
          rich_text: [
            { type: 'text', text: { content: expect.stringContaining('ライブ議事ボード') } },
            { type: 'text', text: { content: url, link: { url } } },
          ],
        },
      },
    ]);
  });

  it('says it in English when the meeting is in English', () => {
    const url = 'https://example.com/#/m/abc/key';
    const [callout] = boardLinkBlocks(url, false, 'en') as Array<{ callout: { rich_text: unknown[] } }>;
    expect(callout?.callout.rich_text).toEqual([
      { type: 'text', text: { content: 'Live meeting board (anyone with this link can view and edit it): ' } },
      { type: 'text', text: { content: url, link: { url } } },
    ]);
    expect(boardLinkBlocks(url, false, 'ja')).toEqual(boardLinkBlocks(url));
  });

  it('adds an embed block with the same link when the board is to be shown inside the page', () => {
    const url = 'https://example.com/#/m/abc/key';
    const [callout, ...rest] = boardLinkBlocks(url, true);
    expect(callout).toEqual(boardLinkBlocks(url)[0]);
    expect(boardLinkBlocks(url, false)).toEqual(boardLinkBlocks(url));
    expect(rest).toEqual([{ object: 'block', type: 'embed', embed: { url } }]);
  });
});

describe('noteBlocks', () => {
  const plain = (content: string) => [{ type: 'text', text: { content } }];

  it('maps every neutral block to the Notion block of its kind', () => {
    expect(
      noteBlocks([
        { type: 'heading', level: 2, text: '会議の結果' },
        { type: 'heading', level: 3, text: '決定事項' },
        { type: 'paragraph', text: 'サマリー' },
        { type: 'bullet', text: '料金 → 据え置き' },
        { type: 'todo', text: '見積もり', checked: false },
        { type: 'todo', text: '送付', checked: true },
      ]),
    ).toStrictEqual([
      { object: 'block', type: 'heading_2', heading_2: { rich_text: plain('会議の結果') } },
      { object: 'block', type: 'heading_3', heading_3: { rich_text: plain('決定事項') } },
      { object: 'block', type: 'paragraph', paragraph: { rich_text: plain('サマリー') } },
      { object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: plain('料金 → 据え置き') } },
      { object: 'block', type: 'to_do', to_do: { rich_text: plain('見積もり'), checked: false } },
      { object: 'block', type: 'to_do', to_do: { rich_text: plain('送付'), checked: true } },
    ]);
  });

  it('ends a paragraph in its link, when it has one: the words after the text lead to the address', () => {
    expect(noteBlocks([{ type: 'paragraph', text: '止まりました。', link: { text: 'プランを見る', url: 'https://meet.example/api/go/plans?from=notion' } }])).toStrictEqual([
      {
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: '止まりました。' } }, { type: 'text', text: { content: 'プランを見る', link: { url: 'https://meet.example/api/go/plans?from=notion' } } }] },
      },
    ]);
  });

  it('is empty for no blocks', () => {
    expect(noteBlocks([])).toEqual([]);
  });

  it('puts untrusted text into the content of one plain rich text, never into a link or a block type', () => {
    const hostile = 'https://evil.example/ [x](javascript:alert(1)) "},"type":"embed"';
    const [block] = noteBlocks([{ type: 'paragraph', text: hostile }]) as [Record<string, unknown>];
    expect(block).toEqual({ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: hostile } }] } });
    expect(JSON.stringify(block)).not.toContain('"link"');
    expect(JSON.stringify(block)).not.toContain('"url"');
  });
});

describe('isDefinitelyUnreadable: what a failed read of a page says of the page', () => {
  const failed = (status: unknown): Error => Object.assign(new Error('Notion API failed'), { status });

  it.each([401, 403, 404])('HTTP %i: the page is not there for the connection', (status) => {
    expect(isDefinitelyUnreadable(failed(status))).toBe(true);
    // (Whatever carries the status: the gateway's error class is the adapter's business.)
    expect(isDefinitelyUnreadable({ status })).toBe(true);
  });

  it('a user without any connection cannot read it either', () => {
    expect(isDefinitelyUnreadable(new OrgNotConnectedError())).toBe(true);
  });

  it.each([400, 402, 405, 408, 409, 429, 500, 502, 503, 504, 529, 200, 0, 4040])('HTTP %i says nothing definite', (status) => {
    expect(isDefinitelyUnreadable(failed(status))).toBe(false);
  });

  it.each([
    ['a timeout', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })],
    ['a network failure', new TypeError('fetch failed')],
    ['a status as text', failed('404')],
    ['a status in a list', failed([404])],
    ['no status', failed(undefined)],
    ['a message that names a status', new Error('HTTP 404')],
    ['a string', '404'],
    ['a number', 404],
    ['null', null],
    ['undefined', undefined],
  ])('%s says nothing definite', (_, error) => {
    expect(isDefinitelyUnreadable(error)).toBe(false);
  });
});
