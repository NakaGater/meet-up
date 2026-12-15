import { describe, expect, it } from 'vitest';
import { boardLinkBlocks } from '../core/notion.js';
import { HttpNotionGateway, NotionHttpError } from './notion-http.js';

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

/** A scripted Notion API: replies are served in order; requests and backoff waits are recorded. */
function setup(replies: Reply[], baseUrl?: string, abortAfter?: (ms: number) => AbortSignal) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const queue = [...replies];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: String(init?.method),
      headers: init?.headers as Record<string, string>,
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      signal: init?.signal,
    });
    const reply = queue.shift();
    if (!reply) throw new Error(`unexpected request ${String(url)}`);
    return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200, headers: reply.headers });
  }) as typeof fetch;
  const gateway = new HttpNotionGateway({
    token: 'ntn_secret',
    fetch: fakeFetch,
    sleep: async (ms) => void sleeps.push(ms),
    baseUrl,
    abortAfter,
  });
  return { gateway, calls, sleeps };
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
    await expect(gateway.fetchTranscript('b1')).rejects.toThrow('Notion block b1 is not a meeting notes block');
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

describe('HttpNotionGateway.postBoardLink', () => {
  it('appends the board link callout right after the meeting block', async () => {
    const { gateway, calls } = setup([{ json: { results: [] } }]);
    await gateway.postBoardLink('page-1', 'b1', 'https://board.example/#/m/m1/k');
    expect(calls).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        url: 'https://api.notion.com/v1/blocks/page-1/children',
        body: {
          children: boardLinkBlocks('https://board.example/#/m/m1/k'),
          position: { type: 'after_block', after_block: { id: 'b1' } },
        },
      }),
    ]);
  });

  it('appends the link under the parent block of a nested meeting block', async () => {
    const { gateway, calls } = setup([{ json: {} }]);
    await gateway.postBoardLink('column-1', 'b1', 'https://board.example/#/m/m1/k');
    expect(requests(calls)).toEqual(['PATCH /v1/blocks/column-1/children']);
  });

  it('appends the link to a full-page meeting note itself, without a position', async () => {
    const { gateway, calls } = setup([{ json: {} }]);
    await gateway.postBoardLink('page-1', 'page-1', 'https://board.example/#/m/m1/k');
    expect(requests(calls)).toEqual(['PATCH /v1/blocks/page-1/children']);
    expect(calls[0]?.body).toEqual({ children: boardLinkBlocks('https://board.example/#/m/m1/k') });
  });

  it('refuses to post a link when the parent is unknown', async () => {
    const { gateway, calls } = setup([{ json: {} }]);
    await expect(gateway.postBoardLink('', 'b1', 'u')).rejects.toThrow(
      'Cannot post the board link: the parent of block b1 is unknown',
    );
    expect(calls).toEqual([]);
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
      message: 'Notion API GET /v1/blocks/page-1 failed with HTTP 429',
    });
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it.each([400, 401, 404, 500])('fails immediately with the status on HTTP %d', async (status) => {
    const { gateway, calls, sleeps } = setup([{ status, json: { message: 'nope' } }, { json: {} }]);
    await expect(gateway.postBoardLink('p', 'b', 'u')).rejects.toMatchObject({ status });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
});
