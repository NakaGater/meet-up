/**
 * Notion as a meeting source: meeting-notes blocks in pages. The provider (what the flows of the
 * application ask), and the routes that are Notion's own: its webhook and the set-up of its subscriptions.
 */
import { hashKey, safeEqual } from '../../core/auth.js';
import { boardText, languageOf } from '../../core/language.js';
import { parseWebhook, verifySignature } from '../../core/notion.js';
import { DEFAULT_ORG_ID } from '../../core/org.js';
import { PLANS } from '../../core/plans.js';
import type { MeetingSourceProvider, NotionGateway, SourcedMeeting } from '../../core/ports.js';
import type { DetectedMeetingBlock } from '../../core/types.js';
import type { App, WebhookSetup } from '../app.js';
import {
  HANDSHAKE_WINDOW_SECONDS,
  MAX_CALLOUT_BLOCKS,
  SWEEP_LIMIT,
  WEBHOOK_FUTURE_SECONDS,
  WEBHOOK_KEYS,
  WEBHOOK_REPLAY_SECONDS,
  WEBHOOK_SEEN_PREFIX,
} from '../config.js';
import type { WebhookSubscription } from '../config.js';
import { AppError } from '../errors.js';
import { NO_USER } from '../meetings/kernel.js';
import type { SourceContext } from './index.js';
import { notionOf as gatewayOf, notionPages } from './notion-pages.js';
import type { NotionSource } from './notion-pages.js';

export function createNotionSource({ k, creation, accounts, metering, publicConnection }: SourceContext) {
  const { deps, config, meetings, clock, ids, log, nowMs, requireAdmin } = k;
  const notionOf = gatewayOf(deps.orgConnections);
  const pages = notionPages(deps.orgConnections);
  /**
   * A meeting of an account is read and written with the connection of whoever reads its page NOW
   * (`Accounts.readerOf`: a handover takes effect with the next call, for live and ended meetings alike;
   * `Meeting.connectionUserId` is who that was when the meeting was created, and never rewritten).
   */
  const notionOfMeeting = async (meeting: SourcedMeeting<NotionSource>): Promise<NotionGateway> =>
    // Stryker disable next-line ConditionalExpression: equivalent, the default org watches no page and schedules no deletion, so `readerOf` would answer the same (asking it would only cost two reads)
    notionOf(meeting.orgId, meeting.orgId === DEFAULT_ORG_ID ? meeting.connectionUserId : await accounts.readerOf(meeting, meeting.source.pageId));

  /**
   * The key a Notion block is bound to its board by. The default org's is `notion:<block>`, as before
   * there were orgs. Every other org's names the org and begins differently (`org:<org>:notion:<block>`):
   * the same block id in two orgs is two keys, no org can bind (or find a board by) a key of another, and
   * no key of the default org can read as one of these.
   */
  const notionSourceKey = (orgId: string, blockId: string): string =>
    orgId === DEFAULT_ORG_ID ? `notion:${blockId}` : `org:${orgId}:notion:${blockId}`;

  /**
   * What keeps one more board of account `orgId` from going live ('' = nothing): `org`, the account has as
   * many as it may (the lower of `AppConfig.maxLiveMeetingsPerOrg` and its plan's `liveMeetings`), or
   * `pool`, the accounts on a pooled plan (the free one) together have `AppConfig.maxLiveAccountMeetings`.
   * Like the pool of AI hours, that cap is the pooled plans' alone: the boards of an account that pays
   * neither count toward it nor are refused by it. The default org's boards count for neither.
   */
  async function fullFor(orgId: string): Promise<'' | 'org' | 'pool'> {
    const planOf = async (id: string) => PLANS[(await metering.planOf(id)).plan];
    const plan = await planOf(orgId);
    let own = 0;
    let pool = 0;
    for (const meetingId of await meetings.listLiveMeetingIds()) {
      const live = (await meetings.getMeeting(meetingId))?.orgId ?? DEFAULT_ORG_ID;
      if (live === orgId) own += 1;
      // (An account that pays asks for no other account's plan: the pool is not its business.)
      if (plan.pooled === true && live !== DEFAULT_ORG_ID && (await planOf(live)).pooled === true) pool += 1;
    }
    if (pool >= config.maxLiveAccountMeetings) return 'pool';
    const { liveMeetings = config.maxLiveMeetingsPerOrg } = plan;
    return own >= Math.min(liveMeetings, config.maxLiveMeetingsPerOrg) ? 'org' : '';
  }
  /** What the log says of a board that was not made. */
  const FULL = {
    org: 'too many live boards of the org: this meeting gets none for now',
    pool: 'too many live boards of the accounts on the free plan: this meeting gets none for now',
  };

  const provider: MeetingSourceProvider<NotionSource, DetectedMeetingBlock> = {
    type: 'notion',
    capabilities: { stableSpeakers: true, linkOnlyAtSource: false },
    // The longest time a block can stay worth tracking.
    deletedMarkSeconds: config.recentlyEndedWindowSeconds + config.lifecycle.maxDurationSeconds,
    sourceOf: ({ pageId, blockId }) => ({ type: 'notion', pageId, blockId }),
    titleOf: (block) => block.title,
    sourceKey: (orgId, source) => notionSourceKey(orgId, source.blockId),
    sourceKeys: (orgId, source) => [notionSourceKey(orgId, source.blockId)],
    async hasRoom(orgId) {
      // The default org is the deployment's own: it has no cap, as before there were orgs.
      if (orgId === DEFAULT_ORG_ID) return true;
      const full = await fullFor(orgId);
      if (full === '') return true;
      log.warn(FULL[full], { orgId });
      return false;
    },
    async postLink(orgId, userId, block, url) {
      const { pageId, blockId } = block;
      // A full-page meeting note is its own page: the link goes into it. Otherwise next to
      // the block, falling back to the top level of the page when the parent is unknown.
      const linkParentId = blockId === pageId ? blockId : block.parentId || pageId;
      // Nothing is said yet: the words are in the language of the meeting's title.
      return (await (await notionOf(orgId, userId)).postBoardLink(linkParentId, blockId, url, config.notionEmbedEnabled, languageOf(block.title))).slice(0, MAX_CALLOUT_BLOCKS);
    },
    // Notion refuses an OAuth connection this workspace-wide query: only the deployment's own workspace is asked.
    poll: async () => (await notionOf(DEFAULT_ORG_ID, NO_USER)).listRecentMeetingBlocks(SWEEP_LIMIT),
    resources: pages,
    fetchTranscript: async (meeting) => (await notionOfMeeting(meeting)).fetchTranscript(meeting.source.blockId),
    async writeLink(meeting, url) {
      // The language of what the board says by now; of the title, as when the link was posted, while it says nothing.
      const language = languageOf(boardText(meeting.summary, await meetings.listItems(meeting.id)) || meeting.title);
      await (await notionOfMeeting(meeting)).updateBoardLink(meeting.calloutBlockIds, url, config.notionEmbedEnabled, language);
      return meeting.calloutBlockIds;
    },
    removeLink: async (meeting) => (await notionOfMeeting(meeting)).removeBoardLink(meeting.calloutBlockIds),
    results: {
      enabled: config.notionResultsEnabled,
      placeOf: (meeting) => meeting.source.pageId !== '',
      write: async (meeting, blocks) => (await notionOfMeeting(meeting)).writeResults(meeting.source.pageId, meeting.resultBlockIds, blocks),
    },
  };

  /** The webhook subscription whose secret URL ends in `pathToken`, if any (compared by hash, in constant time). */
  async function subscriptionOf(pathToken: string): Promise<WebhookSubscription | undefined> {
    const hash = hashKey(pathToken);
    for (const subscription of webhookSubscriptions()) {
      const stored = await deps.config.get(WEBHOOK_KEYS[subscription].pathHash);
      if (stored !== undefined && safeEqual(hash, stored)) return subscription;
    }
    return undefined;
  }

  /** The subscriptions this deployment has: the public connection's only while that connection is configured. */
  const webhookSubscriptions = (): WebhookSubscription[] => (!publicConnection ? ['integration'] : ['integration', 'connection']);

  /** A NEW secret URL for the subscription, and the window for its one handshake (see `App.armWebhook`). */
  async function arm(subscription: WebhookSubscription): Promise<{ webhookUrl: string; armedUntil: string }> {
    const keys = WEBHOOK_KEYS[subscription];
    const pathToken = ids.randomId();
    const armedUntil = new Date(nowMs() + HANDSHAKE_WINDOW_SECONDS * 1000).toISOString();
    // The new path first: from here on the old URL is dead, whatever else fails.
    await deps.config.set(keys.pathHash, hashKey(pathToken));
    await deps.config.delete(keys.token);
    await deps.config.set(keys.armed, armedUntil, HANDSHAKE_WINDOW_SECONDS);
    // The path token is a secret: it is returned once, and never logged.
    // Stryker disable next-line StringLiteral: log text
    log.info('webhook url renewed, handshake armed', subscription === 'integration' ? { armedUntil } : { armedUntil, subscription });
    return { webhookUrl: `${config.apiBaseUrl || config.publicBaseUrl}/webhooks/notion/${pathToken}`, armedUntil };
  }

  /** What an admin needs to finish the set-up of a subscription (see `App.setupInfo`). */
  async function subscriptionInfo(subscription: WebhookSubscription): Promise<WebhookSetup> {
    const keys = WEBHOOK_KEYS[subscription];
    const verificationToken = await deps.config.get(keys.token);
    const webhookPathConfigured = (await deps.config.get(keys.pathHash)) !== undefined;
    const info = { webhookPathConfigured, verificationTokenStored: verificationToken !== undefined };
    return verificationToken === undefined ? info : { ...info, verificationToken };
  }

  const routes: Pick<App, 'handleWebhook' | 'detectPage' | 'ensureMeetingForBlock' | 'setupInfo' | 'armWebhook' | 'armConnectionWebhook'> = {
    async handleWebhook(pathToken, rawBody, signatureHeader) {
      // N4: the path is the first secret. Whoever does not know it learns nothing, not even that this is a webhook.
      const subscription = await subscriptionOf(pathToken);
      if (subscription === undefined) throw new AppError('not_found');
      const keys = WEBHOOK_KEYS[subscription];
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new AppError('invalid');
      }
      const action = parseWebhook(body);
      const now = nowMs();
      if (action.kind === 'verification') {
        // SEC-5: no trust on first use. A handshake counts only inside the window an admin opened,
        // and only once: the first one takes the (empty) slot, atomically; a second one is refused.
        const armedUntil = await deps.config.get(keys.armed);
        if (!(Date.parse(String(armedUntil)) > now) || !(await deps.config.setIfAbsent(keys.token, action.token))) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('webhook handshake refused: not armed, or already verified');
          throw new AppError('unauthorized');
        }
        await deps.config.delete(keys.armed);
        // Stryker disable next-line StringLiteral: log text
        log.info('webhook verification token stored');
        return action.kind;
      }
      const token = await deps.config.get(keys.token);
      if (token === undefined || !verifySignature(rawBody, signatureHeader, token)) throw new AppError('unauthorized');
      // Stryker disable next-line ConditionalExpression: equivalent, any other action has no timestamp and is therefore ignored by the age check below
      // Stryker disable next-line ConditionalExpression: the replacement `false` is equivalent (an ignored action has no timestamp, so its age is NaN and it is ignored below); the replacement `true` is killed by the webhook tests, but Stryker cannot disable one replacement only
      if (action.kind !== 'page_changed') return action.kind;
      // Replay protection: old events and events seen before are acknowledged and ignored.
      // N10a: nor is an event from the future accepted, which would otherwise stay replayable for as long as it is "young".
      const ageSeconds = (now - Date.parse(action.timestamp)) / 1000;
      if (!(ageSeconds <= WEBHOOK_REPLAY_SECONDS && ageSeconds >= -WEBHOOK_FUTURE_SECONDS)) return 'ignore';
      // Whose event: the account's that watches the page. Nobody's is ignored here, before anything is
      // stored for it or sent to Notion.
      const owner = subscription === 'integration' ? { orgId: DEFAULT_ORG_ID, userId: NO_USER } : await accounts.claimOf(action.pageId);
      if (owner === undefined) {
        // Stryker disable next-line StringLiteral: log text
        log.info('webhook event about a page that nobody watches ignored');
        return 'ignore';
      }
      const seenKey = WEBHOOK_SEEN_PREFIX + action.eventId;
      if (!(await deps.config.setIfAbsent(seenKey, clock.now(), WEBHOOK_REPLAY_SECONDS))) return 'ignore';
      try {
        await creation.ensureAll(provider, owner.orgId, owner.userId, await pages.find(owner.orgId, owner.userId, action.pageId, action.blockIds));
      } catch (error) {
        // Not processed: Notion's retry of this event must not be taken for a replay.
        await deps.config.delete(seenKey);
        throw error;
      }
      return action.kind;
    },

    detectPage: async (pageId, ...hints) => creation.ensureAll(provider, DEFAULT_ORG_ID, NO_USER, await pages.find(DEFAULT_ORG_ID, NO_USER, pageId, ...hints)),

    ensureMeetingForBlock: (block) => creation.ensure(provider, DEFAULT_ORG_ID, NO_USER, block),

    async setupInfo(adminKey) {
      requireAdmin(adminKey);
      const info = await subscriptionInfo('integration');
      // The public connection's subscription is shown only where there is one: elsewhere the answer is what it always was.
      return !publicConnection ? info : { ...info, connection: await subscriptionInfo('connection') };
    },

    async armWebhook(adminKey) {
      requireAdmin(adminKey);
      return arm('integration');
    },

    async armConnectionWebhook(adminKey) {
      requireAdmin(adminKey);
      if (!publicConnection) throw new AppError('not_found');
      return arm('connection');
    },
  };

  return { provider, pages, routes };
}
