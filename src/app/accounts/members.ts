/** The members of an account and the invitations by which people join it. */
import { hashKey } from '../../core/auth.js';
import type { Deps } from '../app.js';
import type { Accounts, Invite, Member } from '../accounts.js';
import { ACCOUNT_PATH, INVITE_FRAGMENT, INVITE_PREFIX, INVITE_SECONDS, MAX_INVITES, MEMBER_PREFIX, USER_PREFIX } from '../config.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { Sessions } from './sessions.js';
import { NOBODY } from './store.js';
import type { AccountStore } from './store.js';

/** An invite token as this server makes them (`IdGenerator.randomId`: URL-safe text). */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

/** What refusing says when the account would be left without an owner. */
export const LAST_OWNER = 'the account needs an owner';

export function createMembers(deps: Pick<Deps, 'clock' | 'ids' | 'log'>, config: Pick<AppConfig, 'publicBaseUrl'>, store: AccountStore, sessions: Sessions) {
  const { clock, ids, log } = deps;
  const { system, spaceOf, deletionOf, membersOf, memberOf, putMember, entriesOf, putEntry, removeTokens } = store;
  const { endSessions, requireSameSite, activeSession, permit } = sessions;

  /** The account's invitations that are outstanding (one that ran out is not, whether or not its row is gone yet), oldest first. */
  async function invitesOf(orgId: string): Promise<Array<Invite & { hash: string }>> {
    const now = Date.parse(clock.now());
    return (await spaceOf(orgId).list(INVITE_PREFIX))
      .map(({ key, value }) => ({ ...(JSON.parse(value) as Omit<Invite, 'id'> & { hash: string }), id: key.slice(INVITE_PREFIX.length) }))
      .filter(({ expiresAt }) => now < Date.parse(expiresAt))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  const inviteView = async (orgId: string): Promise<{ invites: Invite[] }> => ({
    invites: (await invitesOf(orgId)).map(({ id, createdAt, expiresAt }) => ({ id, createdAt, expiresAt })),
  });

  /** Removes every invitation of the account. */
  async function dropInvites(orgId: string): Promise<void> {
    const space = spaceOf(orgId);
    for (const { key, value } of await space.list(INVITE_PREFIX)) {
      await system.delete(INVITE_PREFIX + (JSON.parse(value) as { hash: string }).hash);
      await space.delete(key);
    }
  }

  /** The invitation with token hash `hash` as it is stored, when it can be used now. */
  async function usableInvite(hash: string): Promise<{ stored: string; orgId: string; id: string } | undefined> {
    const stored = await system.get(INVITE_PREFIX + hash);
    if (stored === undefined) return undefined;
    const { orgId, id, expiresAt } = JSON.parse(stored) as { orgId: string; id: string; expiresAt: string };
    // (Nobody joins an account that is being deleted.)
    if (!(Date.parse(clock.now()) < Date.parse(expiresAt)) || (await deletionOf(orgId)) !== undefined) return undefined;
    return { stored, orgId, id };
  }

  /**
   * Takes user `userId` out of account `orgId`. What leads the person to the account goes first: from
   * that moment none of their sessions counts, whatever else is still there.
   */
  async function detach(orgId: string, userId: string): Promise<void> {
    await system.deleteIfEquals(USER_PREFIX + userId, orgId);
    await spaceOf(orgId).delete(MEMBER_PREFIX + userId);
    await removeTokens(orgId, userId);
    await endSessions(orgId, userId);
    // The pages they read stay the account's, and need a reader (nothing of the person stays in the list).
    for (const entry of await entriesOf(orgId)) if (entry.userId === userId) await putEntry(orgId, { ...entry, userId: NOBODY });
    // Stryker disable next-line StringLiteral: log text
    log.info('member left the account', { orgId });
  }

  /**
   * Makes `member` a plain member (whoever leaves or is removed steps down first), unless the account would be left without an owner: it is written, looked
   * at, and taken back if no owner is left (so of two owners who step down at the same moment at least
   * one stays).
   */
  async function demote(orgId: string, member: Member): Promise<void> {
    await putMember(orgId, { ...member, role: 'member' });
    if ((await membersOf(orgId)).some(({ role }) => role === 'owner')) return;
    await putMember(orgId, member);
    throw new AppError('conflict', LAST_OWNER);
  }

  const routes: Pick<Accounts, 'inviteHash' | 'listMembers' | 'removeMember' | 'setMemberRole' | 'leave' | 'listInvites' | 'createInvite' | 'revokeInvite'> = {
    async inviteHash(caller, invite) {
      requireSameSite(caller);
      if (typeof invite !== 'string' || !INVITE_TOKEN.test(invite)) throw new AppError('invalid');
      const hash = hashKey(invite);
      if ((await usableInvite(hash)) === undefined) throw new AppError('not_found');
      return hash;
    },

    async listMembers(caller) {
      const { orgId } = permit(await activeSession(caller, false), 'members.list');
      return { members: await membersOf(orgId) };
    },

    async removeMember(caller, target) {
      const { orgId, userId } = permit(await activeSession(caller, true), 'members.remove');
      if (target === userId) throw new AppError('invalid');
      const member = await memberOf(orgId, target);
      await demote(orgId, member);
      await detach(orgId, member.id);
      return { members: await membersOf(orgId) };
    },

    async setMemberRole(caller, target, role) {
      const { orgId } = permit(await activeSession(caller, true), 'members.setRole');
      if (role !== 'owner' && role !== 'member') throw new AppError('invalid');
      const member = await memberOf(orgId, target);
      if (role === 'owner') await putMember(orgId, { ...member, role });
      else await demote(orgId, member);
      return { members: await membersOf(orgId) };
    },

    async leave(caller) {
      const { orgId, userId } = permit(await activeSession(caller, true), 'account.leave');
      const member = await memberOf(orgId, userId);
      await demote(orgId, member);
      await detach(orgId, userId);
    },

    async listInvites(caller) {
      const { orgId } = permit(await activeSession(caller, false), 'invites.list');
      return inviteView(orgId);
    },

    async createInvite(caller) {
      const { orgId } = permit(await activeSession(caller, true), 'invites.create');
      if ((await invitesOf(orgId)).length >= MAX_INVITES) throw new AppError('full');
      // The token is the link's secret: only its hash is kept, so whoever reads the store cannot join.
      const token = ids.randomId();
      const hash = hashKey(token);
      const id = ids.randomId();
      const createdAt = clock.now();
      const expiresAt = new Date(Date.parse(createdAt) + INVITE_SECONDS * 1000).toISOString();
      await spaceOf(orgId).set(INVITE_PREFIX + id, JSON.stringify({ hash, createdAt, expiresAt }), INVITE_SECONDS);
      await system.set(INVITE_PREFIX + hash, JSON.stringify({ orgId, id, expiresAt }), INVITE_SECONDS);
      // Stryker disable next-line StringLiteral: log text
      log.info('invitation made', { orgId });
      return { invite: { id, createdAt, expiresAt }, url: config.publicBaseUrl + ACCOUNT_PATH + INVITE_FRAGMENT + token };
    },

    async revokeInvite(caller, id) {
      const { orgId } = permit(await activeSession(caller, true), 'invites.revoke');
      const invite = (await invitesOf(orgId)).find((candidate) => candidate.id === id);
      if (invite === undefined) throw new AppError('not_found');
      await system.delete(INVITE_PREFIX + invite.hash);
      await spaceOf(orgId).delete(INVITE_PREFIX + invite.id);
      return inviteView(orgId);
    },
  };

  return { usableInvite, dropInvites, routes };
}

export type Members = ReturnType<typeof createMembers>;
