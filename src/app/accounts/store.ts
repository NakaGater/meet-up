/**
 * What is stored of an account, as the account use cases read and write it: the rows of its members, of
 * the resources it watches and their system-wide claims, its scheduled deletion and the tokens of its
 * people. No use case lives here, and nothing here asks who is calling.
 */
import type { ConfigStore, WatchKeys } from '../../core/ports.js';
import { CONNECTION_PROVIDERS, TOKEN_KINDS } from '../../core/ports.js';
import type { Deps } from '../app.js';
import type { Deletion, Member, PageClaim, Role } from '../accounts.js';
import { INTEREST_PREFIX, MEMBER_PREFIX, ORG_DELETION_PREFIX } from '../config.js';
import { AppError } from '../errors.js';

export interface MemberRow {
  role: Role;
  name: string;
  joinedAt?: string;
}

export interface WatchEntry {
  pageId: string;
  /** The reader ('' = none). */
  userId: string;
  createdAt: string;
}

/** No reader, nobody's connection. */
export const NOBODY = '';

/** `keys`: where what the accounts watch is kept. */
export function createAccountStore(deps: Pick<Deps, 'config' | 'orgTokens' | 'orgConnections' | 'clock'>, keys: WatchKeys) {
  const { orgTokens, orgConnections } = deps;
  const now = (): string => deps.clock.now();
  const system = deps.config;
  const spaceOf = (orgId: string): ConfigStore => system.forOrg(orgId);

  /** The scheduled deletion of account `orgId`, if one is. */
  async function deletionOf(orgId: string): Promise<Deletion | undefined> {
    const stored = await system.get(ORG_DELETION_PREFIX + orgId);
    return stored === undefined ? undefined : (JSON.parse(stored) as Deletion);
  }

  /** The claim as it is stored: the account that holds the resource. (Who reads it is the account's own business: `entriesOf`.) */
  async function storedClaim(pageId: string): Promise<PageClaim | undefined> {
    const stored = await system.get(keys.claim + pageId);
    return stored === undefined ? undefined : (JSON.parse(stored) as PageClaim);
  }

  /** Whether account `orgId` holds the claim of the resource now. */
  const holds = async (orgId: string, pageId: string): Promise<boolean> => (await storedClaim(pageId))?.orgId === orgId;

  async function membersOf(orgId: string): Promise<Member[]> {
    return (await spaceOf(orgId).list(MEMBER_PREFIX)).map(({ key, value }) => {
      const { role, name, joinedAt = '' } = JSON.parse(value) as MemberRow;
      return { id: key.slice(MEMBER_PREFIX.length), name, role, joinedAt };
    });
  }
  const memberIds = async (orgId: string): Promise<string[]> => (await membersOf(orgId)).map(({ id }) => id);
  /**
   * Changes the JSON row at `key` as `change` says, only if it is there, and exactly the row that was
   * read (compare-and-swap, again with what another writer stored meanwhile): what was removed is never
   * written back. Resolves with whether it was written: false for a row that is not there (any more).
   */
  async function changeRow<Row>(space: ConfigStore, key: string, change: (row: Row) => Row): Promise<boolean> {
    for (;;) {
      const stored = await space.get(key);
      if (stored === undefined) return false;
      if (await space.replace(key, stored, JSON.stringify(change(JSON.parse(stored) as Row)))) return true;
    }
  }
  /** Changes the row of member `userId`: a membership is never written for somebody who is no member (any more). */
  const changeMember = (orgId: string, userId: string, change: (row: MemberRow) => MemberRow): Promise<boolean> =>
    changeRow(spaceOf(orgId), MEMBER_PREFIX + userId, change);
  /** Gives member `userId` the role: `not_found` for somebody who is no member (any more). */
  async function setRole(orgId: string, userId: string, role: Role): Promise<void> {
    if (!(await changeMember(orgId, userId, (row) => ({ ...row, role })))) throw new AppError('not_found');
  }

  async function entriesOf(orgId: string): Promise<WatchEntry[]> {
    const entries = await spaceOf(orgId).list(keys.watch);
    return entries.map(({ key, value }) => ({ ...(JSON.parse(value) as Omit<WatchEntry, 'pageId'>), pageId: key.slice(keys.watch.length) }));
  }
  const putEntry = (orgId: string, { pageId, userId, createdAt }: WatchEntry): Promise<void> =>
    spaceOf(orgId).set(keys.watch + pageId, JSON.stringify({ userId, createdAt }));
  /** Gives the resource the reader `userId`, while the account lists it: resolves false for one it does not list (any more). */
  const setReader = (orgId: string, pageId: string, userId: string): Promise<boolean> =>
    changeRow<Omit<WatchEntry, 'pageId'>>(spaceOf(orgId), keys.watch + pageId, (entry) => ({ ...entry, userId }));

  /** The resources account `orgId` noted that it holds (or set out to hold) the claim of, with when. */
  async function claimedBy(orgId: string): Promise<Array<{ pageId: string; since: string }>> {
    return (await spaceOf(orgId).list(keys.claimed)).map(({ key, value }) => ({ pageId: key.slice(keys.claimed.length), since: value }));
  }

  /** Frees resource `pageId` if org `orgId` holds its claim, and takes it off the org's list. */
  async function unwatch(orgId: string, pageId: string): Promise<void> {
    // The claim first: a page is never held by an account that does not list it.
    // Only the holder removes it, and only the claim it read: the delete is conditional on exactly that
    // value, so a claim another account took in between (this one having been released meanwhile) stays.
    const stored = await system.get(keys.claim + pageId);
    if (stored !== undefined && (JSON.parse(stored) as PageClaim).orgId === orgId) await system.deleteIfEquals(keys.claim + pageId, stored);
    const space = spaceOf(orgId);
    await space.delete(keys.watch + pageId);
    await space.delete(keys.unreadable + pageId);
    // (Last: until the claim is gone the account says that it holds it.)
    await space.delete(keys.claimed + pageId);
    // A claim of an account always has its note. A registration of the same page that got in between
    // holds the claim again: asked after the note was removed, so whichever of the two came last, the
    // note is there (the registration, for its part, notes it again after it took the claim).
    if (await holds(orgId, pageId)) await space.setIfAbsent(keys.claimed + pageId, now());
  }

  /**
   * Removes every token of a user of an org, and what is remembered of the user's connections. With them
   * goes the address the user left to hear of the paid plans (a row of the same store), and the mark that
   * says they have one.
   */
  async function removeTokens(orgId: string, userId: string): Promise<void> {
    for (const kind of TOKEN_KINDS) await orgTokens.delete(orgId, userId, kind);
    await system.delete(`${INTEREST_PREFIX}${orgId}:${userId}`);
    for (const provider of CONNECTION_PROVIDERS) orgConnections.forget(orgId, userId, provider);
  }

  /** The member of account `orgId` with id `userId`: `not_found` for anybody else, whoever and wherever they are. */
  async function memberOf(orgId: string, userId: unknown): Promise<Member> {
    const member = (await membersOf(orgId)).find(({ id }) => id === userId);
    if (member === undefined) throw new AppError('not_found');
    return member;
  }

  return { system, spaceOf, deletionOf, storedClaim, membersOf, memberIds, memberOf, changeMember, setRole, entriesOf, putEntry, setReader, holds, claimedBy, unwatch, removeTokens };
}

export type AccountStore = ReturnType<typeof createAccountStore>;
