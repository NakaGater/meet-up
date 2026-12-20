/**
 * The resources an account watches (today: Notion pages): the claim that makes a resource one account's,
 * its reader, the stale-claim clock, and the meetings a person sees because they read the resource.
 * What a resource is, how it is named and whether a connection can read it is the kind's business.
 */
import { InvalidPageError } from '../../core/listing.js';
import type { WatchedResourceKind } from '../../core/ports.js';
import type { Deps } from '../app.js';
import type { Accounts, MyMeeting, WatchedPage } from '../accounts.js';
import { CLAIM_SETTLE_SECONDS, MAX_WATCHED_PAGES, MY_MEETINGS_PAGE, STALE_CLAIM_SECONDS, TITLE_BUDGET_MS } from '../config.js';
import { AppError } from '../errors.js';
import type { Sessions } from './sessions.js';
import { NOBODY } from './store.js';
import type { AccountStore, WatchEntry } from './store.js';

/** What refusing to register a page says when another account watches it: nothing of who does. */
export const PAGE_TAKEN = 'this page cannot be registered';
/** What refusing a handover says when the member's own connection cannot read the page. */
export const READER_CANNOT_READ = 'this member cannot read the page';

export function createWatching(deps: Pick<Deps, 'orgTokens' | 'meetings' | 'clock' | 'log'>, kind: WatchedResourceKind, store: AccountStore, sessions: Sessions) {
  const { orgTokens, meetings, clock, log } = deps;
  const { keys } = kind;
  const { system, spaceOf, deletionOf, storedClaim, membersOf, memberIds, memberOf, entriesOf, putEntry, setReader, holds, claimedBy, unwatch } = store;
  const { activeSession, permit } = sessions;

  /**
   * The titles `userId`'s OWN connection reads, by page id, all asked at once and waited for at most
   * TITLE_BUDGET_MS. A page that fails, or is not answered in time, has none; nobody else's connection is used.
   */
  async function titlesOf(orgId: string, userId: string, pageIds: string[]): Promise<Map<string, string | undefined>> {
    const found = new Map<string, string | undefined>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TITLE_BUDGET_MS);
    });
    const asked = pageIds.map(async (pageId) => {
      try {
        found.set(pageId, await kind.titleOf(orgId, userId, pageId));
      } catch {
        // (No title: the page is listed as before.)
      }
    });
    await Promise.race([Promise.all(asked), budget]);
    clearTimeout(timer);
    return new Map(found);
  }

  /** The pages as `userId` sees them: where, who reads, whether somebody does, and the title their own connection reads. Nothing else of what is in them. */
  async function viewOf(orgId: string, userId: string): Promise<{ pages: WatchedPage[] }> {
    const members = new Map((await membersOf(orgId)).map((member) => [member.id, member.name]));
    /** Whether a reader can read: a member with a connection (asked once per reader). */
    const reads = new Map<string, boolean>();
    const pages: WatchedPage[] = [];
    const entries = await entriesOf(orgId);
    const titles = await titlesOf(orgId, userId, entries.map((entry) => entry.pageId));
    for (const { pageId, userId: readerId, createdAt } of entries) {
      if (!reads.has(readerId)) reads.set(readerId, members.has(readerId) && (await orgTokens.get(orgId, readerId, 'notion')) !== undefined);
      const title = titles.get(pageId);
      pages.push({ pageId, notionUrl: kind.url(pageId), readerId, readerName: members.get(readerId) ?? '', needsReader: reads.get(readerId) !== true, createdAt, ...(title === undefined ? {} : { title }) });
    }
    return { pages };
  }

  /** Whether `userId`'s own connection can read the resource, asked now. `busy` when the source could not be asked. */
  async function canRead(orgId: string, userId: string, pageId: string): Promise<boolean> {
    try {
      return await kind.canRead(orgId, userId, pageId);
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('asking notion for a page failed', { orgId, error: error instanceof Error ? error.name : 'unknown' });
      throw new AppError('busy');
    }
  }

  return {
    async claimOf(pageId) {
      const claim = await storedClaim(pageId);
      if (claim === undefined || (await deletionOf(claim.orgId)) !== undefined) return undefined;
      const entry = await spaceOf(claim.orgId).get(keys.watch + pageId);
      // (A page is never held by an account that does not list it: a claim without its entry is being made or removed.)
      if (entry === undefined) return undefined;
      // Fourth review, N2: a reader who is no member (a removal that did not finish) reads nothing.
      const { userId } = JSON.parse(entry) as WatchEntry;
      return { orgId: claim.orgId, userId: (await memberIds(claim.orgId)).includes(userId) ? userId : NOBODY };
    },

    async readerOf({ orgId, connectionUserId }, resourceId) {
      if ((await deletionOf(orgId)) !== undefined) return NOBODY;
      const entry = await spaceOf(orgId).get(keys.watch + resourceId);
      // The page's reader; of a page the account does not watch (any more), the person the meeting was
      // created for. In an account (an org that has members) only while they are one of them: nothing
      // is read in the name of somebody who was taken out of it, whatever is still stored of them
      // (third review, M1; fourth review, N2: the same for the reader of a page).
      const reader = entry === undefined ? connectionUserId : (JSON.parse(entry) as WatchEntry).userId;
      const members = await memberIds(orgId);
      return members.length === 0 || members.includes(reader) ? reader : NOBODY;
    },

    async unreadablePages(orgId) {
      const marks = await spaceOf(orgId).list(keys.unreadable);
      return new Map(marks.map(({ key, value }) => [key.slice(keys.unreadable.length), value]));
    },

    async pageRead(orgId, pageId) {
      await spaceOf(orgId).delete(keys.unreadable + pageId);
    },

    async pageUnreadable(orgId, pageId, since) {
      const now = clock.now();
      if (since === undefined) {
        await spaceOf(orgId).set(keys.unreadable + pageId, now);
        return;
      }
      // (A time that cannot be read is never long ago: nothing is released on its account.)
      if (!(Date.parse(now) - Date.parse(since) >= STALE_CLAIM_SECONDS * 1000)) return;
      await unwatch(orgId, pageId);
      // Stryker disable next-line StringLiteral: log text
      log.info('stale claim released: the page was unreadable for its account for too long', { orgId });
    },

    async releaseUnlistedClaims(orgId) {
      const space = spaceOf(orgId);
      const now = Date.parse(clock.now());
      for (const { pageId, since } of await claimedBy(orgId)) {
        if (now - Date.parse(since) < CLAIM_SETTLE_SECONDS * 1000) continue;
        // Asked right before the release, not taken from what was listed a while ago: a page that is on
        // the list, and a registration that set out meanwhile (it noted so afresh), are left alone.
        if ((await space.get(keys.watch + pageId)) !== undefined || (await space.get(keys.claimed + pageId)) !== since) continue;
        await unwatch(orgId, pageId);
        // Stryker disable next-line StringLiteral: log text
        log.info('claim without a place on the list released', { orgId });
      }
    },

    async releaseClaim(page) {
      const pageId = typeof page === 'string' ? kind.parse(page) : undefined;
      if (pageId === undefined) throw new AppError('invalid');
      const claim = await storedClaim(pageId);
      if (claim === undefined) throw new AppError('not_found');
      await unwatch(claim.orgId, pageId);
      // (The account and nothing else: not the page, not the person.)
      // Stryker disable next-line StringLiteral: log text
      log.info('page claim released by the operator', { orgId: claim.orgId });
    },

    async watchedPageIds(orgId) {
      return (await entriesOf(orgId)).map((entry) => entry.pageId);
    },

    async listWatchedPages(caller) {
      const { orgId, userId } = permit(await activeSession(caller, false), 'resources.list');
      return viewOf(orgId, userId);
    },

    async addWatchedPage(caller, page) {
      const { orgId, userId } = permit(await activeSession(caller, true), 'resources.add');
      const pageId = typeof page === 'string' ? kind.parse(page) : undefined;
      if (pageId === undefined) throw new AppError('invalid');
      const before = await entriesOf(orgId);
      const listed = before.some((entry) => entry.pageId === pageId);
      const mine = (): Promise<boolean> => holds(orgId, pageId);
      if (listed) {
        if (await mine()) return viewOf(orgId, userId);
      } else if (before.length >= MAX_WATCHED_PAGES) throw new AppError('full');
      // With the caller's OWN connection, and before anything is stored: a page the caller cannot see is
      // not there, whoever watches it.
      if (!(await canRead(orgId, userId, pageId))) throw new AppError('not_found');
      const space = spaceOf(orgId);
      // The page was just read: whatever was noted of it before (it may have been registered before) is over.
      await space.delete(keys.unreadable + pageId);
      // The account says that it holds the page before it does: a claim is found from its account
      // whatever becomes of this request.
      await space.set(keys.claimed + pageId, clock.now());
      // The claim: the first account takes it, atomically; everybody else is refused, and told nothing more.
      if (!(await system.setIfAbsent(keys.claim + pageId, JSON.stringify({ orgId, userId }))) && !(await mine())) {
        await unwatch(orgId, pageId);
        throw new AppError('conflict', PAGE_TAKEN);
      }
      // (Noted again: a release of the page that ran into this registration may have removed the note.)
      await space.setIfAbsent(keys.claimed + pageId, clock.now());
      // From now on the sweep gives the account its turns. The page's place on the list last: a page is
      // listed only while the account holds it.
      await system.set(keys.watchers + orgId, clock.now());
      await putEntry(orgId, { pageId, userId, createdAt: clock.now() });
      // Two pages registered at the same moment may both have passed the check above: the cap holds all the same.
      if ((await entriesOf(orgId)).length > MAX_WATCHED_PAGES) {
        await unwatch(orgId, pageId);
        throw new AppError('full');
      }
      return viewOf(orgId, userId);
    },

    async removeWatchedPage(caller, page) {
      const session = await activeSession(caller, true);
      const { orgId, userId } = session;
      const pageId = kind.parse(page);
      const entry = (await entriesOf(orgId)).find((candidate) => candidate.pageId === pageId);
      if (entry === undefined) throw new AppError('not_found');
      permit(session, 'resources.remove', { own: entry.userId === session.userId });
      await unwatch(orgId, entry.pageId);
      return viewOf(orgId, userId);
    },

    async setPageReader(caller, page, target) {
      const session = await activeSession(caller, true);
      const { orgId, userId } = permit(session, 'resources.setReader', { own: target === session.userId });
      const pageId = kind.parse(page);
      const entry = (await entriesOf(orgId)).find((candidate) => candidate.pageId === pageId);
      if (entry === undefined) throw new AppError('not_found');
      const reader = await memberOf(orgId, target);
      // With the TARGET's own connection: nobody is given a page to read that Notion does not show them.
      if (!(await canRead(orgId, reader.id, entry.pageId))) throw new AppError('conflict', READER_CANNOT_READ);
      // (A page that was removed while Notion was asked is not put back.)
      if (!(await setReader(orgId, entry.pageId, reader.id))) throw new AppError('not_found');
      // The page was just read by its reader: whatever was noted against it is over.
      await spaceOf(orgId).delete(keys.unreadable + entry.pageId);
      // Stryker disable next-line StringLiteral: log text
      log.info('reader of a watched page changed', { orgId });
      return viewOf(orgId, userId);
    },

    async listMyMeetings(caller, cursor) {
      const { orgId, userId } = permit(await activeSession(caller, false), 'meetings.listOwn');
      let page;
      try {
        page = await meetings.listMeetings(orgId, MY_MEETINGS_PAGE, cursor);
      } catch (error) {
        if (error instanceof InvalidPageError) throw new AppError('invalid');
        throw error;
      }
      // Whose a meeting is: the reader's of the page it is from, while the account watches that page;
      // of a page it no longer watches, the user's it was created for.
      const readers = new Map((await entriesOf(orgId)).map((entry) => [entry.pageId, entry.userId]));
      const mine: MyMeeting[] = [];
      for (const { id, title, status, createdAt, source, connectionUserId } of page.meetings) {
        if (!kind.covers(source) || (readers.get(kind.idOf(source)) ?? connectionUserId) !== userId) continue;
        const pageId = kind.idOf(source);
        mine.push({ id, title, state: status, createdAt, pageId, notionUrl: kind.url(pageId) });
      }
      return page.next === undefined ? { meetings: mine } : { meetings: mine, next: page.next };
    },
  } satisfies Partial<Accounts>;
}
