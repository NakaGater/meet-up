import { boardLinkBlocks, parseMeetingBlock, parseTranscriptBlocks } from '../core/notion.js';
import type { NotionGateway } from '../core/ports.js';
import type { DetectedMeetingBlock, SourceTranscript } from '../core/types.js';

export const NOTION_VERSION = '2026-12-01';
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 1000;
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

  async findMeetingBlocks(pageId: string): Promise<DetectedMeetingBlock[]> {
    const children = await this.listChildren(pageId);
    return children.map((block) => parseMeetingBlock(block, pageId)).filter(isBlock);
  }

  async fetchTranscript(blockId: string): Promise<SourceTranscript> {
    const block = parseMeetingBlock(await this.request('GET', `/v1/blocks/${blockId}`), '');
    if (!block) throw new Error(`Notion block ${blockId} is not a meeting notes block`);
    const children = block.transcriptBlockId ? await this.listChildren(block.transcriptBlockId) : [];
    return {
      state: block.state === 'ended' ? 'ended' : 'in_progress',
      title: block.title,
      segments: parseTranscriptBlocks(children),
    };
  }

  async postBoardLink(pageId: string, blockId: string, url: string): Promise<void> {
    await this.request('PATCH', `/v1/blocks/${pageId}/children`, {
      children: boardLinkBlocks(url),
      position: { type: 'after_block', after_block: { id: blockId } },
    });
  }

  private async listChildren(blockId: string): Promise<unknown[]> {
    const blocks: unknown[] = [];
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
      if (cursor) query.set('start_cursor', cursor);
      const page = (await this.request('GET', `/v1/blocks/${blockId}/children?${query}`)) as {
        has_more?: boolean;
        next_cursor?: string | null;
      };
      blocks.push(...resultsOf(page));
      cursor = (page.has_more && page.next_cursor) || undefined;
    } while (cursor);
    return blocks;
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
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const overloaded = response.status === 429 || response.status === 529;
      if (overloaded && attempt < MAX_ATTEMPTS) {
        const seconds = Number(response.headers.get('retry-after'));
        await this.options.sleep(seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_MS);
        continue;
      }
      if (!response.ok) throw new NotionHttpError(response.status, `${method} ${path}`);
      return response.json();
    }
  }
}

function resultsOf(page: unknown): unknown[] {
  return (page as { results?: unknown[] } | null)?.results ?? [];
}
