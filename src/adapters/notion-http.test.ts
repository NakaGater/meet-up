import { describe, expect, it } from 'vitest';
import { boardLinkBlocks } from '../core/notion.js';
import { MAX_NOTE_BLOCKS, type NoteBlock } from '../core/results.js';
import { HttpNotionGateway, InvalidNotionIdError, NotionHttpError, canonicalNotionId } from './notion-http.js';

/*
 * The gateway is tested against a small fake of the Notion HTTP API (`FakeNotionApi`): a tree of blocks
 * that answers by method and path, pages its children with whatever page size the test allows, and can be
 * told to misbehave (HTTP errors, 429, quirky pagination, dropped connections). The tests state what the
 * gateway returns and what the workspace looks like afterwards, not which requests it sent: how many
 * requests, in which order and with which page size are free to change. The few facts about the requests
 * themselves that ARE requirements (credentials, API version, deadline, retry limits, ids in paths) have
 * their own tests.
 */

/**
 * Notion ids are UUIDs, and the gateway refuses anything else. Scenarios are written with short aliases
 * ('page-1', 'b1'): `id(alias)` is the UUID that spells the alias in hex.
 */
function id(alias: string): string {
  const hex = Buffer.from(alias, 'utf8').toString('hex').padEnd(32, '0');
  if (hex.length !== 32) throw new Error(`alias too long: ${alias}`);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Reply {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
  /** The connection fails: `fetch` rejects with this. */
  throws?: Error;
}

interface Seen {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: Json | undefined;
  signal: AbortSignal | null | undefined;
}

class FakeNotionApi {
  private readonly blocks = new Map<string, Json>();
  private readonly kids = new Map<string, string[]>();
  private readonly scripted = new Map<string, Reply[]>();
  private created = 0;
  /** The most children one page of a listing holds, whatever page size the client asks for (Notion: 100). */
  maxPageSize = 100;
  /** The pages the connection was given. */
  readonly pages = new Set<string>();
  /** What Notion answers as the `properties` of a page (a page that has none listed has an empty object). */
  readonly properties = new Map<string, Json>();
  readonly seen: Seen[] = [];

  /** Adds `block` as the last child of `parentId` (a page or a block); returns it as stored. */
  add(parentId: string, block: Json, parentKind: 'page_id' | 'block_id' = 'page_id'): Json {
    const stored: Json = {
      ...block,
      parent: block.parent ?? { type: parentKind, [parentKind]: parentId },
    };
    this.blocks.set(stored.id, stored);
    this.kids.set(parentId, [...(this.kids.get(parentId) ?? []), stored.id]);
    return stored;
  }

  /** The ids of the children of `parentId`, in order. */
  childrenOf(parentId: string): string[] {
    return [...(this.kids.get(parentId) ?? [])];
  }

  block(blockId: string): Json | undefined {
    return this.blocks.get(blockId);
  }

  /** The next requests for `method path` get these replies, one each; after that the fake answers normally. */
  script(method: string, path: string, ...replies: Reply[]): void {
    const key = `${method} ${path}`;
    this.scripted.set(key, [...(this.scripted.get(key) ?? []), ...replies]);
  }

  /** The requests that reached the fake for paths below /v1/blocks/<blockId>. */
  requestsFor(blockId: string, method?: string): Seen[] {
    return this.seen.filter((seen) => seen.path.startsWith(`/v1/blocks/${blockId}`) && (method === undefined || seen.method === method));
  }

  readonly fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(String(url));
    const method = String(init?.method);
    const request: Seen = {
      method,
      url: String(url),
      path: parsed.pathname,
      headers: init?.headers as Record<string, string>,
      body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Json),
      signal: init?.signal,
    };
    this.seen.push(request);
    const reply = this.scripted.get(`${method} ${parsed.pathname}`)?.shift();
    if (reply?.throws) throw reply.throws;
    if (reply)
      return new Response(JSON.stringify(reply.json ?? {}), {
        status: reply.status ?? 200,
        headers: reply.headers,
      });
    const [status, json] = this.handle(method, parsed.pathname, parsed.searchParams, request.body);
    return new Response(JSON.stringify(json), { status });
  }) as typeof fetch;

  private handle(method: string, path: string, query: URLSearchParams, body: Json | undefined): [number, unknown] {
    if (method === 'POST' && path === '/v1/blocks/meeting_notes/query') {
      const limit = Number(body?.limit);
      const all = [...this.blocks.values()].filter((block) => block.type === 'meeting_notes');
      return [200, { results: all.slice(0, limit), has_more: all.length > limit }];
    }
    // (Notion: a page is retrieved as a page; the id of a block that is no page is no page.)
    const page = /^\/v1\/pages\/([^/]+)$/.exec(path);
    if (method === 'GET' && page) return this.pages.has(page[1] as string) ? [200, { object: 'page', id: page[1], properties: this.properties.get(page[1] as string) ?? {} }] : [404, { code: 'object_not_found' }];
    const match = /^\/v1\/blocks\/([^/]+)(\/children)?$/.exec(path);
    if (!match) return [404, {}];
    const blockId = match[1] as string;
    const isChildren = match[2] !== undefined;
    if (method === 'GET' && isChildren) {
      const ids = this.kids.get(blockId) ?? [];
      const start = Number(query.get('start_cursor')?.replace('after-', '') ?? 0);
      if (Number(query.get('page_size')) > 100) return [400, { code: 'validation_error' }];
      const size = Math.min(Number(query.get('page_size')) || 100, this.maxPageSize);
      const results = ids.slice(start, start + size).map((childId) => this.blocks.get(childId));
      const more = start + size < ids.length;
      return [
        200,
        {
          results,
          has_more: more,
          next_cursor: more ? `after-${start + size}` : null,
        },
      ];
    }
    if (method === 'PATCH' && isChildren) {
      const list = [...(this.kids.get(blockId) ?? [])];
      // Notion: a position is {type: 'after_block', after_block: {id}} (or 'start' / 'end').
      if (body?.position !== undefined && body.position.type !== 'after_block') return [400, { code: 'validation_error' }];
      const after = body?.position?.after_block?.id as string | undefined;
      const at = after === undefined ? list.length : list.indexOf(after) + 1;
      const made = (body?.children as Json[]).map((child) => {
        this.created += 1;
        const stored: Json = {
          ...child,
          id: id(`new-${this.created}`),
          parent: { type: 'page_id', page_id: blockId },
        };
        this.blocks.set(stored.id, stored);
        return stored;
      });
      list.splice(at, 0, ...made.map((block) => block.id as string));
      this.kids.set(blockId, list);
      return [200, { results: made }];
    }
    const block = this.blocks.get(blockId);
    if (!block) return [404, {}];
    if (method === 'GET') return [200, block];
    if (method === 'PATCH') {
      // Notion rejects the read-only `object` and `type` when a block is rewritten.
      if (body !== undefined && ('object' in body || 'type' in body)) return [400, { code: 'validation_error' }];
      Object.assign(block, body);
      return [200, block];
    }
    if (method === 'DELETE') {
      this.blocks.delete(blockId);
      for (const [parent, ids] of this.kids)
        this.kids.set(
          parent,
          ids.filter((childId) => childId !== blockId),
        );
      return [200, block];
    }
    return [404, {}];
  }
}

function setup(options: { baseUrl?: string; abortAfter?: (ms: number) => AbortSignal } = {}) {
  const api = new FakeNotionApi();
  const sleeps: number[] = [];
  const gateway = new HttpNotionGateway({
    token: 'ntn_secret',
    fetch: api.fetch,
    sleep: async (ms) => void sleeps.push(ms),
    ...options,
  });
  return { api, gateway, sleeps };
}

const PAGE = id('page-1');

const meetingBlock = (alias: string, over: Json = {}, extra: Json = {}): Json => ({
  object: 'block',
  id: id(alias),
  type: 'meeting_notes',
  last_edited_time: '2026-12-15T09:00:00.000Z',
  meeting_notes: {
    title: [{ plain_text: `Meeting ${alias}` }],
    status: 'transcription_in_progress',
    children: { transcript_block_id: id(`tr-${alias}`) },
    ...over,
  },
  ...extra,
});

const paragraph = (alias: string, text: string): Json => ({
  object: 'block',
  id: id(alias),
  type: 'paragraph',
  paragraph: { rich_text: [{ plain_text: text }] },
});

const LINK = 'https://board.example/#/m/m1/k';

/** The link a callout block carries. */
const linkOf = (block: Json | undefined): string | undefined => block?.callout?.rich_text?.at(-1)?.text?.link?.url;

describe('HttpNotionGateway.findMeetingBlocks', () => {
  it('returns the meeting-notes blocks among the children of the page, however many result pages Notion needs', async () => {
    const { api, gateway } = setup();
    api.maxPageSize = 1;
    api.add(PAGE, paragraph('x1', 'intro'));
    api.add(PAGE, meetingBlock('b1'));
    api.add(PAGE, paragraph('x2', 'between'));
    api.add(PAGE, meetingBlock('b2', { status: 'notes_ready' }));
    expect(await gateway.findMeetingBlocks(PAGE)).toEqual([
      {
        pageId: PAGE,
        blockId: id('b1'),
        parentId: PAGE,
        title: 'Meeting b1',
        state: 'in_progress',
        transcriptBlockId: id('tr-b1'),
        lastActivityAt: '2026-12-15T09:00:00.000Z',
      },
      {
        pageId: PAGE,
        blockId: id('b2'),
        parentId: PAGE,
        title: 'Meeting b2',
        state: 'ended',
        transcriptBlockId: id('tr-b2'),
        lastActivityAt: '2026-12-15T09:00:00.000Z',
      },
    ]);
  });

  it('returns nothing for a page without children, and for a response without results', async () => {
    const { api, gateway } = setup();
    expect(await gateway.findMeetingBlocks(PAGE)).toEqual([]);
    api.script('GET', `/v1/blocks/${PAGE}/children`, { json: {} });
    expect(await gateway.findMeetingBlocks(PAGE)).toEqual([]);
  });

  it.each([
    ['reports no more results although a cursor is present', { has_more: false, next_cursor: 'stale' }],
    ['claims more results but gives no cursor', { has_more: true, next_cursor: null }],
  ])('stops paging when Notion %s', async (_name, paging) => {
    const { api, gateway } = setup();
    api.script('GET', `/v1/blocks/${PAGE}/children`, {
      json: { results: [meetingBlock('b1')], ...paging },
    });
    expect(await gateway.findMeetingBlocks(PAGE)).toHaveLength(1);
    expect(api.requestsFor(PAGE, 'GET').filter((seen) => seen.path.endsWith('/children'))).toHaveLength(1);
  });

  it('finds a full-page meeting note: the page itself is the meeting block', async () => {
    const { api, gateway } = setup();
    api.add(id('folder-page'), meetingBlock('page-1'));
    api.add(PAGE, paragraph('x1', 'notes'));
    expect(await gateway.findMeetingBlocks(PAGE)).toEqual([
      expect.objectContaining({
        pageId: PAGE,
        blockId: PAGE,
        parentId: id('folder-page'),
        title: 'Meeting page-1',
      }),
    ]);
  });

  it.each([404, 400])('carries on when Notion answers %d for the page as a block', async (status) => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.script('GET', `/v1/blocks/${PAGE}`, { status });
    expect(await gateway.findMeetingBlocks(PAGE)).toMatchObject([{ blockId: id('b1') }]);
  });

  it.each([401, 500])('fails when reading the page as a block fails with %d', async (status) => {
    const { api, gateway } = setup();
    api.script('GET', `/v1/blocks/${PAGE}`, { status });
    await expect(gateway.findMeetingBlocks(PAGE)).rejects.toMatchObject({
      status,
    });
  });

  it('fails when reading the page as a block fails without an HTTP answer', async () => {
    const { api, gateway } = setup();
    api.script('GET', `/v1/blocks/${PAGE}`, {
      throws: new Error('connection reset'),
    });
    await expect(gateway.findMeetingBlocks(PAGE)).rejects.toThrow('connection reset');
  });

  it('finds meeting blocks nested anywhere in the page when they are hinted', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.add(id('column-1'), meetingBlock('n1', {}, { parent: { type: 'block_id', block_id: id('column-1') } }), 'block_id');
    api.add(id('column-1'), paragraph('x1', 'just text'), 'block_id');
    const unhinted = await gateway.findMeetingBlocks(PAGE);
    expect(unhinted.map((block) => block.blockId)).toEqual([id('b1')]);
    const hinted = await gateway.findMeetingBlocks(PAGE, [id('x1'), id('n1')]);
    expect(hinted).toMatchObject([
      { pageId: PAGE, blockId: id('b1'), parentId: PAGE },
      { pageId: PAGE, blockId: id('n1'), parentId: id('column-1') },
    ]);
  });

  it('reports a block once however it is found, and does not fetch the same block twice', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.add(id('column-1'), meetingBlock('n1'), 'block_id');
    const blocks = await gateway.findMeetingBlocks(PAGE, [id('b1'), id('n1'), id('n1'), PAGE, id('n1').toUpperCase()]);
    expect(blocks.map((block) => block.blockId)).toEqual([id('b1'), id('n1')]);
    expect(api.requestsFor(id('n1'))).toHaveLength(1);
    expect(api.requestsFor(id('b1'))).toHaveLength(0);
  });

  it('keeps the first report when Notion returns a block more than once', async () => {
    const { api, gateway } = setup();
    api.script('GET', `/v1/blocks/${PAGE}/children`, {
      json: {
        results: [meetingBlock('b1'), meetingBlock('b1', { status: 'notes_ready' })],
      },
    });
    expect(await gateway.findMeetingBlocks(PAGE)).toMatchObject([{ blockId: id('b1'), state: 'in_progress' }]);
  });

  it.each([404, 403, 500])('ignores a hinted block that cannot be read (%d) and finds the others', async (status) => {
    const { api, gateway } = setup();
    api.add(id('column-1'), meetingBlock('n2'), 'block_id');
    api.script('GET', `/v1/blocks/${id('n1')}`, { status });
    expect(await gateway.findMeetingBlocks(PAGE, [id('n1'), id('n2')])).toMatchObject([{ blockId: id('n2') }]);
  });

  it('ignores a hinted block when the request for it fails altogether', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.script('GET', `/v1/blocks/${id('n1')}`, {
      throws: new Error('connection reset'),
    });
    expect(await gateway.findMeetingBlocks(PAGE, [id('n1')])).toMatchObject([{ blockId: id('b1') }]);
  });

  it('skips hinted blocks that are not Notion ids', async () => {
    const { api, gateway } = setup();
    api.add(id('column-1'), meetingBlock('n1'), 'block_id');
    const blocks = await gateway.findMeetingBlocks(PAGE, ['../../search', '', id('n1')]);
    expect(blocks.map((block) => block.blockId)).toEqual([id('n1')]);
    expect(api.seen.every((seen) => /^\/v1\/blocks\/[0-9a-f-]{36}(\/children)?$/.test(seen.path))).toBe(true);
  });

  it('talks to the base URL it is configured with', async () => {
    const { api, gateway } = setup({ baseUrl: 'http://localhost:9999' });
    await gateway.findMeetingBlocks(PAGE);
    expect(api.seen.length).toBeGreaterThan(0);
    expect(api.seen.every((seen) => seen.url.startsWith('http://localhost:9999/v1/blocks/'))).toBe(true);
  });
});

describe('HttpNotionGateway.canReadPage', () => {
  it('asks Notion once for the page, as a page, and says yes when Notion has it for this connection', async () => {
    const { api, gateway, sleeps } = setup();
    api.pages.add(PAGE);
    expect(await gateway.canReadPage(PAGE)).toBe(true);
    expect(await gateway.canReadPage(PAGE.replaceAll('-', '').toUpperCase())).toBe(true);
    expect(api.seen.map((seen) => [seen.method, seen.url])).toEqual([
      ['GET', `https://api.notion.com/v1/pages/${PAGE}`],
      ['GET', `https://api.notion.com/v1/pages/${PAGE}`],
    ]);
    expect(sleeps).toEqual([]);
  });

  it('says no for a block that is no page, though the connection can read it and its children (security review)', async () => {
    const { api, gateway } = setup();
    api.pages.add(PAGE);
    const block = api.add(PAGE, paragraph('x1', 'a block in the page'));
    api.add(block.id, paragraph('x2', 'its child'), 'block_id');
    expect(await gateway.canReadPage(block.id)).toBe(false);
    expect(api.seen.map((seen) => seen.path)).toEqual([`/v1/pages/${block.id}`]);
  });

  it.each([404, 400])('says no when Notion answers %d: no such page for this connection', async (status) => {
    const { api, gateway } = setup();
    api.script('GET', `/v1/pages/${PAGE}`, { status });
    expect(await gateway.canReadPage(PAGE)).toBe(false);
    expect(api.seen).toHaveLength(1);
  });

  it.each([401, 403, 429, 500, 503])('fails when Notion answers %d, after the one request: whoever registers a page is not kept waiting for retries', async (status) => {
    const { api, gateway, sleeps } = setup();
    api.script('GET', `/v1/pages/${PAGE}`, { status }, { status });
    await expect(gateway.canReadPage(PAGE)).rejects.toMatchObject({ name: 'NotionHttpError', status });
    expect(api.seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('fails when Notion does not answer, and refuses what is no Notion id without a request', async () => {
    const { api, gateway } = setup();
    api.script('GET', `/v1/pages/${PAGE}`, { throws: new Error('connection reset') });
    await expect(gateway.canReadPage(PAGE)).rejects.toThrow('connection reset');
    expect(api.seen).toHaveLength(1);
    await expect(gateway.canReadPage('../users/me')).rejects.toBeInstanceOf(InvalidNotionIdError);
    expect(api.seen).toHaveLength(1);
  });
});

describe('HttpNotionGateway.pageTitle', () => {
  const titled = (text: string): Json => ({ Name: { id: 'title', type: 'title', title: [{ plain_text: text }] } });

  it('asks Notion once for the page, as canReadPage does, and returns its title', async () => {
    const { api, gateway, sleeps } = setup();
    api.pages.add(PAGE);
    api.properties.set(PAGE, titled('週次の定例'));
    expect(await gateway.pageTitle(PAGE)).toBe('週次の定例');
    expect(api.seen.map((seen) => [seen.method, seen.url])).toEqual([['GET', `https://api.notion.com/v1/pages/${PAGE}`]]);
    expect(sleeps).toEqual([]);
  });

  it('joins the pieces of a title, and finds the title among the other properties of a database page', async () => {
    const { api, gateway } = setup();
    api.pages.add(PAGE);
    api.properties.set(PAGE, {
      Status: { id: 's', type: 'select', select: { name: 'Done' } },
      Name: { id: 'title', type: 'title', title: [{ plain_text: 'Plan ' }, { plain_text: 'B' }] },
    });
    expect(await gateway.pageTitle(PAGE)).toBe('Plan B');
  });

  it('takes the text of the pieces that have text, and nothing of the others', async () => {
    const { api, gateway } = setup();
    api.pages.add(PAGE);
    api.properties.set(PAGE, { Name: { type: 'title', title: [{ plain_text: 'A' }, { plain_text: 5 }, {}, { plain_text: 'B' }] } });
    expect(await gateway.pageTitle(PAGE)).toBe('AB');
  });

  it.each([
    ['has no title property', {}],
    ['has an empty title', { Name: { type: 'title', title: [] } }],
    ['has a title that is blank', { Name: { type: 'title', title: [{ plain_text: '  ' }] } }],
    ['has a title of an unexpected shape', { Name: { type: 'title', title: 'x' } }],
  ])('has no title for a page that %s', async (_name, properties) => {
    const { api, gateway } = setup();
    api.pages.add(PAGE);
    api.properties.set(PAGE, properties);
    expect(await gateway.pageTitle(PAGE)).toBeUndefined();
  });

  it('has no title for a page the connection cannot read, and fails when Notion cannot be asked', async () => {
    const { api, gateway } = setup();
    expect(await gateway.pageTitle(PAGE)).toBeUndefined();
    api.script('GET', `/v1/pages/${PAGE}`, { status: 503 });
    await expect(gateway.pageTitle(PAGE)).rejects.toMatchObject({ name: 'NotionHttpError', status: 503 });
    await expect(gateway.pageTitle('../users/me')).rejects.toBeInstanceOf(InvalidNotionIdError);
  });
});

describe('HttpNotionGateway.fetchTranscript', () => {
  it('returns the title, the state and the segments of every page of the transcript, in order', async () => {
    const { api, gateway } = setup();
    api.maxPageSize = 1;
    api.add(PAGE, meetingBlock('b1'));
    api.add(id('tr-b1'), paragraph('s1', '田中: こんにちは'), 'block_id');
    api.add(id('tr-b1'), paragraph('s2', 'no speaker here'), 'block_id');
    api.add(id('tr-b1'), paragraph('s3', '佐藤: 以上です'), 'block_id');
    expect(await gateway.fetchTranscript(id('b1'))).toEqual({
      state: 'in_progress',
      title: 'Meeting b1',
      segments: [
        { sourceId: `${id('s1')}:0`, speaker: '田中', text: 'こんにちは' },
        { sourceId: `${id('s2')}:0`, speaker: '', text: 'no speaker here' },
        { sourceId: `${id('s3')}:0`, speaker: '佐藤', text: '以上です' },
      ],
    });
  });

  it('reports ended once Notion has finished the meeting', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1', { status: 'notes_ready' }));
    expect((await gateway.fetchTranscript(id('b1'))).state).toBe('ended');
  });

  it('treats a meeting that has not started as in progress with an empty transcript, and does not look for children', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1', { status: 'transcription_not_started', children: {} }));
    expect(await gateway.fetchTranscript(id('b1'))).toEqual({
      state: 'in_progress',
      title: 'Meeting b1',
      segments: [],
    });
    expect(api.seen.filter((seen) => seen.path.endsWith('/children'))).toEqual([]);
  });

  it('fails clearly when the block is not a meeting-notes block', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('b1', 'hello'));
    await expect(gateway.fetchTranscript(id('b1'))).rejects.toThrow(/not a meeting notes block/);
  });

  it('fails with the status when the block cannot be read', async () => {
    const { gateway } = setup();
    await expect(gateway.fetchTranscript(id('missing'))).rejects.toMatchObject({
      name: 'NotionHttpError',
      status: 404,
    });
  });
});

describe('HttpNotionGateway.listRecentMeetingBlocks', () => {
  it('returns the meeting-notes blocks, latest activity first, at most `limit` of what Notion returns', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('old', {}, { last_edited_time: '2026-12-14T08:00:00.000Z' }));
    api.add(PAGE, meetingBlock('new', {}, { last_edited_time: '2026-12-15T10:00:00.000Z' }));
    api.add(
      PAGE,
      meetingBlock('mid', {
        recording: { end_time: '2026-12-15T07:00:00.000Z' },
      }),
    );
    const all = await gateway.listRecentMeetingBlocks(20);
    expect(all.map((block) => block.blockId)).toEqual([id('new'), id('mid'), id('old')]);
    expect(all.map((block) => block.pageId)).toEqual([PAGE, PAGE, PAGE]);
    expect(await gateway.listRecentMeetingBlocks(2)).toHaveLength(2);
  });

  it('leaves out results that are not meeting-notes blocks', async () => {
    const { api, gateway } = setup();
    api.script('POST', '/v1/blocks/meeting_notes/query', {
      json: { results: [paragraph('noise', 'x'), meetingBlock('b1')] },
    });
    expect((await gateway.listRecentMeetingBlocks(5)).map((block) => block.blockId)).toEqual([id('b1')]);
  });

  it('returns nothing when the response has no results', async () => {
    const { api, gateway } = setup();
    api.script('POST', '/v1/blocks/meeting_notes/query', { json: {} });
    expect(await gateway.listRecentMeetingBlocks(5)).toEqual([]);
  });
});

describe('HttpNotionGateway.postBoardLink', () => {
  it('puts the board link callout right after the meeting block and returns the ids of the blocks it created', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('before', 'intro'));
    api.add(PAGE, meetingBlock('b1'));
    api.add(PAGE, paragraph('after', 'outro'));
    const created = await gateway.postBoardLink(PAGE, id('b1'), LINK);
    expect(created).toHaveLength(1);
    expect(api.childrenOf(PAGE)).toEqual([id('before'), id('b1'), ...created, id('after')]);
    expect(api.block(created[0] as string)).toMatchObject({ type: 'callout' });
    expect(linkOf(api.block(created[0] as string))).toBe(LINK);
  });

  it('puts the link under the parent block of a nested meeting block', async () => {
    const { api, gateway } = setup();
    api.add(id('column-1'), meetingBlock('b1'), 'block_id');
    api.add(id('column-1'), paragraph('after', 'outro'), 'block_id');
    const created = await gateway.postBoardLink(id('column-1'), id('b1'), LINK);
    expect(api.childrenOf(id('column-1'))).toEqual([id('b1'), ...created, id('after')]);
    expect(api.childrenOf(PAGE)).toEqual([]);
  });

  it('appends the link to a full-page meeting note itself, at the end', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('first', 'notes'));
    api.add(PAGE, paragraph('second', 'more notes'));
    const created = await gateway.postBoardLink(PAGE, PAGE, LINK);
    expect(api.childrenOf(PAGE)).toEqual([id('first'), id('second'), ...created]);
  });

  it('treats a full-page note given in two spellings of the same id as its own parent', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('first', 'notes'));
    const created = await gateway.postBoardLink(PAGE.replaceAll('-', '').toUpperCase(), PAGE, LINK);
    expect(api.childrenOf(PAGE)).toEqual([id('first'), ...created]);
  });

  it('posts and rewrites the callout in the language it is asked for', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    const [posted] = await gateway.postBoardLink(PAGE, id('b1'), LINK, false, 'en');
    const words = (): string => JSON.stringify(api.block(posted as string));
    expect(words()).toContain('Live meeting board (anyone with this link');
    await gateway.updateBoardLink([posted as string], LINK, false, 'ja');
    expect(words()).toContain('ライブ議事ボード');
    await gateway.updateBoardLink([posted as string], LINK, false, 'en');
    expect(words()).toContain('Live meeting board (anyone with this link');
  });

  it('refuses to post a link when the parent is unknown, without a request', async () => {
    const { api, gateway } = setup();
    await expect(gateway.postBoardLink('', id('b1'), LINK)).rejects.toThrow(/parent/);
    expect(api.seen).toEqual([]);
  });

  it('returns the created ids in canonical form and leaves out whatever is not a Notion id', async () => {
    const { api, gateway } = setup();
    api.script('PATCH', `/v1/blocks/${PAGE}/children`, {
      json: {
        results: [{ id: 'AAAAAAAABBBBCCCCDDDDEEEEEEEEEEEE' }, { id: '../../users' }, {}, null, { id: 7 }, { id: id('ok') }],
      },
    });
    expect(await gateway.postBoardLink(PAGE, id('b'), LINK)).toEqual(['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', id('ok')]);
  });

  it('returns no ids when Notion answers without results', async () => {
    const { api, gateway } = setup();
    api.script('PATCH', `/v1/blocks/${PAGE}/children`, { json: {} });
    expect(await gateway.postBoardLink(PAGE, id('b'), LINK)).toEqual([]);
  });
});

describe('HttpNotionGateway.updateBoardLink', () => {
  const NEW_LINK = 'https://board.example/#/m/m1/k2';

  it('rewrites the posted callout in place with the new link: same block, same place', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    const [callout] = await gateway.postBoardLink(PAGE, id('b1'), LINK);
    await gateway.updateBoardLink([callout as string], NEW_LINK);
    expect(api.childrenOf(PAGE)).toEqual([id('b1'), callout]);
    expect(linkOf(api.block(callout as string))).toBe(NEW_LINK);
    expect(api.block(callout as string)).toMatchObject({
      id: callout,
      type: 'callout',
    });
  });

  it('deletes stored blocks that the new callout has no counterpart for', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, { ...(boardLinkBlocks(LINK)[0] as Json), id: id('c1') });
    api.add(PAGE, { ...(boardLinkBlocks(LINK)[0] as Json), id: id('c2') });
    await gateway.updateBoardLink([id('c1'), id('c2')], NEW_LINK);
    expect(api.childrenOf(PAGE)).toEqual([id('c1')]);
    expect(linkOf(api.block(id('c1')))).toBe(NEW_LINK);
  });

  it('carries on when a block is gone, for the rewrite and for the deletion alike', async () => {
    const { gateway } = setup();
    await expect(gateway.updateBoardLink([id('c1'), id('c2')], NEW_LINK)).resolves.toBeUndefined();
  });

  it.each([400, 401, 500])('fails when Notion refuses the rewrite with %d', async (status) => {
    const { api, gateway } = setup();
    api.script('PATCH', `/v1/blocks/${id('c1')}`, { status });
    await expect(gateway.updateBoardLink([id('c1')], NEW_LINK)).rejects.toMatchObject({ status });
  });

  it.each([429, 529])('S3: does not wait when Notion answers %d to the rewrite or to the deletion: one request, then it fails with the status', async (status) => {
    const { api, gateway, sleeps } = setup();
    api.add(PAGE, { ...(boardLinkBlocks(LINK)[0] as Json), id: id('c1') });
    api.add(PAGE, { ...(boardLinkBlocks(LINK)[0] as Json), id: id('c2') });
    api.script('PATCH', `/v1/blocks/${id('c1')}`, { status, headers: { 'Retry-After': '1' } });
    await expect(gateway.updateBoardLink([id('c1'), id('c2')], NEW_LINK)).rejects.toMatchObject({ name: 'NotionHttpError', status });
    api.script('DELETE', `/v1/blocks/${id('c2')}`, { status, headers: { 'Retry-After': '1' } });
    await expect(gateway.updateBoardLink([id('c1'), id('c2')], NEW_LINK)).rejects.toMatchObject({ name: 'NotionHttpError', status });
    expect(sleeps).toEqual([]);
    expect(api.seen.map((seen) => `${seen.method} ${seen.path}`)).toEqual([`PATCH /v1/blocks/${id('c1')}`, `PATCH /v1/blocks/${id('c1')}`, `DELETE /v1/blocks/${id('c2')}`]);
    // The second block was not deleted.
    expect(api.childrenOf(PAGE)).toEqual([id('c1'), id('c2')]);
  });

  it('skips ids that are not Notion ids but keeps the position of the others', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, { ...(boardLinkBlocks(LINK)[0] as Json), id: id('c2') });
    await gateway.updateBoardLink(['../../pages/x', id('c2')], NEW_LINK);
    // The second stored block has no counterpart in the new callout: it is deleted, nothing else is touched.
    expect(api.childrenOf(PAGE)).toEqual([]);
    expect(api.seen.every((seen) => seen.path === `/v1/blocks/${id('c2')}`)).toBe(true);
  });

  it('does nothing without stored blocks', async () => {
    const { api, gateway } = setup();
    await gateway.updateBoardLink([], NEW_LINK);
    expect(api.seen).toEqual([]);
  });
});

describe('HttpNotionGateway.removeBoardLink', () => {
  it('deletes every posted block and leaves the rest of the page alone', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    const created = await gateway.postBoardLink(PAGE, id('b1'), LINK);
    await gateway.removeBoardLink(created);
    expect(api.childrenOf(PAGE)).toEqual([id('b1')]);
  });

  it('ignores blocks that are already gone, and still deletes the others', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, { ...(boardLinkBlocks(LINK)[0] as Json), id: id('c2') });
    await expect(gateway.removeBoardLink([id('c1'), id('c2')])).resolves.toBeUndefined();
    expect(api.childrenOf(PAGE)).toEqual([]);
  });

  it.each([400, 403, 500])('fails when Notion refuses the deletion with %d', async (status) => {
    const { api, gateway } = setup();
    api.script('DELETE', `/v1/blocks/${id('c1')}`, { status });
    await expect(gateway.removeBoardLink([id('c1')])).rejects.toMatchObject({
      status,
    });
  });

  it('fails when the request fails without an HTTP answer', async () => {
    const { api, gateway } = setup();
    api.script('DELETE', `/v1/blocks/${id('c1')}`, {
      throws: new Error('connection reset'),
    });
    await expect(gateway.removeBoardLink([id('c1')])).rejects.toThrow('connection reset');
  });

  it('skips ids that are not Notion ids', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, { ...(boardLinkBlocks(LINK)[0] as Json), id: id('c2') });
    await gateway.removeBoardLink(['x/../../users', '', id('c2')]);
    expect(api.childrenOf(PAGE)).toEqual([]);
    expect(api.seen.every((seen) => seen.path === `/v1/blocks/${id('c2')}`)).toBe(true);
  });
});

describe('the embedded board (postBoardLink / updateBoardLink with embed)', () => {
  const NEW_LINK = 'https://board.example/#/m/m1/k2';

  it('posts the callout and, right after it, an embed block with the same link', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.add(PAGE, paragraph('after', 'notes'));
    const created = await gateway.postBoardLink(PAGE, id('b1'), LINK, true);
    expect(created).toHaveLength(2);
    expect(api.childrenOf(PAGE)).toEqual([id('b1'), ...created, id('after')]);
    expect(linkOf(api.block(created[0] as string))).toBe(LINK);
    expect(api.block(created[1] as string)).toMatchObject({ type: 'embed', embed: { url: LINK } });
  });

  it('posts no embed block unless asked to', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    const created = await gateway.postBoardLink(PAGE, id('b1'), LINK);
    expect(created).toHaveLength(1);
    expect(api.block(created[0] as string)).toMatchObject({ type: 'callout' });
    expect(await gateway.postBoardLink(PAGE, id('b1'), LINK, false)).toHaveLength(1);
  });

  it('rewrites both blocks in place with the new link', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    const created = await gateway.postBoardLink(PAGE, id('b1'), LINK, true);
    await gateway.updateBoardLink(created, NEW_LINK, true);
    expect(api.childrenOf(PAGE)).toEqual([id('b1'), ...created]);
    expect(linkOf(api.block(created[0] as string))).toBe(NEW_LINK);
    expect(api.block(created[1] as string)).toMatchObject({ type: 'embed', embed: { url: NEW_LINK } });
  });

  it('removes a posted embed block when the board is no longer to be embedded, and adds none to a callout posted without', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    const created = await gateway.postBoardLink(PAGE, id('b1'), LINK, true);
    await gateway.updateBoardLink(created, NEW_LINK);
    expect(api.childrenOf(PAGE)).toEqual([id('b1'), created[0]]);
    await gateway.updateBoardLink([created[0] as string], LINK, true);
    expect(api.childrenOf(PAGE)).toEqual([id('b1'), created[0]]);
    expect(linkOf(api.block(created[0] as string))).toBe(LINK);
  });
});

describe('HttpNotionGateway.writeResults', () => {
  const blocks: NoteBlock[] = [
    { type: 'heading', level: 2, text: '会議の結果' },
    { type: 'paragraph', text: 'サマリー' },
    { type: 'todo', text: '見積もり（担当：田中）', checked: true },
  ];
  const textOf = (block: Json | undefined): string | undefined => block?.[block.type]?.rich_text?.[0]?.text?.content;

  it('appends the section to the end of the page as native blocks and returns their ids in order', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.add(PAGE, paragraph('mine', 'my notes'));
    const created = await gateway.writeResults(PAGE, [], blocks);
    expect(created).toHaveLength(3);
    expect(api.childrenOf(PAGE)).toEqual([id('b1'), id('mine'), ...created]);
    expect(created.map((blockId) => api.block(blockId)?.type)).toEqual(['heading_2', 'paragraph', 'to_do']);
    expect(created.map((blockId) => textOf(api.block(blockId)))).toEqual(['会議の結果', 'サマリー', '見積もり（担当：田中）']);
    expect(api.block(created[2] as string)?.to_do.checked).toBe(true);
  });

  it('replaces the section written before: exactly its blocks go, everything else on the page stays', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('before', 'written by a person'));
    const first = await gateway.writeResults(PAGE.replaceAll('-', '').toUpperCase(), [], blocks);
    api.add(PAGE, paragraph('after', 'added by a person later'));
    const second = await gateway.writeResults(PAGE, first, [{ type: 'paragraph', text: '書き直し' }]);
    expect(api.childrenOf(PAGE)).toEqual([id('before'), id('after'), ...second]);
    expect(second.map((blockId) => textOf(api.block(blockId)))).toEqual(['書き直し']);
    expect(first.some((blockId) => second.includes(blockId))).toBe(false);
  });

  it('makes the whole section with one append', async () => {
    const { api, gateway } = setup();
    const full = Array.from({ length: MAX_NOTE_BLOCKS }, (_, index): NoteBlock => ({ type: 'bullet', text: `項目${index}` }));
    const created = await gateway.writeResults(PAGE, [], full);
    expect(created).toHaveLength(MAX_NOTE_BLOCKS);
    expect(api.requestsFor(PAGE, 'PATCH')).toHaveLength(1);
  });

  it('refuses more blocks than one append takes, without a request', async () => {
    const { api, gateway } = setup();
    const tooMany = Array.from({ length: MAX_NOTE_BLOCKS + 1 }, (): NoteBlock => ({ type: 'bullet', text: 'x' }));
    await expect(gateway.writeResults(PAGE, [id('old')], tooMany)).rejects.toThrow(RangeError);
    expect(api.seen).toEqual([]);
  });

  it('refuses a page that is not a Notion id, without a request', async () => {
    const { api, gateway } = setup();
    await expect(gateway.writeResults('../../users', [id('old')], blocks)).rejects.toThrow(InvalidNotionIdError);
    await expect(gateway.writeResults('', [], blocks)).rejects.toThrow(InvalidNotionIdError);
    expect(api.seen).toEqual([]);
  });

  it('skips earlier ids that are not Notion ids, and deletes the others', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('old', 'old section'));
    const created = await gateway.writeResults(PAGE, ['x/../../users', '', id('old')], blocks);
    expect(api.childrenOf(PAGE)).toEqual(created);
    expect(api.seen.every((seen) => seen.path === `/v1/blocks/${id('old')}` || seen.path === `/v1/blocks/${PAGE}/children`)).toBe(true);
  });

  it.each([404, 400])('writes the new section although an earlier block is gone or cannot be deleted any more (%d)', async (status) => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('old2', 'old section'));
    api.script('DELETE', `/v1/blocks/${id('old1')}`, { status });
    const created = await gateway.writeResults(PAGE, [id('old1'), id('old2')], blocks);
    expect(api.childrenOf(PAGE)).toEqual(created);
  });

  it.each([401, 403, 500])('appends nothing when an earlier block cannot be deleted (%d)', async (status) => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('old1', 'old section'));
    api.add(PAGE, paragraph('old2', 'old section'));
    api.script('DELETE', `/v1/blocks/${id('old1')}`, { status });
    await expect(gateway.writeResults(PAGE, [id('old1'), id('old2')], blocks)).rejects.toMatchObject({ name: 'NotionHttpError', status });
    expect(api.childrenOf(PAGE)).toEqual([id('old1'), id('old2')]);
  });

  it('fails when Notion refuses the append, having removed the earlier section', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, paragraph('old', 'old section'));
    api.script('PATCH', `/v1/blocks/${PAGE}/children`, { status: 500 });
    await expect(gateway.writeResults(PAGE, [id('old')], blocks)).rejects.toMatchObject({ status: 500 });
    expect(api.childrenOf(PAGE)).toEqual([]);
  });

  it('waits out a rate limit, for a deletion and for the append alike', async () => {
    const { api, gateway, sleeps } = setup();
    api.add(PAGE, paragraph('old', 'old section'));
    api.script('DELETE', `/v1/blocks/${id('old')}`, { status: 429, headers: { 'Retry-After': '2' } });
    api.script('PATCH', `/v1/blocks/${PAGE}/children`, { status: 429, headers: { 'Retry-After': '3' } });
    const created = await gateway.writeResults(PAGE, [id('old')], blocks);
    expect(api.childrenOf(PAGE)).toEqual(created);
    expect(sleeps).toEqual([2000, 3000]);
  });

  it('returns the created ids in canonical form and leaves out whatever is not a Notion id', async () => {
    const { api, gateway } = setup();
    api.script('PATCH', `/v1/blocks/${PAGE}/children`, { json: { results: [{ id: 'AAAAAAAABBBBCCCCDDDDEEEEEEEEEEEE' }, { id: '../x' }, null, { id: id('ok') }] } });
    expect(await gateway.writeResults(PAGE, [], blocks)).toEqual(['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', id('ok')]);
  });
});

describe('what every request carries', () => {
  it('authenticates with the integration token, pins the Notion API version and sends JSON', async () => {
    const { api, gateway } = setup();
    await gateway.findMeetingBlocks(PAGE);
    await gateway.listRecentMeetingBlocks(3);
    await gateway.postBoardLink(PAGE, id('b1'), LINK);
    await gateway.removeBoardLink([id('c1')]);
    expect(api.seen.length).toBeGreaterThanOrEqual(4);
    for (const seen of api.seen) {
      expect(seen.headers).toMatchObject({
        Authorization: 'Bearer ntn_secret',
        'Notion-Version': '2026-12-01',
        'Content-Type': 'application/json',
      });
    }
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
    const { api, gateway } = setup();
    for (const attempt of [
      () => gateway.findMeetingBlocks(hostile),
      () => gateway.fetchTranscript(hostile),
      () => gateway.postBoardLink(DASHED, hostile, LINK),
      ...(hostile === '' ? [] : [() => gateway.postBoardLink(hostile, DASHED, LINK)]),
    ]) {
      const error = await attempt().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidNotionIdError);
      expect(error).toMatchObject({ name: 'InvalidNotionIdError' });
    }
    expect(api.seen).toEqual([]);
  });

  it('sends ids in canonical form, whatever form they were given in', async () => {
    const { api, gateway } = setup();
    api.add(DASHED, meetingBlock('b1'));
    await gateway.findMeetingBlocks(BARE.toUpperCase(), [BARE, DASHED]);
    await gateway.postBoardLink(BARE, 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF', LINK);
    expect(api.seen.length).toBeGreaterThan(0);
    for (const seen of api.seen) expect(seen.path).toMatch(/^\/v1\/blocks\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\/children)?$/);
    expect(api.childrenOf(DASHED)).toHaveLength(2);
  });

  it('refuses to follow a transcript block id that is not a Notion id, even though Notion itself named it', async () => {
    const { api, gateway } = setup();
    api.add(PAGE, {
      ...meetingBlock('b1'),
      meeting_notes: {
        status: 'notes_ready',
        children: { transcript_block_id: '../../users' },
      },
    });
    await expect(gateway.fetchTranscript(id('b1'))).rejects.toBeInstanceOf(InvalidNotionIdError);
    expect(api.seen.map((seen) => seen.path)).toEqual([`/v1/blocks/${id('b1')}`]);
  });
});

describe('HttpNotionGateway error handling', () => {
  const QUERY = '/v1/blocks/meeting_notes/query';

  it.each([429, 529])('waits for Retry-After and retries when Notion answers %d', async (status) => {
    const { api, gateway, sleeps } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.script('POST', QUERY, { status, headers: { 'Retry-After': '2' } }, { status, headers: { 'Retry-After': '0.5' } });
    expect(await gateway.listRecentMeetingBlocks(5)).toHaveLength(1);
    expect(sleeps).toEqual([2000, 500]);
  });

  it('waits one second when Retry-After is missing or unusable', async () => {
    const { api, gateway, sleeps } = setup();
    api.script('POST', QUERY, { status: 429 }, { status: 429, headers: { 'Retry-After': 'soon' } });
    await gateway.listRecentMeetingBlocks(5);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('never waits longer than five seconds, whatever Retry-After says', async () => {
    const { api, gateway, sleeps } = setup();
    api.script('POST', QUERY, { status: 429, headers: { 'Retry-After': '5' } }, { status: 429, headers: { 'Retry-After': '3600' } });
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
    const { api, gateway } = setup({ abortAfter });
    api.script('POST', QUERY, { status: 429 });
    await gateway.listRecentMeetingBlocks(5);
    expect(asked).toEqual([10_000, 10_000]);
    expect(api.seen.map((seen) => seen.signal)).toEqual(signals);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('uses a real timeout signal unless told otherwise', async () => {
    const { api, gateway } = setup();
    await gateway.listRecentMeetingBlocks(5);
    expect(api.seen[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(api.seen[0]?.signal?.aborted).toBe(false);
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
    const { api, gateway, sleeps } = setup();
    api.add(PAGE, meetingBlock('b1'));
    api.script('GET', `/v1/blocks/${id('b1')}`, { status: 429 }, { status: 429 }, { status: 429 });
    const error = await gateway.fetchTranscript(id('b1')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotionHttpError);
    expect(error).toMatchObject({ name: 'NotionHttpError', status: 429 });
    expect(api.requestsFor(id('b1'))).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it.each([400, 401, 404, 500])('fails immediately with the status on HTTP %d, without retrying', async (status) => {
    const { api, gateway, sleeps } = setup();
    api.script('PATCH', `/v1/blocks/${PAGE}/children`, {
      status,
      json: { message: 'nope' },
    });
    await expect(gateway.postBoardLink(PAGE, id('b'), LINK)).rejects.toMatchObject({ status });
    expect(api.seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
});
