/** Notion pages as the resource accounts watch, and the Notion workspace as one user of one org is connected to it. */
import { isDefinitelyUnreadable, parseNotionPageId } from '../../core/notion.js';
import { DEFAULT_ORG_ID, OrgNotConnectedError } from '../../core/org.js';
import type { NotionGateway, OrgConnections, WatchedResourceKind } from '../../core/ports.js';
import type { DetectedMeetingBlock, MeetingSource } from '../../core/types.js';
import { CLAIMED_PREFIX, CLAIM_PREFIX, SWEEP_ORG_CURSOR_KEY, WATCHERS_PREFIX, WATCH_CURSOR_KEY, WATCH_PREFIX, WATCH_UNREADABLE_PREFIX } from '../config.js';
import { NO_USER } from '../meetings/kernel.js';

export type NotionSource = Extract<MeetingSource, { type: 'notion' }>;

/** A Notion page id (dashed) as the address of the page at Notion. */
export const notionPageUrl = (pageId: string): string => `https://www.notion.so/${pageId.replaceAll('-', '')}`;

/**
 * The workspace as ONE user of ONE org is connected to it: whatever is read from or written to Notion
 * goes through the connection of that user, and through no other. A user without one fails the call
 * (`OrgNotConnectedError`), exactly as a call without a token fails; every caller already copes with a
 * source that cannot be reached.
 */
export const notionOf = (orgConnections: OrgConnections) => async (orgId: string, userId: string): Promise<NotionGateway> => {
  // (A page of an account that needs a reader is read with nobody's connection.)
  const gateway = orgId !== DEFAULT_ORG_ID && userId === NO_USER ? undefined : await orgConnections.notionFor(orgId, userId);
  if (gateway === undefined) throw new OrgNotConnectedError();
  return gateway;
};

export function notionPages(orgConnections: OrgConnections): WatchedResourceKind<NotionSource, DetectedMeetingBlock> {
  const gatewayOf = notionOf(orgConnections);
  return {
    keys: {
      watch: WATCH_PREFIX,
      claim: CLAIM_PREFIX,
      claimed: CLAIMED_PREFIX,
      watchers: WATCHERS_PREFIX,
      cursor: WATCH_CURSOR_KEY,
      sweepCursor: SWEEP_ORG_CURSOR_KEY,
      unreadable: WATCH_UNREADABLE_PREFIX,
    },
    parse: parseNotionPageId,
    url: notionPageUrl,
    canRead: async (orgId, userId, pageId) => (await (await orgConnections.notionFor(orgId, userId))?.canReadPage(pageId)) === true,
    titleOf: async (orgId, userId, pageId) => (await gatewayOf(orgId, userId)).pageTitle(pageId),
    isGone: isDefinitelyUnreadable,
    covers: (source): source is NotionSource => source.type === 'notion',
    idOf: (source) => source.pageId,
    // (The hints are handed on only when there are some: the gateway is asked exactly as the caller asked.)
    find: async (orgId, userId, pageId, ...hints) => (await gatewayOf(orgId, userId)).findMeetingBlocks(pageId, ...hints),
  };
}
