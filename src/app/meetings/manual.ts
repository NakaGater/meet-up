/** Creating a meeting by hand: a push meeting (admin key or push token), or the board of a meeting in a named resource of a source (admin key). */
import { DEFAULT_ORG_ID } from '../../core/org.js';
import type { Detection, MeetingSourceProvider, WatchedResourceKind } from '../../core/ports.js';
import type { MeetingSource } from '../../core/types.js';
import type { App, CreatedMeeting } from '../app.js';
import { DELETED_SOURCE_PREFIX } from '../config.js';
import { AppError } from '../errors.js';
import type { PushTokens } from '../push-tokens.js';
import type { Creation } from './creation.js';
import { NO_USER } from './kernel.js';
import type { Kernel } from './kernel.js';

/** `provider`, `pages`: the source whose resource `input.notionPage` names. */
export function createManual<D extends Detection>(
  k: Kernel,
  pushTokens: Pick<PushTokens, 'pushTokenId' | 'usePushToken'>,
  creation: Pick<Creation, 'createMeeting' | 'createFor' | 'isWorthTracking'>,
  provider: MeetingSourceProvider<MeetingSource, D>,
  pages: WatchedResourceKind<MeetingSource, D>,
): Pick<App, 'createMeetingManually'> {
  const { meetings, defaultOrgConfig, isAdmin } = k;
  const { pushTokenId, usePushToken } = pushTokens;
  const { createMeeting, createFor, isWorthTracking } = creation;
  const keyOf = (found: D): string => provider.sourceKey(DEFAULT_ORG_ID, provider.sourceOf(found));

  return {
    async createMeetingManually(credential, input) {
      const title = (input.title ?? '').trim();
      if (!isAdmin(credential)) {
        // SEC-4: a push token creates push meetings, and nothing else.
        const tokenId = await pushTokenId(credential);
        if (tokenId === undefined) throw new AppError('unauthorized');
        if (input.notionPage !== undefined) throw new AppError('forbidden');
        await usePushToken(tokenId);
      }
      if (input.notionPage === undefined) {
        // A push meeting has no source key, so creation cannot lose a race.
        return (await createMeeting(DEFAULT_ORG_ID, NO_USER, { type: 'push' }, title)) as CreatedMeeting;
      }
      const pageId = pages.parse(input.notionPage);
      if (pageId === undefined) throw new AppError('invalid');
      const blocks = await pages.find(DEFAULT_ORG_ID, NO_USER, pageId);
      if (blocks.length === 0) throw new AppError('not_found');
      // Only what detection itself would pick up: in progress or ended recently, and without a board yet.
      const eligible: D[] = [];
      for (const block of blocks) {
        if (isWorthTracking(block) && (await meetings.findMeetingIdBySource(keyOf(block))) === undefined) eligible.push(block);
      }
      const block = eligible.find((b) => b.state === 'in_progress') ?? eligible[0];
      const created = block && (await createFor(provider, DEFAULT_ORG_ID, NO_USER, block, title || provider.titleOf(block)));
      // The key of an existing board is not recoverable (only its hash is stored): rotate it instead.
      if (!created) throw new AppError('conflict');
      // The admin wants a board for this block (again): detection may track it like any other from now on.
      // (A meeting was created, so there is a block.)
      await defaultOrgConfig.delete(DELETED_SOURCE_PREFIX + keyOf(block as D));
      return created;
    },
  };
}
