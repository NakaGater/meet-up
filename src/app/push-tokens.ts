/** Push tokens (SEC-4): the revocable credentials of the extension, which create push meetings and nothing else. */
import { hashKey, safeEqual } from '../core/auth.js';
import type { App, PushTokenInfo } from './app.js';
import {
  ID_FORMAT,
  MAX_MEETINGS_PER_TOKEN_PER_DAY,
  MAX_PUSH_TOKENS,
  MAX_TOKEN_LABEL,
  PUSH_COUNT_PREFIX,
  PUSH_COUNT_TTL_SECONDS,
  PUSH_TOKEN_PREFIX,
  PUSH_USAGE_PREFIX,
} from './config.js';
import { AppError } from './errors.js';
import type { Kernel } from './meetings/kernel.js';

interface PushTokenRecord {
  hash: string;
  label: string;
  createdAt: string;
}

export function createPushTokens(k: Kernel) {
  const { clock, ids, log, defaultOrgConfig, requireAdmin } = k;

  /** Id of the push token that `credential` is, if it is one. A token reads `<id>.<secret>`. */
  async function pushTokenId(credential: string | undefined): Promise<string | undefined> {
    if (credential === undefined) return undefined;
    const id = credential.split('.')[0] as string;
    const raw = ID_FORMAT.test(id) ? await defaultOrgConfig.get(PUSH_TOKEN_PREFIX + id) : undefined;
    if (raw === undefined) return undefined;
    return safeEqual(hashKey(credential), (JSON.parse(raw) as PushTokenRecord).hash) ? id : undefined;
  }

  /**
   * Counts one meeting against the token's quota for the current UTC day (`rate_limited` when used up).
   * Second audit, N10b: count-then-check on an atomic counter (`pushcount:<id>:<day>`, which expires by
   * itself), so simultaneous uses cannot slip under the quota. Decision: counter and last-use time
   * live in their own entries, never in the token's, so that a use racing with the token's deletion
   * cannot write the revoked token back.
   */
  async function usePushToken(id: string): Promise<void> {
    const now = clock.now();
    const count = await defaultOrgConfig.increment(`${PUSH_COUNT_PREFIX}${id}:${now.slice(0, 10)}`, PUSH_COUNT_TTL_SECONDS);
    if (count > MAX_MEETINGS_PER_TOKEN_PER_DAY) throw new AppError('rate_limited');
    await defaultOrgConfig.set(PUSH_USAGE_PREFIX + id, now);
  }

  /**
   * When a push token was last used, from its `pushuse:` entry ('' = never). Before the second audit
   * the entry was a JSON record `{day, count, lastUsedAt}`; such an entry is still understood.
   */
  function lastUseOf(entry: string | undefined): string {
    if (entry === undefined) return '';
    return entry.startsWith('{') ? String((JSON.parse(entry) as { lastUsedAt?: unknown }).lastUsedAt) : entry;
  }

  const routes: Pick<App, 'createPushToken' | 'listPushTokens' | 'deletePushToken'> = {
    async createPushToken(adminKey, label) {
      requireAdmin(adminKey);
      if ((await defaultOrgConfig.list(PUSH_TOKEN_PREFIX)).length >= MAX_PUSH_TOKENS) throw new AppError(
        'full',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'too many push tokens',
      );
      const id = ids.randomId();
      const token = `${id}.${ids.randomId()}`;
      const record: PushTokenRecord = { hash: hashKey(token), label: label.trim().slice(0, MAX_TOKEN_LABEL), createdAt: clock.now() };
      await defaultOrgConfig.set(PUSH_TOKEN_PREFIX + id, JSON.stringify(record));
      // Stryker disable next-line StringLiteral: log text
      log.info('push token created', { id });
      return { id, token };
    },

    async listPushTokens(adminKey) {
      requireAdmin(adminKey);
      const tokens: PushTokenInfo[] = [];
      for (const { key, value } of await defaultOrgConfig.list(PUSH_TOKEN_PREFIX)) {
        const id = key.slice(PUSH_TOKEN_PREFIX.length);
        const { label, createdAt } = JSON.parse(value) as PushTokenRecord;
        tokens.push({ id, label, createdAt, lastUsedAt: lastUseOf(await defaultOrgConfig.get(PUSH_USAGE_PREFIX + id)) });
      }
      return { tokens: tokens.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) };
    },

    async deletePushToken(adminKey, id) {
      requireAdmin(adminKey);
      if (!ID_FORMAT.test(id)) return;
      await defaultOrgConfig.delete(PUSH_TOKEN_PREFIX + id);
      await defaultOrgConfig.delete(PUSH_USAGE_PREFIX + id);
      // Stryker disable next-line StringLiteral: log text
      log.info('push token deleted', { id });
    },
  };

  return { pushTokenId, usePushToken, routes };
}

export type PushTokens = ReturnType<typeof createPushTokens>;
