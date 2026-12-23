import type { Language } from '../core/language.js';
import { boardLinkBlocks, noteBlocks, parseMeetingBlock, parseTranscriptBlocks } from '../core/notion.js';
import { MAX_NOTE_BLOCKS, type NoteBlock } from '../core/results.js';
import type { NotionGateway } from '../core/ports.js';
import type { DetectedMeetingBlock, SourceTranscript } from '../core/types.js';

export const NOTION_VERSION = '2026-12-01';
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 1000;
/** Longest honoured Retry-After: callers (webhook, tick) have their own deadlines. */
const MAX_RETRY_MS = 5000;
/** Deadline of a single HTTP request. */
const REQUEST_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;

export class NotionHttpError extends Error {
  constructor(
    readonly status: number,
    request: string,
  ) {
    // Stryker disable next-line StringLiteral: diagnostic text for logs; callers act on `status`
    super(`Notion API ${request} failed with HTTP ${status}`);
    this.name = 'NotionHttpError';
  }
}

export interface HttpNotionGatewayOptions {
  token: string;
  fetch: typeof fetch;
  /** Waits the given number of milliseconds (rate-limit backoff). */
  sleep: (ms: number) => Promise<void>;
  baseUrl?: string;
  /** Makes the signal that aborts a request after `ms` milliseconds. Default: `AbortSignal.timeout`. */
  abortAfter?: (ms: number) => AbortSignal;
}

/** A value that is not a Notion id and therefore must not become part of a request path. The value is not repeated. */
export class InvalidNotionIdError extends Error {
  constructor() {
    // Stryker disable next-line StringLiteral: diagnostic text for logs; callers match on the class
    super('Not a Notion id: refusing to build a request path from it');
    this.name = 'InvalidNotionIdError';
  }
}

/** A UUID: 32 hexadecimal digits, with or without the dashes of the 8-4-4-4-12 form, and nothing else. */
const UUID = /^([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})$/i;

/**
 * The canonical (lower-case, dashed) form of a Notion page/block id, or undefined when `id`
 * is not one. Every id that goes into a request path passes through here first (SEC-5):
 * ids arrive from webhooks, from stored data and from Notion's own answers, and none of
 * them may steer a request to another endpoint.
 */
export function canonicalNotionId(id: unknown): string | undefined {
  const found = typeof id === 'string' ? UUID.exec(id) : null;
  return found ? found.slice(1).join('-').toLowerCase() : undefined;
}

function requireNotionId(id: unknown): string {
  const canonical = canonicalNotionId(id);
  if (canonical === undefined) throw new InvalidNotionIdError();
  return canonical;
}

/** Request path of a block (or of something below it): the only place an id enters a path. */
const blockPath = (id: unknown, suffix = ''): string => `/v1/blocks/${requireNotionId(id)}${suffix}`;

const isId = (id: string | undefined): id is string => id !== undefined;

/** Notion's answers for "no such block" / "this id is not a block". */
function isNoSuchBlock(error: unknown): boolean {
  return error instanceof NotionHttpError && (error.status === 404 || error.status === 400);
}

/** The block is not there (any more): somebody deleted it, or the integration lost access to it. */
function isGone(error: unknown): boolean {
  return error instanceof NotionHttpError && error.status === 404;
}

const isBlock = (block: DetectedMeetingBlock | undefined): block is DetectedMeetingBlock => block !== undefined;

/** What `PATCH /v1/blocks/{id}` takes to rewrite a block: the block as it would be created, minus `object` and `type`. */
function blockUpdate(block: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(block as Record<string, unknown>).filter(([key]) => key !== 'object' && key !== 'type'));
}

export class HttpNotionGateway implements NotionGateway {
  private readonly baseUrl: string;

  constructor(private readonly options: HttpNotionGatewayOptions) {
    this.baseUrl = options.baseUrl ?? 'https://api.notion.com';
  }

  async listRecentMeetingBlocks(limit: number): Promise<DetectedMeetingBlock[]> {
    const out = await this.request('POST', '/v1/blocks/meeting_notes/query', { limit });
    return resultsOf(out)
      .map((block) => parseMeetingBlock(block, ''))
      .filter(isBlock)
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  /**
   * Looks in three places, reporting each block once:
   *  1. the top-level children of the page;
   *  2. the page itself, retrieved as a block: a full-page meeting note IS the page
   *     (`blockId === pageId`). "Not found" / "not a block" answers are ignored;
   *  3. every hinted block not found yet, retrieved directly (it may be nested in
   *     columns, toggles, ...). A hint that is not a Notion id, or cannot be read, is ignored.
   * Rejects (before any request) when `pageId` is not a Notion id.
   */
  async findMeetingBlocks(pageId: string, blockIds?: string[]): Promise<DetectedMeetingBlock[]> {
    const page = requireNotionId(pageId);
    const found = new Map<string, DetectedMeetingBlock>();
    const add = (raw: unknown): void => {
      const block = parseMeetingBlock(raw, page);
      if (block && !found.has(block.blockId)) found.set(block.blockId, block);
    };
    (await this.listChildren(page)).forEach(add);
    const ids = new Set([page]);
    blockIds?.forEach((hint) => {
      const id = canonicalNotionId(hint);
      if (id !== undefined) ids.add(id);
    });
    for (const id of ids) {
      if (found.has(id)) continue;
      const path = blockPath(id);
      try {
        add(await this.request('GET', path));
      } catch (error) {
        if (id === page && !isNoSuchBlock(error)) throw error;
      }
    }
    return [...found.values()];
  }

  /** Rejects (before any request) when `blockId`, or the transcript block Notion names, is not a Notion id. */
  async fetchTranscript(blockId: string): Promise<SourceTranscript> {
    const id = requireNotionId(blockId);
    const raw = await this.request('GET', blockPath(id));
    // Stryker disable next-line StringLiteral: equivalent - the page id argument only fills DetectedMeetingBlock.pageId, which a SourceTranscript does not carry
    const block = parseMeetingBlock(raw, '');
    if (!block) throw new Error(`Notion block ${id} is not a meeting notes block`);
    return {
      state: block.state === 'ended' ? 'ended' : 'in_progress',
      title: block.title,
      segments: block.transcriptBlockId ? parseTranscriptBlocks(await this.listChildren(block.transcriptBlockId)) : [],
    };
  }

  /** Rejects (before any request) when `blockId` or `parentId` is not a Notion id. */
  async postBoardLink(parentId: string, blockId: string, url: string, embed = false, language?: Language): Promise<string[]> {
    const block = requireNotionId(blockId);
    if (parentId === '') throw new Error(`Cannot post the board link: the parent of block ${block} is unknown`);
    const parent = requireNotionId(parentId);
    const children = boardLinkBlocks(url, embed, language);
    // A full-page meeting note is its own parent: there is no sibling to place the link after.
    const position = { type: 'after_block', after_block: { id: block } };
    const out = await this.request('PATCH', blockPath(parent, '/children'), parent === block ? { children } : { children, position });
    return createdIds(out);
  }

  /**
   * Rewrites the posted blocks in place (`PATCH /v1/blocks/{id}`), so their ids stay valid:
   * the n-th stored block becomes the n-th block of the callout for `url`. A stored block
   * the new callout has no counterpart for is deleted. Ids that are not Notion ids are
   * skipped; blocks that are gone are ignored.
   *
   * Fourth audit, S3: each request is made ONCE. A rate limit (429 / 529) is not waited out: this runs in
   * the http function when a key is rotated, which must not be held by whoever provokes the limit. The
   * call rejects instead, and the caller settles the link later.
   */
  async updateBoardLink(calloutBlockIds: string[], url: string, embed = false, language?: Language): Promise<void> {
    const blocks = boardLinkBlocks(url, embed, language);
    for (const [index, raw] of calloutBlockIds.entries()) {
      const id = canonicalNotionId(raw);
      if (id === undefined) continue;
      const block = blocks[index];
      await this.unlessGone(block === undefined ? ['DELETE', blockPath(id), undefined, 1] : ['PATCH', blockPath(id), blockUpdate(block), 1]);
    }
  }

  /** Ids that are not Notion ids are skipped; blocks that are gone are ignored. */
  async removeBoardLink(calloutBlockIds: string[]): Promise<void> {
    for (const id of calloutBlockIds.map(canonicalNotionId).filter(isId)) {
      await this.unlessGone(['DELETE', blockPath(id)]);
    }
  }

  /**
   * One request per block to delete (each waits out a rate limit like every request of the tick), then ONE
   * append to the page: the section exists whole or not at all, and its ids are known together.
   * Ids that are not Notion ids are skipped. A block that Notion says is not there (404) or cannot be
   * deleted as asked (400: the ids are canonical UUIDs, so this is a block in a state that allows no
   * change, e.g. one already in the trash) counts as gone: a section somebody removed by hand must not
   * keep the next one from being written. Any other failure rejects before anything is appended.
   */
  async writeResults(pageId: string, previousBlockIds: string[], blocks: NoteBlock[]): Promise<string[]> {
    const page = requireNotionId(pageId);
    // Stryker disable next-line StringLiteral: diagnostic text for logs
    if (blocks.length > MAX_NOTE_BLOCKS) throw new RangeError(`a results section holds at most ${MAX_NOTE_BLOCKS} blocks`);
    for (const id of previousBlockIds.map(canonicalNotionId).filter(isId)) {
      await this.unlessGone(['DELETE', blockPath(id)], isNoSuchBlock);
    }
    return createdIds(await this.request('PATCH', blockPath(page, '/children'), { children: noteBlocks(blocks) }));
  }

  /** Runs a request, treating "the block is gone" as done. */
  private async unlessGone(request: [method: string, path: string, body?: unknown, attempts?: number], gone = isGone): Promise<void> {
    try {
      await this.request(...request);
    } catch (error) {
      if (!gone(error)) throw error;
    }
  }

  /** Every child block of `blockId`, following pagination from `cursor` on. */
  /**
   * ONE request, made once (it runs in the http function: a rate limit is not waited out): the page,
   * retrieved AS A PAGE, which Notion answers only for a page the connection was given (the id of a block
   * in such a page is no page: only pages are watched). "Not there" (404: no such page for this
   * connection) and "not an id" (400) are a no; anything else rejects.
   */
  async canReadPage(pageId: string): Promise<boolean> {
    return (await this.retrievePage(pageId)) !== undefined;
  }

  /** The page as Notion retrieves it: undefined when it is not there for this connection. */
  private async retrievePage(pageId: string): Promise<unknown> {
    const path = `/v1/pages/${requireNotionId(pageId)}`;
    try {
      return await this.request('GET', path, undefined, 1);
    } catch (error) {
      if (isNoSuchBlock(error)) return undefined;
      throw error;
    }
  }

  /** The title of the page, from the same single request as `canReadPage`; undefined when the page is unreadable or has no title. */
  async pageTitle(pageId: string): Promise<string | undefined> {
    const page = (await this.retrievePage(pageId)) as { properties?: Record<string, { type?: string; title?: unknown }> } | undefined;
    const property = Object.values(page?.properties ?? {}).find((candidate) => candidate.type === 'title');
    // Stryker disable next-line ArrayDeclaration: equivalent - what is no list of pieces has no text, whatever stands in for it
    const pieces = Array.isArray(property?.title) ? (property.title as { plain_text?: unknown }[]) : [];
    const title = pieces.map((piece) => (typeof piece.plain_text === 'string' ? piece.plain_text : '')).join('').trim();
    return title === '' ? undefined : title;
  }

  private async listChildren(blockId: string, cursor?: string): Promise<unknown[]> {
    // Stryker disable next-line ObjectLiteral: equivalent - 100 is also the page size Notion uses when none is asked for
    const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
    if (cursor) query.set('start_cursor', cursor);
    const page = (await this.request('GET', blockPath(blockId, `/children?${query}`))) as {
      has_more?: boolean;
      next_cursor?: string | null;
    };
    const blocks = resultsOf(page);
    const next = page.has_more && page.next_cursor;
    return next ? blocks.concat(await this.listChildren(blockId, next)) : blocks;
  }

  /** `attempts`: how often the request is made at most while Notion answers that it is overloaded. */
  private async request(method: string, path: string, body?: unknown, attempts = MAX_ATTEMPTS): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      const response = await this.options.fetch(this.baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          'Notion-Version': NOTION_VERSION,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body), // undefined (no body) stays undefined
        signal: (this.options.abortAfter ?? AbortSignal.timeout)(REQUEST_TIMEOUT_MS),
      });
      const overloaded = response.status === 429 || response.status === 529;
      if (overloaded && attempt < attempts) {
        const seconds = Number(response.headers.get('retry-after'));
        await this.options.sleep(seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_MS) : DEFAULT_RETRY_MS);
        continue;
      }
      // Stryker disable next-line StringLiteral: diagnostic text for logs (the request line inside the message)
      if (!response.ok) throw new NotionHttpError(response.status, `${method} ${path}`);
      return response.json();
    }
  }
}

function resultsOf(page: unknown): unknown[] {
  // Stryker disable next-line ArrayDeclaration: equivalent - the mutant's placeholder string is not a block, and the block parsers skip every non-block entry
  return (page as { results?: unknown[] }).results ?? [];
}

/** The ids of the blocks an append created, in order (an entry without a Notion id is left out). */
function createdIds(page: unknown): string[] {
  return resultsOf(page)
    .map((created) => canonicalNotionId((created as { id?: unknown } | null)?.id))
    .filter(isId);
}
