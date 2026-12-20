/**
 * Who is asking: the session of a request, the proof that a page of this site sent it, and the one place
 * where a use case asks whether the caller's role allows it (core/authz.ts).
 */
import { hashKey } from '../../core/auth.js';
import { can } from '../../core/authz.js';
import type { AccessContext, AccountAction } from '../../core/authz.js';
import type { Deps } from '../app.js';
import type { Deletion, PageClaim, Role, SessionCaller } from '../accounts.js';
import { CSRF_VALUE, MEMBER_PREFIX, SESSION_IDLE_SECONDS, SESSION_PREFIX, SESSION_SEEN_PREFIX, USER_PREFIX } from '../config.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { AccountStore, MemberRow } from './store.js';

export interface Session extends PageClaim {
  role: Role;
  name: string;
  deletion: Deletion | undefined;
}

/** What every other use case says while the deletion of the account is scheduled. */
export const DELETION_SCHEDULED = 'the deletion of the account is scheduled';
/** What cancelling or finishing a deletion says when none is scheduled. */
export const NO_DELETION = 'no deletion is scheduled';

export function createSessions(deps: Pick<Deps, 'clock'>, config: Pick<AppConfig, 'publicBaseUrl'>, enabled: boolean, store: AccountStore) {
  const { clock } = deps;
  const { system, spaceOf, deletionOf } = store;

  /** Ends the session whose id is `sessionId`, wherever it is listed. */
  async function endSession(sessionId: string): Promise<void> {
    const hash = hashKey(sessionId);
    const stored = await system.get(SESSION_PREFIX + hash);
    await system.delete(SESSION_PREFIX + hash);
    await system.delete(SESSION_SEEN_PREFIX + hash);
    if (stored !== undefined) await spaceOf((JSON.parse(stored) as PageClaim).orgId).delete(SESSION_PREFIX + hash);
  }

  /** Ends the sessions of account `orgId`: all of them, or those of user `userId`. */
  async function endSessions(orgId: string, userId?: string): Promise<void> {
    const space = spaceOf(orgId);
    for (const { key, value } of await space.list(SESSION_PREFIX)) {
      if (userId !== undefined && value !== userId) continue;
      const hash = key.slice(SESSION_PREFIX.length);
      await system.delete(SESSION_PREFIX + hash);
      await system.delete(SESSION_SEEN_PREFIX + hash);
      await space.delete(key);
    }
  }

  /**
   * The row of member `userId` of account `orgId`, while the account is the ONE the person belongs to:
   * undefined for a removed member, a deleted account and somebody who went elsewhere, whatever is left of them.
   */
  async function membership(orgId: string, userId: string): Promise<string | undefined> {
    const member = await spaceOf(orgId).get(MEMBER_PREFIX + userId);
    return (await system.get(USER_PREFIX + userId)) === orgId ? member : undefined;
  }

  /** Refuses a request that changes something unless a page of this site sent it. */
  function requireSameSite(caller: SessionCaller): void {
    const sameSite = config.publicBaseUrl !== '' && caller.origin === config.publicBaseUrl;
    if (!(caller.requestedWith === CSRF_VALUE && sameSite)) throw new AppError('forbidden');
  }

  /** The session of the caller. `write`: the request changes something, and must come from a page of this site. */
  async function sessionOf(caller: SessionCaller, write: boolean): Promise<Session> {
    if (!enabled) throw new AppError('not_found');
    if (write) requireSameSite(caller);
    const hash = hashKey(String(caller.session));
    const stored = await system.get(SESSION_PREFIX + hash);
    if (stored === undefined || (await system.get(SESSION_SEEN_PREFIX + hash)) === undefined) throw new AppError('unauthorized');
    const { orgId, userId } = JSON.parse(stored) as PageClaim;
    // The user must still be a member of the account, and the account the ONE the person belongs to.
    const member = await membership(orgId, userId);
    if (member === undefined) throw new AppError('unauthorized');
    await system.set(SESSION_SEEN_PREFIX + hash, clock.now(), SESSION_IDLE_SECONDS);
    const { role, name } = JSON.parse(member) as MemberRow;
    return { orgId, userId, role, name, deletion: await deletionOf(orgId) };
  }

  /** The session of a caller whose account is in use: `conflict` while its deletion is scheduled. */
  async function activeSession(caller: SessionCaller, write: boolean): Promise<Session> {
    const session = await sessionOf(caller, write);
    if (session.deletion !== undefined) throw new AppError('conflict', DELETION_SCHEDULED);
    return session;
  }

  /** The session, when its role may do `action` (core/authz.ts): `forbidden` otherwise. */
  function permit(session: Session, action: AccountAction, context?: AccessContext): Session {
    if (!can(session.role, action, context)) throw new AppError('forbidden');
    return session;
  }

  /** The session of somebody who may do `action` to an account whose deletion is scheduled (the two things left to do then). */
  async function deletingSession(caller: SessionCaller, action: AccountAction): Promise<Session> {
    const session = permit(await sessionOf(caller, true), action);
    if (session.deletion === undefined) throw new AppError('conflict', NO_DELETION);
    return session;
  }

  return { endSession, endSessions, membership, requireSameSite, sessionOf, activeSession, permit, deletingSession };
}

export type Sessions = ReturnType<typeof createSessions>;
