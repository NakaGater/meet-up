/**
 * "Tell me when paid plans begin": the way forward for somebody who reached a limit while nothing can be
 * bought yet. A signed-in person leaves an e-mail address, for this and nothing else, and takes it back
 * whenever they like; the operator reads the list and writes to them when billing starts.
 *
 * What is stored. ONE row per person, in the token store of their account (kind INTEREST_KIND): the JSON
 * `{ email, plan, at }`, kept as the tokens are (ciphertext only, bound to the org and the user). So it
 * goes wherever the person's tokens go: with a member who leaves or is removed, with an account whose
 * deletion is scheduled, with an account that is erased. System-wide there is only who has such a row
 * (INTEREST_PREFIX: ids, for the operator's list); a mark whose row is gone is cleared when it is found.
 *
 * Who reads it. The person, masked (`maskEmail`). The operator, whole, with the admin key. Nobody else,
 * and never a log line.
 */
import { isEmailAddress, maskEmail } from '../core/interest.js';
import { isPlanId } from '../core/plans.js';
import type { PlanId } from '../core/plans.js';
import { isOrgId } from '../core/org.js';
import type { OrgTokenStore } from '../core/ports.js';
import type { Accounts, SessionCaller } from './accounts.js';
import type { Deps } from './app.js';
import { INTEREST_KIND, INTEREST_PAGE, INTEREST_PREFIX, PLANS_FROM, PRICING_PATH, PRICING_PATH_EN } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import type { Funnel } from './funnel.js';

/** A plan somebody can be interested in: one that is paid for. */
export type PaidPlan = Exclude<PlanId, 'free'>;

/** What a person is shown of their own row: the address masked, the plan only when they named one. */
export interface PlanInterest {
  email: string;
  plan?: PaidPlan;
  registeredAt: string;
}

/** What the operator is shown: whom to write to, and what they asked about ('' = no plan named). */
export interface PlanInterestEntry {
  accountId: string;
  plan: PaidPlan | '';
  registeredAt: string;
  email: string;
}

interface Stored {
  email: string;
  plan: PaidPlan | '';
  at: string;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The stored row of a person, as it was written; undefined when they have none. */
async function storedOf(orgTokens: OrgTokenStore, orgId: string, userId: string): Promise<Stored | undefined> {
  const stored = await orgTokens.get(orgId, userId, INTEREST_KIND);
  return stored === undefined ? undefined : (JSON.parse(stored) as Stored);
}

/** What the person is shown of their own row; undefined when they have none. */
export async function planInterestOf(orgTokens: OrgTokenStore, orgId: string, userId: string): Promise<PlanInterest | undefined> {
  const stored = await storedOf(orgTokens, orgId, userId);
  if (stored === undefined) return undefined;
  const { email, plan, at } = stored;
  return { email: maskEmail(email), ...(plan === '' ? {} : { plan }), registeredAt: at };
}

export function createInterest(
  deps: Pick<Deps, 'config' | 'orgTokens' | 'clock' | 'log'>,
  config: Pick<AppConfig, 'publicBaseUrl'>,
  accounts: Pick<Accounts, 'permitted'>,
  funnel: Funnel,
  requireAdmin: (adminKey: string | undefined) => void,
) {
  const { config: system, orgTokens, clock, log } = deps;
  const markOf = (orgId: string, userId: string): string => `${INTEREST_PREFIX}${orgId}:${userId}`;

  /** Removes the person's row and its mark. Resolves whether there was a row. */
  async function remove(orgId: string, userId: string): Promise<boolean> {
    const had = (await orgTokens.get(orgId, userId, INTEREST_KIND)) !== undefined;
    await orgTokens.delete(orgId, userId, INTEREST_KIND);
    await system.delete(markOf(orgId, userId));
    return had;
  }

  return {
    /**
     * The caller asks to be told when paid plans begin (every member may, for themself): `email` must be an
     * address (`isEmailAddress`), `plan` a paid plan or absent / ''. `invalid` otherwise, after the caller
     * was looked at. Replaces what the caller registered before. Returns what the caller is shown of it.
     */
    async setPlanInterest(caller: SessionCaller, input: { email?: unknown; plan?: unknown }): Promise<{ interest: PlanInterest }> {
      const { orgId, userId } = await accounts.permitted(caller, 'interest.set');
      const { email, plan = '' } = input;
      if (!isEmailAddress(email) || !(plan === '' || (isPlanId(plan) && plan !== 'free'))) throw new AppError('invalid');
      const fresh = (await orgTokens.get(orgId, userId, INTEREST_KIND)) === undefined;
      const at = clock.now();
      await orgTokens.put(orgId, userId, INTEREST_KIND, JSON.stringify({ email, plan, at } satisfies Stored));
      await system.set(markOf(orgId, userId), at);
      // The person may have been taken out of the account, or its deletion scheduled, while this was
      // written (whoever did that removed the tokens first, or after: asked again, after the writes).
      try {
        await accounts.permitted(caller, 'interest.set');
      } catch (error) {
        await remove(orgId, userId);
        throw error;
      }
      if (fresh) await funnel.count('interest.registered');
      // Stryker disable next-line StringLiteral: log text
      log.info('plan interest registered', { orgId });
      return { interest: { email: maskEmail(email), ...(plan === '' ? {} : { plan }), registeredAt: at } };
    },

    /** The caller takes it back: the address is removed at once. Idempotent. */
    async removePlanInterest(caller: SessionCaller): Promise<void> {
      const { orgId, userId } = await accounts.permitted(caller, 'interest.set');
      if (await remove(orgId, userId)) await funnel.count('interest.withdrawn');
      // Stryker disable next-line StringLiteral: log text
      log.info('plan interest withdrawn', { orgId });
    },

    /**
     * The operator's list (admin key): INTEREST_PAGE people at a time, in a fixed order; `next` (when there
     * are more) is the `cursor` of the call that goes on. `invalid` for a cursor it did not hand out. The
     * log says how many were returned, and nothing of them.
     */
    async listPlanInterest(adminKey: string | undefined, cursor?: string): Promise<{ interests: PlanInterestEntry[]; next?: string }> {
      requireAdmin(adminKey);
      if (cursor !== undefined && !(cursor.split(':').length === 2 && cursor.split(':').every(isOrgId))) throw new AppError('invalid');
      const marks = (await system.keys(INTEREST_PREFIX)).map((key) => key.slice(INTEREST_PREFIX.length)).filter((mark) => cursor === undefined || mark > cursor);
      const interests: PlanInterestEntry[] = [];
      /** The mark of the last entry of the page, once a further one was found. */
      let next: string | undefined;
      let last: string | undefined;
      for (const mark of marks) {
        const [orgId, userId] = mark.split(':') as [string, string];
        let stored: Stored | undefined;
        try {
          stored = await storedOf(orgTokens, orgId, userId);
        } catch {
          // (The account and nothing else: an error may hold what was stored.)
          // Stryker disable next-line StringLiteral: log text
          log.error('a plan interest row cannot be read', { orgId });
          continue;
        }
        if (stored === undefined) {
          // A mark whose row went with its person or its account: cleared here.
          await system.delete(INTEREST_PREFIX + mark);
          continue;
        }
        if (interests.length === INTEREST_PAGE) {
          next = last;
          break;
        }
        interests.push({ accountId: orgId, plan: stored.plan, registeredAt: stored.at, email: stored.email });
        last = mark;
      }
      // Stryker disable next-line StringLiteral: log text
      log.info('plan interest listed', { count: interests.length });
      return next === undefined ? { interests } : { interests, next };
    },

    /** The operator's view of the funnel of `month` (`YYYY-MM`; the current one when none is named). */
    async funnel(adminKey: string | undefined, month?: string) {
      requireAdmin(adminKey);
      if (month !== undefined && !MONTH.test(month)) throw new AppError('invalid');
      return funnel.of(month);
    },

    /**
     * 「プランを見る」 was followed from `from`: counts it and names the page of this site it leads to: the
     * pricing section, in English when `lang` is exactly `en` (nothing of the request is part of the address).
     * `invalid`, and nothing counted, for any origin that is not one of PLANS_FROM.
     */
    async openPlans(from: unknown, lang?: unknown): Promise<string> {
      const known = PLANS_FROM.find((name) => name === from);
      if (known === undefined) throw new AppError('invalid');
      await funnel.count(`plans.${known}`);
      return config.publicBaseUrl + (lang === 'en' ? PRICING_PATH_EN : PRICING_PATH);
    },
  };
}

export type Interest = ReturnType<typeof createInterest>;
