/** What an operator (the admin key) and the sign-in do to accounts from outside: plans, and stored connections. */
import { isPlanId } from '../core/plans.js';
import { DEFAULT_ORG_ID, isOrgId, isUserId } from '../core/org.js';
import type { ConnectionProvider } from '../core/ports.js';
import { CONNECTION_PROVIDERS } from '../core/ports.js';
import type { Accounts } from './accounts.js';
import type { App } from './app.js';
import { MAX_EXTRA_HOURS } from './config.js';
import { AppError } from './errors.js';
import { isConnectionToken } from './tokens.js';
import type { Kernel } from './meetings/kernel.js';
import type { Metering } from './metering.js';

export function createAdmin(k: Kernel, metering: Metering, accounts: Pick<Accounts, 'exists' | 'releaseClaim'>): Pick<App, 'setAccountPlan' | 'releasePageClaim' | 'storeConnection' | 'removeConnection'> {
  const { log, requireAdmin } = k;
  const { orgTokens, orgConnections } = k.deps;

  /** The provider of a connection that may be stored or removed for a user of `orgId` (see `App.storeConnection`). */
  function connectionOf(orgId: string, userId: string, provider: string): ConnectionProvider {
    const known = CONNECTION_PROVIDERS.find((name) => name === provider);
    if (!isOrgId(orgId) || !isUserId(userId) || known === undefined) throw new AppError('invalid');
    if (orgId === DEFAULT_ORG_ID) throw new AppError('forbidden');
    return known;
  }

  return {
    async setAccountPlan(adminKey, orgId, input) {
      requireAdmin(adminKey);
      if (!isOrgId(orgId)) throw new AppError('invalid');
      // The default org is the deployment itself: it has no plan.
      if (orgId === DEFAULT_ORG_ID) throw new AppError('forbidden');
      const { plan, extraHours = 0 } = input;
      if (!isPlanId(plan) || !Number.isInteger(extraHours) || (extraHours as number) < 0 || (extraHours as number) > MAX_EXTRA_HOURS) throw new AppError('invalid');
      if (!(await accounts.exists(orgId))) throw new AppError('not_found');
      const hours = extraHours as number;
      await metering.setPlan(orgId, { plan, extraSeconds: hours * 3600 });
      // Stryker disable next-line StringLiteral: log text
      log.info('account plan set', { orgId, plan, extraHours: hours });
      return { account: { id: orgId, plan, extraHours: hours } };
    },

    async releasePageClaim(adminKey, page) {
      requireAdmin(adminKey);
      await accounts.releaseClaim(page);
    },

    async storeConnection(orgId, userId, provider, token) {
      const connection = connectionOf(orgId, userId, provider);
      if (!isConnectionToken(token)) throw new AppError('invalid');
      await orgTokens.put(orgId, userId, connection, token);
      orgConnections.forget(orgId, userId, connection);
      // Stryker disable next-line StringLiteral: log text
      log.info('connection stored', { orgId, provider: connection });
    },

    async removeConnection(orgId, userId, provider) {
      const connection = connectionOf(orgId, userId, provider);
      await orgTokens.delete(orgId, userId, connection);
      orgConnections.forget(orgId, userId, connection);
      // Stryker disable next-line StringLiteral: log text
      log.info('connection removed', { orgId, provider: connection });
    },
  };
}
