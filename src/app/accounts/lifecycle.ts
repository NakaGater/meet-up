/**
 * The life of an account: the sign-in that makes or joins it, the person's own session and connection,
 * and its deletion (scheduled, cancelled, carried out).
 */
import { hashKey } from '../../core/auth.js';
import { stripInvisible } from '../../core/text.js';
import type { Deps } from '../app.js';
import { isOver } from '../../core/billing.js';
import { DEFAULT_PLAN, usageDay } from '../../core/plans.js';
import type { Accounts, BoardCount, Deletion, JoinRefusal, SignInFailure } from '../accounts.js';
import {
  BOARD_COUNT_MAX,
  BOARD_COUNT_PAGE,
  DELETION_GRACE_SECONDS,
  INVITE_PREFIX,
  MAX_MEMBERS,
  MAX_USER_NAME,
  MEMBER_PREFIX,
  NEW_ORG_PREFIX,
  ORG_DELETION_PREFIX,
  ORG_PURGE_PREFIX,
  SESSION_IDLE_SECONDS,
  SESSION_PREFIX,
  SESSION_SECONDS,
  SESSION_SEEN_PREFIX,
  SIGNUPS_COUNTED_PREFIX,
  SIGNUPS_PREFIX,
  SIGNUPS_REPORTED_PREFIX,
  SIGNUPS_SECONDS,
  SIGNUP_ADMITTED,
  SIGNUP_COUNTING_SECONDS,
  USER_PREFIX,
} from '../config.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import { planInterestOf } from '../interest.js';
import type { Subscriptions } from '../billing.js';
import type { Metering } from '../metering.js';
import type { Members } from './members.js';
import type { Sessions } from './sessions.js';
import type { AccountStore } from './store.js';
import type { WatchKeys } from '../../core/ports.js';

/** What refusing to cancel a deletion says when the account is being erased already. */
export const ERASURE_BEGUN = 'the account is being erased';

export function createLifecycle(
  deps: Pick<Deps, 'orgTokens' | 'orgConnections' | 'meetings' | 'clock' | 'ids' | 'log'>,
  config: Pick<AppConfig, 'maxSignupsPerDay'>,
  keys: WatchKeys,
  metering: Metering,
  store: AccountStore,
  sessions: Sessions,
  members: Pick<Members, 'usableInvite' | 'dropInvites'>,
  subscriptions: Pick<Subscriptions, 'view' | 'end' | 'forget'>,
) {
  const { orgTokens, orgConnections, meetings, clock, ids, log } = deps;
  const { system, spaceOf, deletionOf, memberIds, changeMember, entriesOf, claimedBy, unwatch, removeTokens } = store;
  const { endSession, endSessions, membership, sessionOf, activeSession, permit, deletingSession } = sessions;
  const { usableInvite, dropInvites } = members;

  async function countBoards(orgId: string): Promise<BoardCount> {
    let boards = 0;
    let cursor: string | undefined;
    do {
      const page = await meetings.listMeetings(orgId, BOARD_COUNT_PAGE, cursor);
      boards += page.meetings.length;
      cursor = page.next;
    } while (cursor !== undefined && boards < BOARD_COUNT_MAX);
    return { boards, more: cursor !== undefined };
  }

  /**
   * Erases account `orgId` for good. In an order that can be taken up again where it stopped: what marks
   * the deletion as scheduled goes last, so the sweep comes back to an account it did not finish.
   */
  async function erase(orgId: string): Promise<void> {
    const space = spaceOf(orgId);
    // Its customer at the payment provider first (its subscriptions end with it): while that cannot be
    // done nothing is erased, and whoever asked (the owner, the sweep) comes back.
    await subscriptions.forget(orgId);
    // Its invitations before anything else (fourth review, N6): nobody joins an account that is being
    // taken apart, and whoever joined before this is one of the members below.
    await dropInvites(orgId);
    const members = await memberIds(orgId);
    // 0. What the account used this month stays with its people (a new account does not start the month afresh).
    await metering.carryOut(orgId, members);
    // 1. The pages: they are free from here on.
    // (Every one it holds: those it lists, and those it noted and never came to list.)
    for (const { pageId } of [...(await entriesOf(orgId)), ...(await claimedBy(orgId))]) await unwatch(orgId, pageId);
    await system.delete(keys.watchers + orgId);
    await space.delete(keys.cursor);
    // 2. The connections of its members. 3. Its meetings: the sweep deletes them, a few per run.
    for (const member of members) await removeTokens(orgId, member);
    await system.set(ORG_PURGE_PREFIX + orgId, clock.now());
    // 4. Its plan. 5. Its members, and what leads each of them to it (only while it does).
    await metering.forget(orgId);
    // (What leads to the account first: it never leads to an account without the person's membership.)
    for (const member of members) {
      await system.deleteIfEquals(USER_PREFIX + member, orgId);
      await space.delete(MEMBER_PREFIX + member);
    }
    // 6. Its sessions, and every token kept under it, whoever of. After the members: a sign-in that was
    // under way either finds that the person is no member (and takes back what it wrote), or wrote it
    // before this (`signIn`).
    await endSessions(orgId);
    try {
      await orgTokens.deleteAll(orgId);
    } catch {
      // Fourth review, N3: the account is erased all the same. The purge mark stands, and the sweep's
      // last pass over the account removes the tokens (`purged`), again and again until it can.
      // Stryker disable next-line StringLiteral: log text
      log.error('removing the tokens of an erased account failed', { orgId });
    }
    await system.delete(ORG_DELETION_PREFIX + orgId);
    // Stryker disable next-line StringLiteral: log text
    log.info('account deleted', { orgId });
  }

  /** Erases account `orgId` whose deletion is due, or leaves it to the next sweep: one that cannot be erased now keeps nothing else waiting. */
  async function eraseDue(orgId: string): Promise<void> {
    try {
      await erase(orgId);
    } catch {
      // Fourth review, N3: the mark of its deletion stands, so the next sweep comes back to it. (The
      // account and nothing else: an error may name a person.)
      // Stryker disable next-line StringLiteral: log text
      log.error('erasing an account failed', { orgId });
    }
  }

  /**
   * Whether `userId` may make an account today (`AppConfig.maxSignupsPerDay`). The day counts people, not
   * accounts: a person takes a place once (the mark first, atomically, then the count), and whoever has
   * one makes an account again without taking another. Of whoever is refused nothing is kept.
   */
  async function mayMakeAccount(userId: string): Promise<boolean> {
    const { maxSignupsPerDay } = config;
    if (maxSignupsPerDay === 0) return true;
    const day = usageDay(clock.now());
    const mark = `${SIGNUPS_COUNTED_PREFIX}${day}:${userId}`;
    // Somebody else has the mark: this person was counted today (and let in or not), or is being counted
    // right now by another sign-in of theirs, which is the one that goes on.
    const counting = clock.now();
    if (!(await system.setIfAbsent(mark, counting, SIGNUPS_SECONDS))) {
      // (No mark any more: the other sign-in was refused in this moment, and so is this one.)
      const held = (await system.get(mark)) ?? counting;
      if (held === SIGNUP_ADMITTED) return true;
      // A sign-in that has been counting for SIGNUP_COUNTING_SECONDS stopped half-way (its function died):
      // its mark is taken over, by one sign-in (compare-and-swap), and the person is counted from here.
      // (At most once more: nobody knows whether the one that stopped had counted them.)
      if (Date.parse(counting) - Date.parse(held) < SIGNUP_COUNTING_SECONDS * 1000 || !(await system.replace(mark, held, counting))) return false;
    }
    if ((await system.increment(SIGNUPS_PREFIX + day, SIGNUPS_SECONDS)) <= maxSignupsPerDay) return system.replace(mark, counting, SIGNUP_ADMITTED);
    await system.delete(mark);
    if (await system.setIfAbsent(SIGNUPS_REPORTED_PREFIX + day, clock.now(), SIGNUPS_SECONDS)) {
      // Stryker disable next-line StringLiteral: log text
      log.error('the limit of new accounts per day is reached: nobody new can sign up until tomorrow (Tokyo)', { day, maxSignupsPerDay });
    }
    return false;
  }

  /** The account a person signs in to without an invitation: theirs, or a new one. */
  async function accountOf(userId: string, name: string): Promise<{ orgId: string; created: boolean } | { failed: SignInFailure }> {
    const lead = await system.get(USER_PREFIX + userId);
    // What leads to an account of which the person is no member (a removal or an erasure that did not
    // finish) leads nowhere: nobody becomes a member, let alone an owner, by signing in.
    if (lead !== undefined && (await memberIds(lead)).includes(userId)) return { orgId: lead, created: false };
    if (!(await mayMakeAccount(userId))) return { failed: 'signups' };
    // A new one, with the person as its owner: only here is anybody made an owner by signing in. The
    // owner's row first, so that what leads to an account always finds its member.
    const fresh = NEW_ORG_PREFIX + ids.randomId();
    const space = spaceOf(fresh);
    await space.set(MEMBER_PREFIX + userId, JSON.stringify({ role: 'owner', name, joinedAt: clock.now() }));
    const taken = lead === undefined ? await system.setIfAbsent(USER_PREFIX + userId, fresh) : await system.replace(USER_PREFIX + userId, lead, fresh);
    if (taken) return { orgId: fresh, created: true };
    // Two first sign-ins of one person at once: the other one made the account, and this one finds it.
    await space.delete(MEMBER_PREFIX + userId);
    return accountOf(userId, name);
  }

  /** Whether account `orgId` holds nothing but its one member `userId`. */
  async function isEmpty(orgId: string, userId: string): Promise<boolean> {
    const members = await memberIds(orgId);
    if (members.some((id) => id !== userId)) return false;
    if ((await entriesOf(orgId)).length > 0) return false;
    return (await meetings.listMeetings(orgId, 1)).meetings.length === 0;
  }

  /**
   * Why `userId` does not give up account `lead` (the one they are led to) by joining `orgId`; undefined
   * when nothing stands in the way: it is no other account, or an empty one that nobody paid for.
   */
  async function kept(lead: string | undefined, orgId: string, userId: string): Promise<JoinRefusal | undefined> {
    if (lead === undefined || lead === orgId) return undefined;
    if (!(await isEmpty(lead, userId))) return 'account';
    // What was paid for is not erased by the way: an account with a plan or added hours is not given up by
    // joining, and neither is one with a subscription that is not over (whatever it gives the account now).
    const { plan, extraSeconds } = await metering.planOf(lead);
    const { status } = (await subscriptions.view(lead)) ?? {};
    return plan !== DEFAULT_PLAN || extraSeconds > 0 || (status !== undefined && !isOver(status)) ? 'plan' : undefined;
  }

  /** A person joins with an invitation (see `Accounts.signIn`). Resolves with the account joined. */
  async function join(userId: string, name: string, hash: string): Promise<{ orgId: string } | { refused: JoinRefusal }> {
    const invite = await usableInvite(hash);
    if (invite === undefined) return { refused: 'invite' };
    const { orgId } = invite;
    const current = await system.get(USER_PREFIX + userId);
    const members = await memberIds(orgId);
    // A member already: signed in, and the invitation is somebody else's to use.
    if (current === orgId && members.includes(userId)) return { orgId };
    const refused = await kept(current, orgId, userId);
    if (refused !== undefined) return { refused };
    if (members.length >= MAX_MEMBERS) return { refused: 'full' };
    // Single use: whoever removes the invitation has it, atomically; anybody else finds none.
    if (!(await system.deleteIfEquals(INVITE_PREFIX + hash, invite.stored))) return { refused: 'invite' };
    const space = spaceOf(orgId);
    await space.delete(INVITE_PREFIX + invite.id);
    await space.set(MEMBER_PREFIX + userId, JSON.stringify({ role: 'member', name, joinedAt: clock.now() }));
    // Two invitations used at the same moment may both have passed the check above: the cap holds all the same.
    if ((await memberIds(orgId)).length > MAX_MEMBERS) {
      await space.delete(MEMBER_PREFIX + userId);
      return { refused: 'full' };
    }
    // From here on the person belongs to the account joined, and to no other: the sessions of the empty
    // one are over with this write, and what is left of it is erased (what it used goes with the person).
    // Fourth review, N1: written only over what was read (compare-and-swap). Another sign-in of the
    // person may have led them elsewhere meanwhile (two tabs): that account is the one given up then,
    // if it may be; if not, the person stays there and is no member here.
    let former = current;
    while (!(await (former === undefined ? system.setIfAbsent(USER_PREFIX + userId, orgId) : system.replace(USER_PREFIX + userId, former, orgId)))) {
      former = await system.get(USER_PREFIX + userId);
      const late = await kept(former, orgId, userId);
      if (late === undefined) continue;
      await space.delete(MEMBER_PREFIX + userId);
      return { refused: late };
    }
    if (former !== undefined && former !== orgId) {
      // Its deletion is due from this moment: what cannot be erased now (the payment provider does not
      // answer) is erased by the sweep, and the person has joined all the same.
      const due = clock.now();
      await system.set(ORG_DELETION_PREFIX + former, JSON.stringify({ scheduledAt: due, purgeAt: due } satisfies Deletion));
      await eraseDue(former);
    }
    // Stryker disable next-line StringLiteral: log text
    log.info('member joined the account', { orgId });
    return { orgId };
  }

  return {
    async suspended(orgId) {
      return (await deletionOf(orgId)) !== undefined;
    },

    async exists(orgId) {
      return (await memberIds(orgId)).length > 0;
    },

    async purgeOrgs() {
      const now = Date.parse(clock.now());
      for (const { key, value } of await system.list(ORG_DELETION_PREFIX)) {
        if (now < Date.parse((JSON.parse(value) as Deletion).purgeAt)) continue;
        await eraseDue(key.slice(ORG_DELETION_PREFIX.length));
      }
      return (await system.list(ORG_PURGE_PREFIX)).map(({ key }) => key.slice(ORG_PURGE_PREFIX.length));
    },

    async purged(orgId) {
      // Whatever is left in the account's own key space (the counters of what it used, marks of deleted
      // boards) goes now: nothing of a deleted account stays behind.
      // First what a registration that was under way while the account was erased took after all.
      for (const { pageId } of await claimedBy(orgId)) await unwatch(orgId, pageId);
      await system.delete(keys.watchers + orgId);
      const space = spaceOf(orgId);
      for (const key of await space.keys('')) await space.delete(key);
      // (And a token that was stored under it after it was erased.)
      await orgTokens.deleteAll(orgId);
      await system.delete(ORG_PURGE_PREFIX + orgId);
    },

    async signIn(person, presentedSession, invite) {
      const userId = person.subject;
      // The name is the one the identity provider shows now.
      const name = stripInvisible(person.name).trim().slice(0, MAX_USER_NAME);
      const account = invite === undefined ? await accountOf(userId, name) : await join(userId, name, invite);
      if (!('orgId' in account)) return account;
      const { orgId } = account;
      const space = spaceOf(orgId);
      // The membership is there (made with the account, by joining, or long ago), and a sign-in never
      // writes one that is not: whoever was taken out of the account meanwhile is signed in nowhere.
      // (A member from before the day of joining was recorded gets today.)
      if (!(await changeMember(orgId, userId, ({ role, joinedAt = clock.now() }) => ({ role, name, joinedAt })))) return { failed: 'membership' };
      await orgTokens.put(orgId, userId, 'notion', person.accessToken);
      if (person.refreshToken === undefined) await orgTokens.delete(orgId, userId, 'notion-refresh');
      else await orgTokens.put(orgId, userId, 'notion-refresh', person.refreshToken);
      orgConnections.forget(orgId, userId, 'notion');
      // While the deletion of the account is scheduled no token is kept. Asked after the token was stored:
      // a deletion that is scheduled in this very moment finds the token and removes it, or is found here.
      if ((await deletionOf(orgId)) !== undefined) await removeTokens(orgId, userId);
      // Rotation: a session id from before the sign-in is worth nothing after it, and the new one is made
      // here, never taken from the browser (no fixation).
      if (presentedSession !== undefined) await endSession(presentedSession);
      const session = ids.randomId() + ids.randomId();
      const hash = hashKey(session);
      await space.set(SESSION_PREFIX + hash, userId, SESSION_SECONDS);
      await system.set(SESSION_SEEN_PREFIX + hash, clock.now(), SESSION_IDLE_SECONDS);
      await system.set(SESSION_PREFIX + hash, JSON.stringify({ orgId, userId }), SESSION_SECONDS);
      // Third review, M1: the person may have been taken out of the account, or the account erased, while
      // all this was written. Asked after the writes: whoever took them out removes the membership first
      // and the tokens and sessions after it, so either they find what was written here, or it is found
      // here that the person does not belong to the account (any more), and it is taken back.
      if ((await membership(orgId, userId)) === undefined) {
        await removeTokens(orgId, userId);
        await endSession(session);
        return { failed: 'membership' };
      }
      // Deleting an account does not reset the month: what the person's deleted account used counts here.
      await metering.carryIn(orgId, userId);
      // Stryker disable next-line StringLiteral: log text
      log.info('signed in', { orgId, created: 'created' in account && account.created });
      return { orgId, userId, session };
    },

    async me(caller) {
      const { orgId, userId, role, name, deletion } = permit(await sessionOf(caller, false), 'account.read');
      const connected = (await orgTokens.get(orgId, userId, 'notion')) !== undefined;
      const { plan, usage } = await metering.usageOf(orgId);
      const account = { id: orgId, plan, role, usage };
      const planInterest = await planInterestOf(orgTokens, orgId, userId);
      const billing = await subscriptions.view(orgId);
      return {
        account: deletion === undefined ? account : { ...account, deletion: { ...deletion, ...(await countBoards(orgId)) } },
        user: { id: userId, name },
        notion: { connected },
        ...(planInterest === undefined ? {} : { planInterest }),
        ...(billing === undefined ? {} : { billing }),
      };
    },

    async signOut(caller) {
      try {
        permit(await sessionOf(caller, true), 'session.end');
      } catch (error) {
        // No session (any more) is what signing out is for; everything else is refused as everywhere.
        if (!(error instanceof AppError && error.code === 'unauthorized')) throw error;
      }
      if (caller.session !== undefined) await endSession(caller.session);
    },

    async disconnectNotion(caller) {
      const { orgId, userId } = permit(await activeSession(caller, true), 'connection.remove');
      await orgTokens.delete(orgId, userId, 'notion');
      await orgTokens.delete(orgId, userId, 'notion-refresh');
      orgConnections.forget(orgId, userId, 'notion');
      // Stryker disable next-line StringLiteral: log text
      log.info('notion disconnected', { orgId });
    },

    async deletionPreview(caller) {
      const { orgId } = permit(await activeSession(caller, false), 'account.deletionPreview');
      return countBoards(orgId);
    },

    async deleteAccount(caller) {
      const { orgId } = permit(await activeSession(caller, true), 'account.delete');
      const count = await countBoards(orgId);
      const scheduledAt = clock.now();
      const deletion = { scheduledAt, purgeAt: new Date(Date.parse(scheduledAt) + DELETION_GRACE_SECONDS * 1000).toISOString() };
      // First what stops everything: from this write on nothing is detected for the account, nothing of it
      // is read from Notion and its AI is not called. Its pages stay claimed.
      await system.set(ORG_DELETION_PREFIX + orgId, JSON.stringify(deletion));
      // Nothing is charged for an account that is going: its subscription ends now. After the mark, so that
      // one that is paid for in this very moment is ended when the provider reports it. While it cannot be
      // ended the account is not going: the mark is taken back, nothing else was changed, the owner asks again.
      try {
        await subscriptions.end(orgId);
      } catch (error) {
        await system.delete(ORG_DELETION_PREFIX + orgId);
        throw error;
      }
      for (const member of await memberIds(orgId)) await removeTokens(orgId, member);
      await dropInvites(orgId);
      await endSessions(orgId);
      // Stryker disable next-line StringLiteral: log text
      log.info('account deletion scheduled', { orgId });
      return { deletion, ...count };
    },

    async cancelDeletion(caller) {
      const { orgId } = await deletingSession(caller, 'account.cancelDeletion');
      // Fourth review, N4: an erasure that began (and stopped half-way) is not undone: the pages and
      // the connections are gone already, nothing is counted for the account, and the sweep removes
      // what is left. "Delete now" finishes it.
      if ((await system.get(ORG_PURGE_PREFIX + orgId)) !== undefined) throw new AppError('conflict', ERASURE_BEGUN);
      await system.delete(ORG_DELETION_PREFIX + orgId);
      // Stryker disable next-line StringLiteral: log text
      log.info('account deletion cancelled', { orgId });
    },

    async deleteAccountNow(caller) {
      const { orgId } = await deletingSession(caller, 'account.deleteNow');
      await erase(orgId);
    },
  } satisfies Partial<Accounts>;
}
