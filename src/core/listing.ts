/**
 * Listing the meetings of an org page by page (`MeetingRepository.listMeetings`): where a meeting stands
 * in its org's list, and what a caller may ask for. Shared by every implementation of the port, so that
 * they order, page and refuse alike.
 */
import type { Meeting } from './types.js';

/** Most meetings in one page. */
export const MAX_MEETING_PAGE = 100;

/** `createdAt` as every clock of the system writes it; fixed width, so it sorts as text the way it sorts as time. */
const ISO_TIME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z`;
const MEETING_ID = '[A-Za-z0-9_-]{1,64}';
const POSITION = new RegExp(`^${ISO_TIME}#${MEETING_ID}$`);

/** A page was asked for with a limit or a cursor that cannot be. The value itself is never put in the message. */
export class InvalidPageError extends Error {
  constructor(readonly kind: 'limit' | 'cursor') {
    super(`Invalid page ${kind}`);
    this.name = 'InvalidPageError';
  }
}

/**
 * Where a meeting stands in its org's list: later text = newer meeting (meetings created in the same
 * millisecond are ordered by id, so the order is total). It is also the cursor of the page that ends
 * with the meeting. `InvalidPageError` for a meeting whose creation time or id has not the stored form.
 */
export function listPosition(meeting: Pick<Meeting, 'id' | 'createdAt'>): string {
  return cursorPosition(`${meeting.createdAt}#${meeting.id}`);
}

/** `cursor` when it is a position; `InvalidPageError` otherwise. */
export function cursorPosition(cursor: unknown): string {
  if (typeof cursor !== 'string' || !POSITION.test(cursor)) throw new InvalidPageError('cursor');
  return cursor;
}

/** `limit` when a page may be that long; `InvalidPageError` otherwise. */
export function pageLimit(limit: unknown): number {
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_MEETING_PAGE) throw new InvalidPageError('limit');
  return limit as number;
}
