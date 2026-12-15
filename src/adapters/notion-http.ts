import { boardLinkBlocks, parseMeetingBlock, parseTranscriptBlocks } from '../core/notion.js';
import type { BoardLinks, NotionGateway } from '../core/ports.js';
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

/** Notion's answers for "no such block" / "this id is not a block". */
function isNoSuchBlock(error: unknown): boolean {
  return error instanceof NotionHttpError && (error.status === 404 || error.status === 400);
}

const isBlock = (block: DetectedMeetingBlock | undefined): block is DetectedMeetingBlock => block !== undefined;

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
   *     columns, toggles, ...). A hint that cannot be read is ignored.
   */
  async findMeetingBlocks(pageId: string, blockIds: string[] = []): Promise<DetectedMeetingBlock[]> {
    const found = new Map<string, DetectedMeetingBlock>();
    const add = (raw: unknown): void => {
      const block = parseMeetingBlock(raw, pageId);
      if (block && !found.has(block.blockId)) found.set(block.blockId, block);
    };
    (await this.listChildren(pageId)).forEach(add);
    for (const id of new Set([pageId, ...blockIds])) {
      if (found.has(id)) continue;
      try {
        add(await this.request('GET', `/v1/blocks/${id}`));
      } catch (error) {
        if (id === pageId && !isNoSuchBlock(error)) throw error;
      }
    }
    return [...found.values()];
  }

  async fetchTranscript(blockId: string): Promise<SourceTranscript> {
    const raw = await this.request('GET', `/v1/blocks/${blockId}`);
    // Stryker disable next-line StringLiteral: equivalent - the page id argument only fills DetectedMeetingBlock.pageId, which a SourceTranscript does not carry
    const block = parseMeetingBlock(raw, '');
    if (!block) throw new Error(`Notion block ${blockId} is not a meeting notes block`);
    return {
      state: block.state === 'ended' ? 'ended' : 'in_progress',
      title: block.title,
      segments: block.transcriptBlockId ? parseTranscriptBlocks(await this.listChildren(block.transcriptBlockId)) : [],
    };
  }

  async postBoardLink(parentId: string, blockId: string, links: BoardLinks): Promise<void> {
    if (parentId === '') throw new Error(`Cannot post the board link: the parent of block ${blockId} is unknown`);
    const children = boardLinkBlocks(links);
    // A full-page meeting note is its own parent: there is no sibling to place the link after.
    const position = { type: 'after_block', after_block: { id: blockId } };
    await this.request('PATCH', `/v1/blocks/${parentId}/children`, parentId === blockId ? { children } : { children, position });
  }

  /** Every child block of `blockId`, following pagination from `cursor` on. */
  private async listChildren(blockId: string, cursor?: string): Promise<unknown[]> {
    const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
    if (cursor) query.set('start_cursor', cursor);
    const page = (await this.request('GET', `/v1/blocks/${blockId}/children?${query}`)) as {
      has_more?: boolean;
      next_cursor?: string | null;
    };
    const blocks = resultsOf(page);
    const next = page.has_more && page.next_cursor;
    return next ? blocks.concat(await this.listChildren(blockId, next)) : blocks;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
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
      if (overloaded && attempt < MAX_ATTEMPTS) {
        const seconds = Number(response.headers.get('retry-after'));
        await this.options.sleep(seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_MS) : DEFAULT_RETRY_MS);
        continue;
      }
      if (!response.ok) throw new NotionHttpError(response.status, `${method} ${path}`);
      return response.json();
    }
  }
}

function resultsOf(page: unknown): unknown[] {
  // Stryker disable next-line ArrayDeclaration: equivalent - the mutant's placeholder string is not a block, and the block parsers skip every non-block entry
  return (page as { results?: unknown[] }).results ?? [];
}
