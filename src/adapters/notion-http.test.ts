import { describe, expect, it } from 'vitest';
import { boardLinkBlocks } from '../core/notion.js';
import { HttpNotionGateway, NotionHttpError } from './notion-http.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface Reply {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
}

/** A scripted Notion API: replies are served in order; requests and backoff waits are recorded. */
function setup(replies: Reply[], baseUrl?: string) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const queue = [...replies];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: String(init?.method),
      headers: init?.headers as Record<string, string>,
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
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

describe('HttpNotionGateway.findMeetingBlocks', () => {
  it('returns the meeting-notes blocks among all children pages of the page', async () => {
    const { gateway, calls } = setup([
      { json: { results: [paragraph('x1', 'intro'), meetingBlock('b1')], has_more: true, next_cursor: 'cur 2' } },
      { json: { results: [meetingBlock('b2', { status: 'notes_ready' })], has_more: false, next_cursor: null } },
    ]);
    const blocks = await gateway.findMeetingBlocks('page-1');
    expect(blocks).toEqual([
      {
        pageId: 'page-1',
        blockId: 'b1',
        title: 'Meeting b1',
        state: 'in_progress',
        transcriptBlockId: 'tr-b1',
        lastActivityAt: '2026-12-15T09:00:00.000Z',
      },
      {
        pageId: 'page-1',
        blockId: 'b2',
        title: 'Meeting b2',
        state: 'ended',
        transcriptBlockId: 'tr-b2',
        lastActivityAt: '2026-12-15T09:00:00.000Z',
      },
    ]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET https://api.notion.com/v1/blocks/page-1/children?page_size=100',
      'GET https://api.notion.com/v1/blocks/page-1/children?page_size=100&start_cursor=cur+2',
    ]);
    expect(calls[0]?.body).toBeUndefined();
  });

  it('authenticates with the integration token and pins the Notion API version', async () => {
    const { gateway, calls } = setup([{ json: { results: [] } }]);
    await gateway.findMeetingBlocks('page-1');
    expect(calls[0]?.headers).toMatchObject({
      Authorization: 'Bearer ntn_secret',
      'Notion-Version': '2026-12-01',
      'Content-Type': 'application/json',
    });
  });

  it('stops paging when Notion reports no more results, even if a cursor is present', async () => {
    const { gateway, calls } = setup([{ json: { results: [meetingBlock('b1')], has_more: false, next_cursor: 'stale' } }]);
    expect(await gateway.findMeetingBlocks('page-1')).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('stops paging when Notion claims more results but gives no cursor', async () => {
    const { gateway, calls } = setup([{ json: { results: [meetingBlock('b1')], has_more: true, next_cursor: null } }]);
    expect(await gateway.findMeetingBlocks('page-1')).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('returns nothing for a response without results', async () => {
    const { gateway } = setup([{ json: {} }]);
    expect(await gateway.findMeetingBlocks('page-1')).toEqual([]);
  });

  it('targets a custom base URL when configured', async () => {
    const { gateway, calls } = setup([{ json: { results: [] } }], 'http://localhost:9999');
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
        { sourceId: 's1', speaker: '田中', text: 'こんにちは' },
        { sourceId: 's2', speaker: '', text: 'no speaker here' },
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
    const { gateway } = setup([{ json: null }]);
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
});

describe('HttpNotionGateway error handling', () => {
  it.each([429, 529])('waits for Retry-After and retries when Notion answers %d', async (status) => {
    const { gateway, calls, sleeps } = setup([
      { status, headers: { 'Retry-After': '2' } },
      { status, headers: { 'Retry-After': '0.5' } },
      { json: { results: [meetingBlock('b1')] } },
    ]);
    expect(await gateway.findMeetingBlocks('page-1')).toHaveLength(1);
    expect(sleeps).toEqual([2000, 500]);
    expect(calls).toHaveLength(3);
  });

  it('waits one second when Retry-After is missing or unusable', async () => {
    const { gateway, sleeps } = setup([
      { status: 429 },
      { status: 429, headers: { 'Retry-After': 'soon' } },
      { json: { results: [] } },
    ]);
    await gateway.findMeetingBlocks('page-1');
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('gives up after three attempts and reports the status', async () => {
    const { gateway, calls, sleeps } = setup([{ status: 429 }, { status: 429 }, { status: 429 }, { json: {} }]);
    const error = await gateway.findMeetingBlocks('page-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotionHttpError);
    expect(error).toMatchObject({
      name: 'NotionHttpError',
      status: 429,
      message: 'Notion API GET /v1/blocks/page-1/children?page_size=100 failed with HTTP 429',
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
