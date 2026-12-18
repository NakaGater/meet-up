/**
 * A Notion gateway that sees only the pages on a list (local runs against a real workspace, `NOTION_ONLY_PAGE`).
 * Meeting notes in any other page are not detected, so no board is made for them and nothing is written to
 * them; a results section for another page is refused outright. Reading a transcript and rewriting or removing
 * a link the app itself posted are passed on: they only ever concern a meeting that was detected through here.
 */
import type { NotionGateway } from '../core/ports.js';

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
    // The query names a block's parent page, which for a full-page meeting note is not the note itself: a listed id that is the
    // block's own id is that note's page (the app then puts the link into the note itself, not into its parent).
    listRecentMeetingBlocks: async (limit) =>
      (await gateway.listRecentMeetingBlocks(limit)).flatMap((block) => (isAllowed(block.blockId) ? [{ ...block, pageId: block.blockId }] : isAllowed(block.pageId) ? [block] : [])),
    findMeetingBlocks: async (pageId, blockIds) => (isAllowed(pageId) ? (await gateway.findMeetingBlocks(pageId, blockIds)).filter((block) => isAllowed(block.pageId)) : []),
    fetchTranscript: (blockId) => gateway.fetchTranscript(blockId),
    postBoardLink: (parentId, blockId, url, embed) => gateway.postBoardLink(parentId, blockId, url, embed),
    updateBoardLink: (ids, url, embed) => gateway.updateBoardLink(ids, url, embed),
    removeBoardLink: (ids) => gateway.removeBoardLink(ids),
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
