/**
 * A Notion gateway that sees only the pages on a list (local runs against a real workspace, `NOTION_ONLY_PAGE`).
 * Only those pages are ever read for meeting notes (the workspace-wide query is not used). Meeting notes in any other page are not detected, so no board is made for them and nothing is written to
 * them; a results section for another page is refused outright. Reading a transcript and rewriting or removing
 * a link the app itself posted are passed on: they only ever concern a meeting that was detected through here.
 */
import type { NotionGateway } from '../core/ports.js';
import type { DetectedMeetingBlock } from '../core/types.js';

/** A page id as Notion compares it: the 32 hex digits, whatever the hyphens and the case. */
export const pageKey = (id: string): string => id.replace(/-/g, '').toLowerCase();

/** The page ids of a `NOTION_ONLY_PAGE` value: separated by commas or spaces. Undefined: no list was given. */
export function parseOnlyPages(value: string | undefined): string[] | undefined {
  const ids = (value ?? '').split(/[\s,]/).filter((id) => id !== '');
  return ids.length > 0 ? ids : undefined;
}

/** A page outside the list was about to be written to. The id is not put in the message. */
export class PageNotAllowedError extends Error {
  constructor() {
    super('Page is not on the NOTION_ONLY_PAGE list');
    this.name = 'PageNotAllowedError';
  }
}

export function onlyPages(gateway: NotionGateway, pageIds: string[]): NotionGateway {
  const allowed = new Set(pageIds.map(pageKey));
  const isAllowed = (pageId: string): boolean => allowed.has(pageKey(pageId));
  return {
    // The listed pages are read one by one, never the workspace-wide query: that query may be refused to a connection
    // (a real OAuth connection got `permission_denied` for it) and would look at pages that are none of this run's business.
    // A listed id that is itself a full-page meeting note is found as its own page.
    listRecentMeetingBlocks: async (limit) => {
      const found = new Map<string, DetectedMeetingBlock>();
      for (const pageId of pageIds) {
        for (const block of await gateway.findMeetingBlocks(pageId)) {
          if (isAllowed(block.pageId) && !found.has(block.blockId)) found.set(block.blockId, block);
        }
      }
      return [...found.values()].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)).slice(0, limit);
    },
    findMeetingBlocks: async (pageId, blockIds) => (isAllowed(pageId) ? (await gateway.findMeetingBlocks(pageId, blockIds)).filter((block) => isAllowed(block.pageId)) : []),
    fetchTranscript: (blockId) => gateway.fetchTranscript(blockId),
    postBoardLink: (parentId, blockId, url, embed) => gateway.postBoardLink(parentId, blockId, url, embed),
    updateBoardLink: (ids, url, embed) => gateway.updateBoardLink(ids, url, embed),
    removeBoardLink: (ids) => gateway.removeBoardLink(ids),
    // A page outside the list is not there for this run, whatever the connection could read.
    canReadPage: async (pageId) => isAllowed(pageId) && gateway.canReadPage(pageId),
    pageTitle: async (pageId) => (isAllowed(pageId) ? gateway.pageTitle(pageId) : undefined),
    writeResults: async (pageId, previous, blocks) => {
      if (!isAllowed(pageId)) throw new PageNotAllowedError();
      return gateway.writeResults(pageId, previous, blocks);
    },
  };
}

/** What the environment says about which pages may be looked at: a list, every page (deliberately), or nothing (refuse). */
export type PagePolicy = { kind: 'list'; pageIds: string[] } | { kind: 'all' } | { kind: 'unset' };

/** `NOTION_ONLY_PAGE` (a list) wins over `NOTION_ALL_PAGES=true`; with neither, there is no policy and a real run must not start. */
export function pagePolicyFromEnv(env: Record<string, string | undefined>): PagePolicy {
  const pageIds = parseOnlyPages(env.NOTION_ONLY_PAGE);
  if (pageIds) return { kind: 'list', pageIds };
  return env.NOTION_ALL_PAGES === 'true' ? { kind: 'all' } : { kind: 'unset' };
}
