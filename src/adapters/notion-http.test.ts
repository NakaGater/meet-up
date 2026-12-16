import { describe, expect, it } from 'vitest';
import { boardLinkBlocks } from '../core/notion.js';
import { HttpNotionGateway, InvalidNotionIdError, NotionHttpError, canonicalNotionId } from './notion-http.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

interface Reply {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
}

/*
 * Notion ids are UUIDs, and the gateway refuses anything else. To keep the scenarios readable they are
 * written with short aliases ('page-1', 'b1'): `id(alias)` is the UUID that spells the alias in hex, the
 * scripted Notion below answers with those UUIDs wherever a reply names an id, and requests and results
 * are shown with the aliases put back. `setup().raw` is the gateway without this translation.
 */
function id(alias: string): string {
  const hex = Buffer.from(alias, 'utf8').toString('hex').padEnd(32, '0');
  if (hex.length !== 32) throw new Error(`alias too long: ${alias}`);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const alias = (uuid: string): string => Buffer.from(uuid.replace(/-/g, '').replace(/(00)+$/, ''), 'hex').toString('utf8');
const withAliases = (text: string): string => text.replace(UUIDS, alias);
const aliased = <T>(value: T): T => (value === undefined ? value : (JSON.parse(withAliases(JSON.stringify(value))) as T));
const ID_KEYS = new Set(['id', 'page_id', 'block_id', 'transcript_block_id']);
/** A scripted reply with every id it names turned into its UUID. */
function withIds(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return ID_KEYS.has(key) ? id(value) : value;
  if (Array.isArray(value)) return value.map((entry) => withIds(entry));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withIds(v, k)]));
  return value;
}

/** A scripted Notion API: replies are served in order; requests and backoff waits are recorded. */
function setup(replies: Reply[], baseUrl?: string, abortAfter?: (ms: number) => AbortSignal) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const queue = [...replies];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: withAliases(String(url)),
      method: String(init?.method),
      headers: init?.headers as Record<string, string>,
      body: init?.body === undefined ? undefined : JSON.parse(withAliases(String(init.body))),
      signal: init?.signal,
    });
    const reply = queue.shift();
    if (!reply) throw new Error(`unexpected request ${String(url)}`);
    return new Response(JSON.stringify(withIds(reply.json ?? {})), { status: reply.status ?? 200, headers: reply.headers });
  }) as typeof fetch;
  const raw = new HttpNotionGateway({
    token: 'ntn_secret',
    fetch: fakeFetch,
    sleep: async (ms) => void sleeps.push(ms),
    baseUrl,
    abortAfter,
  });
  const gateway = {
    listRecentMeetingBlocks: async (limit: number) => aliased(await raw.listRecentMeetingBlocks(limit)),
    findMeetingBlocks: async (pageId: string, blockIds?: string[]) => aliased(await raw.findMeetingBlocks(id(pageId), blockIds?.map(id))),
    fetchTranscript: async (blockId: string) => aliased(await raw.fetchTranscript(id(blockId))),
    postBoardLink: async (parentId: string, blockId: string, url: string) =>
      aliased(await raw.postBoardLink(parentId === '' ? '' : id(parentId), id(blockId), url)),
    updateBoardLink: (blockIds: string[], url: string) => raw.updateBoardLink(blockIds.map(id), url),
    removeBoardLink: (blockIds: string[]) => raw.removeBoardLink(blockIds.map(id)),
  };
  return { gateway, raw, calls, sleeps };
}

const meetingBlock = (id: string, over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  object: 'block',
  id,
  type: 'meeting_notes',
  last_edited_time: '2026-12-15T09:00:00.000Z',
  parent: { type: 'page_id', page_id: 'parent-page' },
  meeting_notes: {
    title: [{ plain_text: `Meeting ${id}` }],
    status: 'transcription_in_progress',
    children: { transcript_block_id: `tr-${id}` },
    ...over,
  },
  ...extra,
});

const paragraph = (id: string, text: string) => ({
  object: 'block',
  id,
  type: 'paragraph',
  paragraph: { rich_text: [{ plain_text: text }] },
});

/** Notion's answer when the page itself is asked for as a block and is not one. */
const NOT_A_BLOCK: Reply = { status: 404 };
const requests = (calls: Call[]): string[] => calls.map((call) => `${call.method} ${call.url.replace('https://api.notion.com', '')}`);

describe('HttpNotionGateway.findMeetingBlocks', () => {
  it('returns the meeting-notes blocks among all children pages of the page', async () => {
    const { gateway, calls } = setup([
      { json: { results: [paragraph('x1', 'intro'), meetingBlock('b1')], has_more: true, next_cursor: 'cur 2' } },
      { json: { results: [meetingBlock('b2', { status: 'notes_ready' })], has_more: false, next_cursor: null } },
      NOT_A_BLOCK,
    ]);
    const blocks = await gateway.findMeetingBlocks('page-1');
    expect(blocks).toEqual([
      {
        pageId: 'page-1',
        blockId: 'b1',
        parentId: 'parent-page',
        title: 'Meeting b1',
        state: 'in_progress',
        transcriptBlockId: 'tr-b1',
        lastActivityAt: '2026-12-15T09:00:00.000Z',
      },
      {
        pageId: 'page-1',
        blockId: 'b2',
        parentId: 'parent-page',
        title: 'Meeting b2',
        state: 'ended',
        transcriptBlockId: 'tr-b2',
        lastActivityAt: '2026-12-15T09:00:00.000Z',
      },
    ]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET https://api.notion.com/v1/blocks/page-1/children?page_size=100',
      'GET https://api.notion.com/v1/blocks/page-1/children?page_size=100&start_cursor=cur+2',
      'GET https://api.notion.com/v1/blocks/page-1',
    ]);
    expect(calls[0]?.body).toBeUndefined();
  });

  it('authenticates with the integration token and pins the Notion API version', async () => {
    const { gateway, calls } = setup([{ json: { results: [] } }, NOT_A_BLOCK]);
    await gateway.findMeetingBlocks('page-1');
    expect(calls[0]?.headers).toMatchObject({
      Authorization: 'Bearer ntn_secret',
      'Notion-Version': '2026-12-01',
      'Content-Type': 'application/json',
    });
  });

  it('stops paging when Notion reports no more results, even if a cursor is present', async () => {
    const { gateway, calls } = setup([{ json: { results: [meetingBlock('b1')], has_more: false, next_cursor: 'stale' } }, NOT_A_BLOCK]);
    expect(await gateway.findMeetingBlocks('page-1')).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('stops paging when Notion claims more results but gives no cursor', async () => {
    const { gateway, calls } = setup([{ json: { results: [meetingBlock('b1')], has_more: true, next_cursor: null } }, NOT_A_BLOCK]);
    expect(await gateway.findMeetingBlocks('page-1')).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('returns nothing for a response without results', async () => {
    const { gateway } = setup([{ json: {} }, NOT_A_BLOCK]);
    expect(await gateway.findMeetingBlocks('page-1')).toEqual([]);
  });

  it('finds a full-page meeting note: the page itself is the meeting block', async () => {
    const page = meetingBlock('page-1', {}, { parent: { type: 'page_id', page_id: 'folder-page' } });
    const { gateway, calls } = setup([{ json: { results: [paragraph('x1', 'notes')] } }, { json: page }]);
    expect(await gateway.findMeetingBlocks('page-1')).toEqual([
      expect.objectContaining({ pageId: 'page-1', blockId: 'page-1', parentId: 'folder-page', title: 'Meeting page-1' }),
    ]);
    expect(requests(calls)).toEqual(['GET /v1/blocks/page-1/children?page_size=100', 'GET /v1/blocks/page-1']);
  });

  it.each([404, 400])('carries on when Notion answers %d for the page as a block', async (status) => {
    const { gateway } = setup([{ json: { results: [meetingBlock('b1')] } }, { status }]);
    expect(await gateway.findMeetingBlocks('page-1')).toMatchObject([{ blockId: 'b1' }]);
  });

  it.each([401, 500])('fails when reading the page as a block fails with %d', async (status) => {
    const { gateway } = setup([{ json: { results: [meetingBlock('b1')] } }, { status }]);
    await expect(gateway.findMeetingBlocks('page-1')).rejects.toMatchObject({ status });
  });

  it('fails when reading the page as a block fails without an HTTP answer', async () => {
    const { gateway } = setup([{ json: { results: [] } }]);
    await expect(gateway.findMeetingBlocks('page-1')).rejects.toThrow('unexpected request');
  });

  it('retrieves hinted blocks directly, so that nested meeting blocks are found', async () => {
    const nested = meetingBlock('n1', {}, { parent: { type: 'block_id', block_id: 'column-1' } });
    const { gateway, calls } = setup([
      { json: { results: [meetingBlock('b1')] } },
      NOT_A_BLOCK,
      { json: paragraph('x1', 'just text') },
      { json: nested },
    ]);
    expect(await gateway.findMeetingBlocks('page-1', ['x1', 'n1'])).toMatchObject([
      { pageId: 'page-1', blockId: 'b1', parentId: 'parent-page' },
      { pageId: 'page-1', blockId: 'n1', parentId: 'column-1' },
    ]);
    expect(requests(calls).slice(2)).toEqual(['GET /v1/blocks/x1', 'GET /v1/blocks/n1']);
  });

  it('does not retrieve a hinted block twice, nor one it already found', async () => {
    const { gateway, calls } = setup([
      { json: { results: [meetingBlock('b1')] } },
      NOT_A_BLOCK,
      { json: meetingBlock('n1') },
    ]);
    const blocks = await gateway.findMeetingBlocks('page-1', ['b1', 'n1', 'n1', 'page-1']);
    expect(blocks.map((block) => block.blockId)).toEqual(['b1', 'n1']);
    expect(requests(calls)).toEqual([
      'GET /v1/blocks/page-1/children?page_size=100',
      'GET /v1/blocks/page-1',
      'GET /v1/blocks/n1',
    ]);
  });

  it('reports a block once even when Notion returns it for several requests', async () => {
    const { gateway } = setup([
      { json: { results: [meetingBlock('b1'), meetingBlock('b1', { status: 'notes_ready' })] } },
      NOT_A_BLOCK,
      { json: meetingBlock('b1', { status: 'notes_ready' }) },
    ]);
    expect(await gateway.findMeetingBlocks('page-1', ['alias-of-b1'])).toMatchObject([{ blockId: 'b1', state: 'in_progress' }]);
  });

  it.each([404, 403, 500])('ignores a hinted block that cannot be read (%d)', async (status) => {
    const { gateway } = setup([{ json: { results: [] } }, NOT_A_BLOCK, { status }, { json: meetingBlock('n2') }]);
    expect(await gateway.findMeetingBlocks('page-1', ['n1', 'n2'])).toMatchObject([{ blockId: 'n2' }]);
  });

  it('ignores a hinted block when the request for it fails altogether', async () => {
    const { gateway } = setup([{ json: { results: [meetingBlock('b1')] } }, NOT_A_BLOCK]);
    expect(await gateway.findMeetingBlocks('page-1', ['n1'])).toMatchObject([{ blockId: 'b1' }]);
  });

  it('targets a custom base URL when configured', async () => {
    const { gateway, calls } = setup([{ json: { results: [] } }, NOT_A_BLOCK], 'http://localhost:9999');
    await gateway.findMeetingBlocks('p');
    expect(calls[0]?.url).toBe('http://localhost:9999/v1/blocks/p/children?page_size=100');
  });
});

describe('HttpNotionGateway.fetchTranscript', () => {
  it('reads the block, then every page of its transcript children', async () => {
    const { gateway, calls } = setup([
      { json: meetingBlock('b1') },
      { json: { results: [paragraph('s1', '田中: こんにちは')], has_more: true, next_cursor: 'c2' } },
      { json: { results: [paragraph('s2', 'no speaker here')], has_more: false } },
    ]);
    expect(await gateway.fetchTranscript('b1')).toEqual({
      state: 'in_progress',
      title: 'Meeting b1',
      segments: [
        { sourceId: 's1:0', speaker: '田中', text: 'こんにちは' },
        { sourceId: 's2:0', speaker: '', text: 'no speaker here' },
      ],
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET https://api.notion.com/v1/blocks/b1',
      'GET https://api.notion.com/v1/blocks/tr-b1/children?page_size=100',
      'GET https://api.notion.com/v1/blocks/tr-b1/children?page_size=100&start_cursor=c2',
    ]);
  });

  it('reports ended once Notion has finished the meeting', async () => {
    const { gateway } = setup([{ json: meetingBlock('b1', { status: 'notes_ready' }) }, { json: { results: [] } }]);
    expect((await gateway.fetchTranscript('b1')).state).toBe('ended');
  });

  it('treats a meeting that has not started as in progress with an empty transcript, without listing children', async () => {
    const { gateway, calls } = setup([
      { json: meetingBlock('b1', { status: 'transcription_not_started', children: {} }) },
    ]);
    expect(await gateway.fetchTranscript('b1')).toEqual({ state: 'in_progress', title: 'Meeting b1', segments: [] });
    expect(calls).toHaveLength(1);
  });

  it('fails clearly when the block is not a meeting-notes block', async () => {
    const { gateway } = setup([{ json: paragraph('b1', 'hello') }]);
    await expect(gateway.fetchTranscript('b1')).rejects.toThrow(`Notion block ${id('b1')} is not a meeting notes block`);
  });
});

describe('HttpNotionGateway.listRecentMeetingBlocks', () => {
  it('queries meeting-notes blocks with the limit and sorts them by latest activity first', async () => {
    const { gateway, calls } = setup([
      {
        json: {
          results: [
            meetingBlock('old', {}, { last_edited_time: '2026-12-14T08:00:00.000Z' }),
            paragraph('noise', 'x'),
            meetingBlock('new', {}, { last_edited_time: '2026-12-15T10:00:00.000Z' }),
            meetingBlock('mid', { recording: { end_time: '2026-12-15T07:00:00.000Z' } }),
          ],
          has_more: false,
        },
      },
    ]);
    const blocks = await gateway.listRecentMeetingBlocks(20);
    expect(blocks.map((block) => block.blockId)).toEqual(['new', 'mid', 'old']);
    expect(blocks.map((block) => block.pageId)).toEqual(['parent-page', 'parent-page', 'parent-page']);
    expect(calls).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: 'https://api.notion.com/v1/blocks/meeting_notes/query',
        body: { limit: 20 },
      }),
    ]);
  });

  it('returns nothing when the response has no results', async () => {
    const { gateway } = setup([{ json: {} }]);
    expect(await gateway.listRecentMeetingBlocks(5)).toEqual([]);
  });
});

const LINKS = 'https://board.example/#/m/m1/k';

describe('HttpNotionGateway.postBoardLink', () => {
  it('appends the board link callout right after the meeting block and returns the ids of the blocks it created', async () => {
    const { gateway, calls } = setup([{ json: { results: [paragraph('new-1', ''), paragraph('new-2', '')] } }]);
    expect(await gateway.postBoardLink('page-1', 'b1', LINKS)).toEqual(['new-1', 'new-2']);
    expect(calls).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        url: 'https://api.notion.com/v1/blocks/page-1/children',
        body: {
          children: boardLinkBlocks(LINKS),
          position: { type: 'after_block', after_block: { id: 'b1' } },
        },
      }),
    ]);
  });

  it('appends the link under the parent block of a nested meeting block', async () => {
    const { gateway, calls } = setup([{ json: {} }]);
    expect(await gateway.postBoardLink('column-1', 'b1', LINKS)).toEqual([]);
    expect(requests(calls)).toEqual(['PATCH /v1/blocks/column-1/children']);
  });

  it('appends the link to a full-page meeting note itself, without a position', async () => {
    const { gateway, calls } = setup([{ json: {} }]);
    await gateway.postBoardLink('page-1', 'page-1', LINKS);
    expect(requests(calls)).toEqual(['PATCH /v1/blocks/page-1/children']);
    expect(calls[0]?.body).toEqual({ children: boardLinkBlocks(LINKS) });
  });

  it('refuses to post a link when the parent is unknown', async () => {
    const { gateway, calls } = setup([{ json: {} }]);
    await expect(gateway.postBoardLink('', 'b1', LINKS)).rejects.toThrow(
      `Cannot post the board link: the parent of block ${id('b1')} is unknown`,
    );
    expect(calls).toEqual([]);
  });
});

describe('HttpNotionGateway.postBoardLink: ids of the created blocks', () => {
  it('returns them in canonical form and leaves out whatever is not a Notion id', async () => {
    const { raw } = setup([]);
    const fetched = new HttpNotionGateway({
      token: 't',
      sleep: async () => {},
      fetch: (async () =>
        new Response(
          JSON.stringify({
            results: [{ id: 'AAAAAAAABBBBCCCCDDDDEEEEEEEEEEEE' }, { id: '../../users' }, {}, null, { id: 7 }, { id: id('ok') }],
          }),
        )) as typeof fetch,
    });
    expect(raw).toBeDefined();
    expect(await fetched.postBoardLink(id('p'), id('b'), LINKS)).toEqual(['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', id('ok')]);
  });
});

describe('HttpNotionGateway.updateBoardLink', () => {
  const [callout] = boardLinkBlocks(LINKS) as [Record<string, unknown>];
  const { object: _object, type: _type, ...content } = callout;

  it('rewrites the posted callout in place with the new link', async () => {
    const { gateway, calls } = setup([{ json: {} }]);
    await gateway.updateBoardLink(['c1'], LINKS);
    expect(requests(calls)).toEqual(['PATCH /v1/blocks/c1']);
    expect(calls[0]?.body).toEqual(aliased(content));
    expect(Object.keys(calls[0]?.body as object)).toEqual(Object.keys(content));
    expect(calls[0]?.body).not.toHaveProperty('object');
    expect(calls[0]?.body).not.toHaveProperty('type');
  });

  it('deletes stored blocks the new callout has no counterpart for', async () => {
    const { gateway, calls } = setup([{ json: {} }, { json: {} }]);
    await gateway.updateBoardLink(['c1', 'c2'], LINKS);
    expect(requests(calls)).toEqual(['PATCH /v1/blocks/c1', 'DELETE /v1/blocks/c2']);
    expect(calls[1]?.body).toBeUndefined();
  });

  it('carries on when a block is gone, for the rewrite and for the deletion alike', async () => {
    const { gateway, calls } = setup([{ status: 404 }, { status: 404 }]);
    await expect(gateway.updateBoardLink(['c1', 'c2'], LINKS)).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it.each([400, 401, 500])('fails when Notion refuses the rewrite with %d', async (status) => {
    const { gateway } = setup([{ status }]);
    await expect(gateway.updateBoardLink(['c1'], LINKS)).rejects.toMatchObject({ status });
  });

  it('skips ids that are not Notion ids, keeping the position of the others', async () => {
    const { raw, calls } = setup([{ json: {} }]);
    await raw.updateBoardLink(['../../pages/x', id('c2')], LINKS);
    expect(requests(calls)).toEqual(['DELETE /v1/blocks/c2']);
  });

  it('does nothing without stored blocks', async () => {
    const { gateway, calls } = setup([]);
    await gateway.updateBoardLink([], LINKS);
    expect(calls).toEqual([]);
  });
});

describe('HttpNotionGateway.removeBoardLink', () => {
  it('deletes every posted block', async () => {
    const { gateway, calls } = setup([{ json: {} }, { json: {} }]);
    await gateway.removeBoardLink(['c1', 'c2']);
    expect(requests(calls)).toEqual(['DELETE /v1/blocks/c1', 'DELETE /v1/blocks/c2']);
    expect(calls.map((call) => call.body)).toEqual([undefined, undefined]);
  });

  it('ignores blocks that are already gone', async () => {
    const { gateway, calls } = setup([{ status: 404 }, { json: {} }]);
    await expect(gateway.removeBoardLink(['c1', 'c2'])).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it.each([400, 403, 500])('fails when Notion refuses the deletion with %d', async (status) => {
    const { gateway } = setup([{ status }]);
    await expect(gateway.removeBoardLink(['c1'])).rejects.toMatchObject({ status });
  });

  it('fails when the request fails without an HTTP answer', async () => {
    const { gateway } = setup([]);
    await expect(gateway.removeBoardLink(['c1'])).rejects.toThrow('unexpected request');
  });

  it('skips ids that are not Notion ids', async () => {
    const { raw, calls } = setup([{ json: {} }]);
    await raw.removeBoardLink(['x/../../users', '', id('c2')]);
    expect(requests(calls)).toEqual(['DELETE /v1/blocks/c2']);
  });
});

describe('Notion ids in request paths (SEC-5)', () => {
  const DASHED = '0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
  const BARE = '0a1b2c3d4e5f60718293a4b5c6d7e8f9';
  const HOSTILE = [
    '',
    'page-1',
    '../users/me',
    `${DASHED}/../../users`,
    `x${DASHED}`,
    `${DASHED}x`,
    `${BARE}0`,
    BARE.slice(1),
    `g${BARE.slice(1)}`,
    `${BARE.slice(0, 8)}g${BARE.slice(9)}`,
    `${BARE.slice(0, 12)}g${BARE.slice(13)}`,
    `${BARE.slice(0, 16)}g${BARE.slice(17)}`,
    `${BARE.slice(0, 31)}g`,
    `${BARE.slice(0, 8)}--${BARE.slice(8)}`,
    `${DASHED}\n`,
    `?${BARE}`,
  ];

  it('accepts a UUID with or without dashes, in any case, and makes it canonical', () => {
    expect(canonicalNotionId(DASHED)).toBe(DASHED);
    expect(canonicalNotionId(BARE)).toBe(DASHED);
    expect(canonicalNotionId(DASHED.toUpperCase())).toBe(DASHED);
    expect(canonicalNotionId(`${BARE.slice(0, 8)}-${BARE.slice(8)}`)).toBe(DASHED);
    expect(canonicalNotionId('FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF')).toBe('ffffffff-ffff-ffff-ffff-ffffffffffff');
  });

  it.each([...HOSTILE, undefined, null, 5, [BARE], { id: BARE }])('does not take %j for a Notion id', (value) => {
    expect(canonicalNotionId(value)).toBeUndefined();
  });

  it.each(HOSTILE)('refuses to look for meetings in, read or post next to %j, without any request', async (hostile) => {
    const { raw, calls } = setup([]);
    for (const attempt of [
      () => raw.findMeetingBlocks(hostile),
      () => raw.fetchTranscript(hostile),
      () => raw.postBoardLink(DASHED, hostile, LINKS),
      ...(hostile === '' ? [] : [() => raw.postBoardLink(hostile, DASHED, LINKS)]),
    ]) {
      const error = await attempt().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidNotionIdError);
      expect(error).toMatchObject({ name: 'InvalidNotionIdError', message: 'Not a Notion id: refusing to build a request path from it' });
    }
    expect(calls).toEqual([]);
  });

  it('sends ids in canonical form, whatever form they were given in', async () => {
    const { raw, calls } = setup([{ json: { results: [] } }, NOT_A_BLOCK, { json: {} }]);
    await raw.findMeetingBlocks(BARE.toUpperCase(), [BARE, DASHED]);
    await raw.postBoardLink(BARE, 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF', LINKS);
    // (the recorded requests show ids through the alias translation, so the expectation goes through it too)
    expect(calls.map((call) => call.url)).toEqual(
      [
        `https://api.notion.com/v1/blocks/${DASHED}/children?page_size=100`,
        `https://api.notion.com/v1/blocks/${DASHED}`,
        `https://api.notion.com/v1/blocks/${DASHED}/children`,
      ].map(withAliases),
    );
    expect((calls[2]?.body as { position: unknown }).position).toEqual(
      aliased({ type: 'after_block', after_block: { id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' } }),
    );
  });

  it('treats a full-page note given in two spellings of the same id as its own parent', async () => {
    const { raw, calls } = setup([{ json: {} }]);
    await raw.postBoardLink(BARE, DASHED, LINKS);
    expect(calls[0]?.body).toEqual({ children: aliased(boardLinkBlocks(LINKS)) });
  });

  it('skips hinted blocks that are not Notion ids', async () => {
    const { raw, calls } = setup([{ json: { results: [] } }, NOT_A_BLOCK, { json: meetingBlock('n1') }]);
    const blocks = await raw.findMeetingBlocks(id('page-1'), ['../../search', '', id('n1')]);
    expect(blocks.map((block) => block.blockId)).toEqual([id('n1')]);
    expect(requests(calls)).toEqual(['GET /v1/blocks/page-1/children?page_size=100', 'GET /v1/blocks/page-1', 'GET /v1/blocks/n1']);
  });

  it('refuses to follow a transcript block id that is not a Notion id, even though Notion itself named it', async () => {
    const fetched: string[] = [];
    const gateway = new HttpNotionGateway({
      token: 't',
      sleep: async () => {},
      fetch: (async (url: string | URL | Request) => {
        fetched.push(String(url));
        return new Response(
          JSON.stringify({ ...meetingBlock(DASHED), meeting_notes: { status: 'notes_ready', children: { transcript_block_id: '../../users' } } }),
        );
      }) as typeof fetch,
    });
    await expect(gateway.fetchTranscript(DASHED)).rejects.toBeInstanceOf(InvalidNotionIdError);
    expect(fetched).toEqual([`https://api.notion.com/v1/blocks/${DASHED}`]);
  });
});

describe('HttpNotionGateway error handling', () => {
  it.each([429, 529])('waits for Retry-After and retries when Notion answers %d', async (status) => {
    const { gateway, calls, sleeps } = setup([
      { status, headers: { 'Retry-After': '2' } },
      { status, headers: { 'Retry-After': '0.5' } },
      { json: { results: [meetingBlock('b1')] } },
    ]);
    expect(await gateway.listRecentMeetingBlocks(5)).toHaveLength(1);
    expect(sleeps).toEqual([2000, 500]);
    expect(calls).toHaveLength(3);
  });

  it('waits one second when Retry-After is missing or unusable', async () => {
    const { gateway, sleeps } = setup([
      { status: 429 },
      { status: 429, headers: { 'Retry-After': 'soon' } },
      { json: { results: [] } },
    ]);
    await gateway.listRecentMeetingBlocks(5);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('never waits longer than five seconds, whatever Retry-After says', async () => {
    const { gateway, sleeps } = setup([
      { status: 429, headers: { 'Retry-After': '5' } },
      { status: 429, headers: { 'Retry-After': '3600' } },
      { json: { results: [] } },
    ]);
    await gateway.listRecentMeetingBlocks(5);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it('gives every request, retries included, its own 10 second deadline', async () => {
    const asked: number[] = [];
    const signals: AbortSignal[] = [];
    const abortAfter = (ms: number): AbortSignal => {
      asked.push(ms);
      const signal = new AbortController().signal;
      signals.push(signal);
      return signal;
    };
    const { gateway, calls } = setup([{ status: 429 }, { json: { results: [] } }], undefined, abortAfter);
    await gateway.listRecentMeetingBlocks(5);
    expect(asked).toEqual([10_000, 10_000]);
    expect(calls.map((call) => call.signal)).toEqual(signals);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('uses a real timeout signal unless told otherwise', async () => {
    const { gateway, calls } = setup([{ json: { results: [] } }]);
    await gateway.listRecentMeetingBlocks(5);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.signal?.aborted).toBe(false);
  });

  it('fails with the abort reason when a request runs into its deadline', async () => {
    const abortable = (async (_url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return new Response('{}');
    }) as typeof fetch;
    const gateway = new HttpNotionGateway({
      token: 't',
      fetch: abortable,
      sleep: async () => {},
      abortAfter: () => AbortSignal.abort(new Error('deadline')),
    });
    await expect(gateway.listRecentMeetingBlocks(5)).rejects.toThrow('deadline');
  });

  it('gives up after three attempts and reports the status', async () => {
    const { gateway, calls, sleeps } = setup([{ status: 429 }, { status: 429 }, { status: 429 }, { json: {} }]);
    const error = await gateway.fetchTranscript('page-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotionHttpError);
    expect(error).toMatchObject({
      name: 'NotionHttpError',
      status: 429,
      message: `Notion API GET /v1/blocks/${id('page-1')} failed with HTTP 429`,
    });
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it.each([400, 401, 404, 500])('fails immediately with the status on HTTP %d', async (status) => {
    const { gateway, calls, sleeps } = setup([{ status, json: { message: 'nope' } }, { json: {} }]);
    await expect(gateway.postBoardLink('p', 'b', LINKS)).rejects.toMatchObject({ status });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
});
