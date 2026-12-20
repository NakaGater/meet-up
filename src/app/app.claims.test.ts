/**
 * Two hardenings of the claim on a watched page (stage 4a review), through the app's public surface:
 *  - releasing a claim is conditional on the claim that was read, so one account never deletes another's;
 *  - a claim nobody can use any more is released: a page the sweep finds unreadable for the holder of its
 *    claim for 14 days in a row is taken off that account, so that an account that CAN read it may take it.
 */
import { describe, expect, it } from 'vitest';
import { OrgNotConnectedError } from '../core/org.js';
import { CLAIM_SETTLE_SECONDS } from './config.js';
import { ADMIN, PAGE, TOKEN_A, TOKEN_B, USER_A, USER_B, deleteForGood, expectAppError, joinAs, justAfterListing, justBefore, keys, pageId, record, register, setup, signIn, twoPeople, userIdOf } from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';

const DAY = 24 * 3600;
const CLAIM = `claim:notion:${PAGE}`;
const MARK = `watch-unreadable:notion:${PAGE}`;
const PAGE_2 = pageId(2);

const claimOf = (person: Person): string => JSON.stringify({ orgId: person.orgId, userId: person.userId });
/** What Notion answers a connection that the page is not there for. */
const refusal = (status: unknown): Error => Object.assign(new Error('notion says no'), { status });
const watched = async (w: World, person: Person): Promise<string[]> => (await w.config.forOrg(person.orgId).list('watch:notion:')).map((entry) => entry.key.slice('watch:notion:'.length));
const markOf = (w: World, person: Person, page = PAGE): Promise<string | undefined> => w.config.forOrg(person.orgId).get(`watch-unreadable:notion:${page}`);

async function both() {
  const w = setup();
  const { a, b } = await twoPeople(w);
  await register(w, a);
  b.notion.sharePage(PAGE);
  return { ...w, a, b };
}

describe('releasing a claim never deletes the claim of another account', () => {
  it('leaves the claim alone when another account took the page between reading the claim and deleting it', async () => {
    const w = await both();
    // Right after A's removal read the claim (A's), the page is released elsewhere and B takes it.
    const get = w.config.get.bind(w.config);
    let reads = 0;
    w.config.get = async (key: string) => {
      const value = await get(key);
      if (key === CLAIM && value === claimOf(w.a)) {
        reads += 1;
        await w.config.set(CLAIM, claimOf(w.b));
      }
      return value;
    };
    expect((await w.app.removeWatchedPage(w.a.write, PAGE)).pages).toEqual([]);
    expect(reads).toBe(1);
    expect(await get(CLAIM)).toBe(claimOf(w.b));
  });

  it('removes exactly the claim it read: the same account with another user registered is another claim', async () => {
    const w = await both();
    const get = w.config.get.bind(w.config);
    const colleague = JSON.stringify({ orgId: w.a.orgId, userId: 'colleague' });
    w.config.get = async (key: string) => {
      const value = await get(key);
      if (key === CLAIM && value === claimOf(w.a)) await w.config.set(CLAIM, colleague);
      return value;
    };
    await w.app.removeWatchedPage(w.a.write, PAGE);
    expect(await get(CLAIM)).toBe(colleague);
  });

  it('still frees the page of the account that removes it, for anybody', async () => {
    const w = await both();
    await w.app.removeWatchedPage(w.a.write, PAGE);
    expect(await w.config.get(CLAIM)).toBeUndefined();
    await w.app.addWatchedPage(w.b.write, PAGE);
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.b));
    // Deleting the account goes the same way.
    await deleteForGood(w, w.b);
    expect(await w.config.get(CLAIM)).toBeUndefined();
  });

  it('does not delete a claim when deleting the account either, if the page went to another account meanwhile', async () => {
    const w = await both();
    const get = w.config.get.bind(w.config);
    w.config.get = async (key: string) => {
      const value = await get(key);
      if (key === CLAIM && value === claimOf(w.a)) await w.config.set(CLAIM, claimOf(w.b));
      return value;
    };
    await deleteForGood(w, w.a);
    expect(await get(CLAIM)).toBe(claimOf(w.b));
  });
});

describe('a claim nobody can use is released after 14 days', () => {
  it.each([
    ['Notion says the page is not there for the connection (404)', (w: World, a: Person) => void (a.notion.failures.findMeetingBlocks = refusal(404))],
    ['Notion says the connection may not read it (403)', (w: World, a: Person) => void (a.notion.failures.findMeetingBlocks = refusal(403))],
    ['Notion says the token is not valid any more (401)', (w: World, a: Person) => void (a.notion.failures.findMeetingBlocks = refusal(401))],
    ['the user who registered it has no connection any more', (w: World, a: Person) => w.app.disconnectNotion(a.write)],
  ])('when %s: noted at the first sweep that finds it, kept for 14 days less a second, released at 14 days', async (_, breakIt) => {
    const w = await both();
    await w.app.sweep();
    expect(await markOf(w, w.a)).toBeUndefined();
    await breakIt(w, w.a);
    w.clock.advance(3600);
    const since = w.clock.now();
    await w.app.sweep();
    expect(await markOf(w, w.a)).toBe(since);
    // Every later sweep finds the same: the time of the FIRST one stays.
    for (let day = 1; day < 14; day += 1) {
      w.clock.advance(DAY);
      if (day === 13) w.clock.advance(-1);
      await w.app.sweep();
    }
    expect(await markOf(w, w.a)).toBe(since);
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
    expect(await watched(w, w.a)).toEqual([PAGE]);
    // B, who can read the page, cannot have it yet. (B's session of two weeks ago is over: B signs in again.)
    const b = await signIn(w, USER_B, TOKEN_B);
    await expectAppError(w.app.addWatchedPage(b.write, PAGE), 'conflict');
    w.clock.advance(DAY + 1);
    w.fromNowOn();
    await w.app.sweep();
    expect(await w.config.get(CLAIM)).toBeUndefined();
    expect(await watched(w, w.a)).toEqual([]);
    expect(await markOf(w, w.a)).toBeUndefined();
    // The log names the account, not the page.
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([{ level: 'info', message: expect.any(String), data: { orgId: w.a.orgId } }]);
    // Now the account that can read it takes it.
    expect((await w.app.addWatchedPage(b.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    expect(await w.config.get(CLAIM)).toBe(claimOf(b));
  });

  it.each([
    ['a server error', refusal(500)],
    ['a gateway error', refusal(502)],
    ['a rate limit', refusal(429)],
    ['an overloaded Notion', refusal(529)],
    ['a bad request', refusal(400)],
    ['no answer in time', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })],
    ['a status that is not a number', refusal('404')],
    ['something thrown that is no error', null as unknown as Error],
  ])('is never released, nor even noted, for %s, however long it lasts', async (_, failure) => {
    const w = await both();
    w.a.notion.failures.findMeetingBlocks = failure;
    // (`null` cannot be scripted as a failure of the fake: it is thrown by hand.)
    if (failure === null) w.a.notion.findMeetingBlocks = () => Promise.reject(null);
    for (let day = 0; day < 30; day += 1) {
      await w.app.sweep();
      w.clock.advance(DAY);
    }
    expect(await markOf(w, w.a)).toBeUndefined();
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
    expect(await watched(w, w.a)).toEqual([PAGE]);
  });

  it('errors that may pass neither count against the claim nor clear what was noted: 14 days without ONE successful read release it', async () => {
    const w = await both();
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    await w.app.sweep();
    const since = w.clock.now();
    w.a.notion.failures.findMeetingBlocks = refusal(503);
    for (let day = 1; day <= 20; day += 1) {
      w.clock.advance(DAY);
      await w.app.sweep();
    }
    // Twenty days of server errors: still noted, still claimed (nothing definite was heard since).
    expect(await markOf(w, w.a)).toBe(since);
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    await w.app.sweep();
    expect(await w.config.get(CLAIM)).toBeUndefined();
  });

  it('one successful read clears what was noted: the 14 days start again with the next failure', async () => {
    const w = await both();
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    await w.app.sweep();
    w.clock.advance(13 * DAY);
    delete w.a.notion.failures.findMeetingBlocks;
    await w.app.sweep();
    expect(await markOf(w, w.a)).toBeUndefined();
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    w.clock.advance(DAY);
    const again = w.clock.now();
    await w.app.sweep();
    expect(await markOf(w, w.a)).toBe(again);
    w.clock.advance(14 * DAY - 1);
    await w.app.sweep();
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
    w.clock.advance(1);
    await w.app.sweep();
    expect(await w.config.get(CLAIM)).toBeUndefined();
  });

  it('costs Notion nothing: the one read the sweep makes anyway is all, and a page that is read without a note writes nothing', async () => {
    const w = await both();
    w.fromNowOn();
    const writes: string[] = [];
    const forOrg = w.config.forOrg.bind(w.config);
    w.config.forOrg = (orgId: string) => {
      const space = forOrg(orgId);
      const remove = space.delete.bind(space);
      space.delete = async (key: string) => {
        writes.push(key);
        return remove(key);
      };
      return space;
    };
    await w.app.sweep();
    expect(w.calls(w.a.notion)).toEqual({ findMeetingBlocks: 1 });
    expect(writes).toEqual([]);
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    await w.app.sweep();
    await w.app.sweep();
    expect(w.calls(w.a.notion)).toEqual({ findMeetingBlocks: 3 });
    expect(w.calls(w.b.notion)).toEqual({});
    w.clock.advance(14 * DAY);
    await w.app.sweep();
    expect(w.calls(w.a.notion)).toEqual({ findMeetingBlocks: 4 });
    // The release removed the entry, the note and what said that the account holds the page; a successful read removes a note only when there is one.
    expect(writes).toEqual([`watch:notion:${PAGE}`, MARK, `claimed:notion:${PAGE}`]);
  });

  it('is about that page of that account alone: its other pages, and the pages of others, stay as they are and go on being read', async () => {
    const w = await both();
    await register(w, w.a, PAGE_2);
    await register(w, w.b, pageId(3));
    // Only PAGE is gone for A (the fake fails page by page here).
    const find = w.a.notion.findMeetingBlocks.bind(w.a.notion);
    w.a.notion.findMeetingBlocks = async (page: string, hints?: string[]) => {
      if (page === PAGE) throw refusal(404);
      return find(page, hints);
    };
    for (let sweep = 0; sweep < 4; sweep += 1) await w.app.sweep();
    expect([await markOf(w, w.a), await markOf(w, w.a, PAGE_2), await markOf(w, w.b, pageId(3))]).toEqual([expect.any(String), undefined, undefined]);
    w.clock.advance(14 * DAY);
    for (let sweep = 0; sweep < 2; sweep += 1) await w.app.sweep();
    expect(await watched(w, w.a)).toEqual([PAGE_2]);
    expect(await watched(w, w.b)).toEqual([pageId(3)]);
    expect(await w.config.get(`claim:notion:${PAGE_2}`)).toBe(claimOf(w.a));
    expect(await w.config.get(`claim:notion:${pageId(3)}`)).toBe(claimOf(w.b));
    // A's other page is still read: a meeting note that starts in it gets its board.
    record(w.a.notion, PAGE_2, pageId(50));
    w.clock.advance(60);
    const created = [...(await w.app.sweep()), ...(await w.app.sweep())];
    expect(created).toHaveLength(1);
  });

  it('never releases the claim another account holds on a page this account merely lists, and notes nothing of it', async () => {
    const w = await both();
    // (Left behind by a crash between two writes: A lists the page, B holds its claim.)
    await w.config.set(CLAIM, claimOf(w.b));
    await w.config.forOrg(w.a.orgId).set(MARK, '2025-01-01T00:00:00.000Z');
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    w.fromNowOn();
    await w.app.sweep();
    expect(w.calls(w.a.notion)).toEqual({});
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.b));
    expect(await watched(w, w.a)).toEqual([PAGE]);
  });

  it('releases only the claim it found: one that went to another account during the release stays', async () => {
    const w = await both();
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    await w.app.sweep();
    w.clock.advance(14 * DAY);
    const get = w.config.get.bind(w.config);
    let reads = 0;
    w.config.get = async (key: string) => {
      const value = await get(key);
      // The sweep reads the claim once to see whose page it is; the release reads it again.
      if (key === CLAIM && value === claimOf(w.a) && (reads += 1) === 2) await w.config.set(CLAIM, claimOf(w.b));
      return value;
    };
    await w.app.sweep();
    expect(reads).toBe(2);
    expect(await get(CLAIM)).toBe(claimOf(w.b));
    expect(await watched(w, w.a)).toEqual([]);
  });

  it('starts afresh when a page is registered: a note left from an earlier registration does not count against the new one', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.config.forOrg(a.orgId).set(MARK, '2025-01-01T00:00:00.000Z');
    await register(w, a);
    expect(await markOf(w, a)).toBeUndefined();
    a.notion.failures.findMeetingBlocks = refusal(404);
    await w.app.sweep();
    expect(await markOf(w, a)).toBe(w.clock.now());
    expect(await w.config.get(CLAIM)).toBe(claimOf(a));
    // Taking the page off the account takes the note with it.
    await w.app.removeWatchedPage(a.write, PAGE);
    expect(await markOf(w, a)).toBeUndefined();
  });

  it('releases nothing on a note it cannot read as a time', async () => {
    const w = await both();
    await w.config.forOrg(w.a.orgId).set(MARK, 'not a time');
    w.a.notion.failures.findMeetingBlocks = refusal(404);
    w.clock.advance(30 * DAY);
    await w.app.sweep();
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
  });

  it('a user whose connection comes back within the 14 days keeps the page', async () => {
    const w = await both();
    await w.app.disconnectNotion(w.a.write);
    await w.app.sweep();
    expect(await markOf(w, w.a)).toBeDefined();
    expect(OrgNotConnectedError.name).toBe('OrgNotConnectedError');
    w.clock.advance(5 * DAY);
    const back = await signIn(w, USER_A, TOKEN_A);
    await w.app.sweep();
    expect(await markOf(w, back)).toBeUndefined();
    w.clock.advance(20 * DAY);
    await w.app.sweep();
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
  });
});

describe('a claim without its place on the account\'s list does not stay (security review, M1)', () => {
  const INDEX = `claimed:notion:${PAGE}`;
  const stateOf = async (w: World, person: Person) => ({
    listed: await watched(w, person),
    claim: await w.config.get(CLAIM),
    index: (await keys(w, person.orgId)).filter((key) => key.startsWith('claimed:')),
  });

  async function shared() {
    const w = setup();
    const { a, b } = await twoPeople(w);
    a.notion.sharePage(PAGE);
    b.notion.sharePage(PAGE);
    return { ...w, a, b };
  }
  /** A registered the page, and the request died right after the claim was taken: A holds it and does not list it. */
  async function orphaned() {
    const w = await shared();
    justBefore(w, w.a.orgId, 'set', 'watch:notion:', () => Promise.reject(new Error('the function died')));
    await expect(w.app.addWatchedPage(w.a.write, PAGE)).rejects.toThrow('the function died');
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: claimOf(w.a), index: [INDEX] });
    await expectAppError(w.app.addWatchedPage(w.b.write, PAGE), 'conflict');
    return w;
  }

  it('notes in the account, before the claim is taken, that it holds the page; removing the page removes the note', async () => {
    const w = await shared();
    justBefore(w, undefined, 'setIfAbsent', 'claim:notion:', async () => expect(await w.config.forOrg(w.a.orgId).get(INDEX)).toBe(w.clock.now()));
    await w.app.addWatchedPage(w.a.write, PAGE);
    expect(await stateOf(w, w.a)).toEqual({ listed: [PAGE], claim: claimOf(w.a), index: [INDEX] });
    await w.app.removeWatchedPage(w.a.write, PAGE);
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: undefined, index: [] });
  });

  it.each([
    ['before the claim is taken', undefined, 'setIfAbsent', 'claim:notion:'],
    ['after the claim is taken, before the page is listed', 'own', 'set', 'watch:notion:'],
  ] as const)('a removal in the middle of the registration (%s) finds nothing to remove, and the registration ends whole', async (_when, space, method, prefix) => {
    const w = await shared();
    justBefore(w, space && w.a.orgId, method, prefix, () => expectAppError(w.app.removeWatchedPage(w.a.write, PAGE), 'not_found'));
    expect((await w.app.addWatchedPage(w.a.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    expect(await stateOf(w, w.a)).toEqual({ listed: [PAGE], claim: claimOf(w.a), index: [INDEX] });
    await expectAppError(w.app.addWatchedPage(w.b.write, PAGE), 'conflict');
  });

  it('a registration that lost the page to another account leaves nothing: no place on the list, no note', async () => {
    const w = await shared();
    await w.app.addWatchedPage(w.b.write, PAGE);
    await expectAppError(w.app.addWatchedPage(w.a.write, PAGE), 'conflict');
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: claimOf(w.b), index: [] });
  });

  it('the sweep releases a claim its account does not list, once the registration cannot be under way any more (5 minutes)', async () => {
    expect(CLAIM_SETTLE_SECONDS).toBe(300);
    const w = await orphaned();
    w.clock.advance(CLAIM_SETTLE_SECONDS - 1);
    await w.app.sweep();
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: claimOf(w.a), index: [INDEX] });
    w.clock.advance(1);
    w.fromNowOn();
    await w.app.sweep();
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: undefined, index: [] });
    expect(w.log.entries).toContainEqual({ level: 'info', message: 'claim without a place on the list released', data: { orgId: w.a.orgId } });
    // The page is free: for the other account, or for this one again.
    expect((await w.app.addWatchedPage(w.b.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
  });

  it('the sweep leaves a registration that is under way alone, and every page that is listed', async () => {
    const w = await shared();
    await register(w, w.a, PAGE_2);
    w.clock.advance(DAY);
    justBefore(w, w.a.orgId, 'set', 'watch:notion:', () => w.app.sweep());
    await w.app.addWatchedPage(w.a.write, PAGE);
    w.clock.advance(DAY);
    await w.app.sweep();
    expect(await stateOf(w, w.a)).toEqual({ listed: [PAGE_2, PAGE].sort(), claim: claimOf(w.a), index: [`claimed:notion:${PAGE_2}`, INDEX].sort() });
    expect(w.log.entries.filter((entry) => entry.message === 'claim without a place on the list released')).toEqual([]);
  });

  it('releasing it never touches the claim of another account: only the note goes', async () => {
    const w = await orphaned();
    await w.config.set(CLAIM, claimOf(w.b));
    w.clock.advance(CLAIM_SETTLE_SECONDS);
    await w.app.sweep();
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: claimOf(w.b), index: [] });
  });

  it('the sweep leaves a page alone that was registered again after it had looked at what the account holds', async () => {
    const w = await orphaned();
    w.clock.advance(CLAIM_SETTLE_SECONDS);
    justAfterListing(w, w.a.orgId, 'claimed:notion:', () => w.app.addWatchedPage(w.a.write, PAGE));
    await w.app.sweep();
    expect(await stateOf(w, w.a)).toEqual({ listed: [PAGE], claim: claimOf(w.a), index: [INDEX] });
  });

  it('the sweep leaves a registration alone that set out after it had looked at what the account holds', async () => {
    const w = await orphaned();
    w.clock.advance(CLAIM_SETTLE_SECONDS);
    // The registration: it noted that it holds the page, and waits before it takes the claim.
    let reached = (): void => undefined;
    let go = (): void => undefined;
    const atTheClaim = new Promise<void>((resolve) => (reached = resolve));
    const wait = new Promise<void>((resolve) => (go = resolve));
    let adding: Promise<unknown> = Promise.resolve();
    justAfterListing(w, w.a.orgId, 'claimed:notion:', async () => {
      justBefore(w, undefined, 'setIfAbsent', 'claim:notion:', () => {
        reached();
        return wait;
      });
      w.clock.advance(1);
      adding = w.app.addWatchedPage(w.a.write, PAGE);
      await atTheClaim;
    });
    w.fromNowOn();
    await w.app.sweep();
    go();
    await adding;
    expect(await stateOf(w, w.a)).toEqual({ listed: [PAGE], claim: claimOf(w.a), index: [INDEX] });
    expect(w.log.entries.filter((entry) => entry.message === 'claim without a place on the list released')).toEqual([]);
  });

  it('a removal that a registration of the same page ran into takes the page off the list, and the claim it leaves is still one the account can release', async () => {
    const w = await shared();
    await w.app.addWatchedPage(w.a.write, PAGE);
    // The removal released the claim; before it takes the page off the list, the page is registered again.
    justBefore(w, w.a.orgId, 'delete', 'watch:notion:', () => w.app.addWatchedPage(w.a.write, PAGE));
    await w.app.removeWatchedPage(w.a.write, PAGE);
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: claimOf(w.a), index: [INDEX] });
    // So it does not stay: the sweep releases it like any claim without its place on the list.
    w.clock.advance(CLAIM_SETTLE_SECONDS);
    await w.app.sweep();
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: undefined, index: [] });
    expect((await w.app.addWatchedPage(w.b.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
  });

  it('deleting the account frees a claim such a removal left', async () => {
    const w = await shared();
    await w.app.addWatchedPage(w.a.write, PAGE);
    justBefore(w, w.a.orgId, 'delete', 'watch:notion:', () => w.app.addWatchedPage(w.a.write, PAGE));
    await w.app.removeWatchedPage(w.a.write, PAGE);
    await deleteForGood(w, w.a);
    expect(await w.config.get(CLAIM)).toBeUndefined();
  });

  it('a registration whose note was removed before it took the claim (the operator released the page) notes it again', async () => {
    const w = await orphaned();
    justBefore(w, undefined, 'setIfAbsent', 'claim:notion:', () => w.app.releasePageClaim(ADMIN, PAGE));
    await w.app.addWatchedPage(w.a.write, PAGE);
    expect(await stateOf(w, w.a)).toEqual({ listed: [PAGE], claim: claimOf(w.a), index: [INDEX] });
  });

  it('a registration that was under way while its account was deleted for good holds nothing once the account is gone', async () => {
    const w = await shared();
    const again = w.a;
    justBefore(w, undefined, 'setIfAbsent', 'claim:notion:', () => deleteForGood(w, again));
    await w.app.addWatchedPage(w.a.write, PAGE);
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
    await w.app.sweep();
    expect(await w.config.get(CLAIM)).toBeUndefined();
    expect([await keys(w, w.a.orgId), (await keys(w)).filter((key) => key.includes(w.a.orgId))]).toEqual([[], []]);
    expect((await w.app.addWatchedPage(w.b.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
  });

  it('a handover that was asking Notion while the page was removed does not put the page back on the list', async () => {
    const w = await shared();
    await w.app.addWatchedPage(w.a.write, PAGE);
    const canRead = w.a.notion.canReadPage.bind(w.a.notion);
    let once = true;
    w.a.notion.canReadPage = async (id: string) => {
      if (once) {
        once = false;
        await w.app.removeWatchedPage(w.a.write, PAGE);
      }
      return canRead(id);
    };
    await expectAppError(w.app.setPageReader(w.a.write, PAGE, USER_A), 'not_found');
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: undefined, index: [] });
  });

  it('a handover goes through when the page was handed to somebody else in the same moment: the later one is the reader', async () => {
    const w = await shared();
    const c = await joinAs(w, w.a, userIdOf(3), 'ntn_ACCESS-TOKEN-OF-A-COLLEAGUE');
    c.notion.sharePage(PAGE);
    await w.app.addWatchedPage(w.a.write, PAGE);
    justBefore(w, w.a.orgId, 'replace', 'watch:notion:', () => w.app.setPageReader(w.a.write, PAGE, c.userId));
    const { pages } = await w.app.setPageReader(w.a.write, PAGE, USER_A);
    expect(pages.map((page) => page.readerId)).toEqual([USER_A]);
  });

  it('removing the reader of a page that is removed in the same moment does not put the page back on the list', async () => {
    const w = await shared();
    const c = await joinAs(w, w.a, userIdOf(3), 'ntn_ACCESS-TOKEN-OF-A-COLLEAGUE');
    c.notion.sharePage(PAGE);
    await w.app.addWatchedPage(c.write, PAGE);
    const remove = () => w.app.removeWatchedPage(w.a.write, PAGE);
    // (Right before the page's entry is written, however it is written.)
    justBefore(w, w.a.orgId, 'set', 'watch:notion:', remove);
    justBefore(w, w.a.orgId, 'replace', 'watch:notion:', remove);
    await w.app.removeMember(w.a.write, c.userId);
    expect(await stateOf(w, w.a)).toEqual({ listed: [], claim: undefined, index: [] });
  });

  it('deleting the account frees every page it holds, listed or not', async () => {
    const w = await orphaned();
    await register(w, w.a, PAGE_2);
    await deleteForGood(w, w.a);
    expect([await w.config.get(CLAIM), await w.config.get(`claim:notion:${PAGE_2}`)]).toEqual([undefined, undefined]);
    expect((await w.app.addWatchedPage(w.b.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
  });

  it('a page listed since before the notes were kept is freed with its account as ever', async () => {
    const w = await shared();
    await register(w, w.a);
    await w.config.forOrg(w.a.orgId).delete(INDEX);
    await deleteForGood(w, w.a);
    expect(await w.config.get(CLAIM)).toBeUndefined();
  });
});

describe('an operator releases the claim on a page by force (security review, M2)', () => {
  it('frees the page whoever holds it: the claim is gone, the page is off the holder\'s list, and the log names the account and nothing else', async () => {
    const w = await both();
    w.fromNowOn();
    await w.app.releasePageClaim(ADMIN, PAGE);
    expect(await w.config.get(CLAIM)).toBeUndefined();
    expect((await keys(w, w.a.orgId)).filter((key) => key.includes(PAGE))).toEqual([]);
    expect((await w.app.listWatchedPages(w.a.read)).pages).toEqual([]);
    expect(w.log.entries).toEqual([{ level: 'info', message: 'page claim released by the operator', data: { orgId: w.a.orgId } }]);
    expect((await w.app.addWatchedPage(w.b.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
  });

  it('frees a page whose claim was left behind without anything in its account, and takes the page as a person names it (its address at Notion)', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    b.notion.sharePage(PAGE);
    await w.config.set(CLAIM, claimOf(a));
    await expectAppError(w.app.addWatchedPage(b.write, PAGE), 'conflict');
    await w.app.releasePageClaim(ADMIN, `https://www.notion.so/Weekly-${PAGE.replaceAll('-', '')}`);
    expect(await w.config.get(CLAIM)).toBeUndefined();
    await w.app.addWatchedPage(b.write, PAGE);
  });

  it('is for the admin key alone, and says so before anything else', async () => {
    const w = await both();
    for (const key of [undefined, '', 'wrong', w.a.session]) {
      await expectAppError(w.app.releasePageClaim(key, PAGE), 'unauthorized');
      await expectAppError(w.app.releasePageClaim(key, 'no page'), 'unauthorized');
    }
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
  });

  it.each(['no page', '', 7, undefined, null, ['x']])('refuses what names no page (%j): invalid', async (page) => {
    const w = await both();
    await expectAppError(w.app.releasePageClaim(ADMIN, page), 'invalid');
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
  });

  it('answers not_found for a page nobody holds', async () => {
    const w = await both();
    await expectAppError(w.app.releasePageClaim(ADMIN, PAGE_2), 'not_found');
    expect(await w.config.get(CLAIM)).toBe(claimOf(w.a));
  });
});
