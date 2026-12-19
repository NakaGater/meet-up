/**
 * Slack huddles as a meeting source: the provider (what the flows of the application ask), and the
 * Events API route huddles are found by.
 */
import { DEFAULT_ORG_ID, OrgNotConnectedError } from '../../core/org.js';
import type { MeetingSourceProvider, SlackGateway } from '../../core/ports.js';
import { legacySlackSourceKey, parseSlackEvent, slackSourceKey, verifySlackSignature } from '../../core/slack.js';
import type { DetectedHuddle, Meeting, MeetingSource } from '../../core/types.js';
import type { App } from '../app.js';
import { SLACK_DELETED_SECONDS, SLACK_HUDDLE_TITLE, SLACK_SEEN_PREFIX, SLACK_SEEN_SECONDS } from '../config.js';
import { AppError } from '../errors.js';
import { NO_USER } from '../meetings/kernel.js';
import { displayName } from '../ws.js';
import type { SourceContext } from './index.js';

export type SlackSource = Extract<MeetingSource, { type: 'slack' }>;

export function createSlackSource({ k, creation }: SourceContext) {
  const { config, meetings, clock, log, defaultOrgConfig, nowMs, transact, quietly } = k;
  const { orgConnections } = k.deps;

  /** The workspace as one user of one org is connected to it (see `notionOf`). */
  async function slackOf(orgId: string, userId: string): Promise<SlackGateway> {
    const gateway = await orgConnections.slackFor(orgId, userId);
    if (gateway === undefined) throw new OrgNotConnectedError();
    return gateway;
  }
  const slackOfMeeting = (meeting: Pick<Meeting, 'orgId' | 'connectionUserId'>): Promise<SlackGateway> => slackOf(meeting.orgId, meeting.connectionUserId);

  /** Fourth audit, S7: whether one more huddle of the channel may get a board (see `AppConfig.maxLiveHuddles`). */
  async function hasRoomForHuddle(channelId: string): Promise<boolean> {
    let total = 0;
    let inChannel = 0;
    for (const meetingId of await meetings.listLiveMeetingIds()) {
      const source = (await meetings.getMeeting(meetingId))?.source;
      if (source?.type !== 'slack') continue;
      total += 1;
      if (source.channelId === channelId) inChannel += 1;
    }
    return total < config.maxLiveHuddles && inChannel < config.maxLiveHuddlesPerChannel;
  }

  const provider: MeetingSourceProvider<SlackSource, DetectedHuddle> = {
    type: 'slack',
    capabilities: { speakerLabels: 'resolved', linkPost: 'source-only' },
    // Fourth audit, S6: a huddle can run on for longer than any meeting, and each edit of its message would otherwise bring the board back.
    deletedMarkSeconds: SLACK_DELETED_SECONDS,
    sourceOf: ({ teamId, channelId, messageTs }) => ({ type: 'slack', teamId, channelId, messageTs }),
    titleOf: (huddle) => huddle.title || SLACK_HUDDLE_TITLE,
    sourceKey: (_orgId, source) => slackSourceKey(source),
    // The boards and deletion marks of the configured workspace's huddles were stored without the workspace
    // in their key before it became part of it: a huddle that has one of those is left alone all the same.
    // (Only this workspace's events get here. Once others do, the old key must be asked for it alone: a
    // channel and timestamp of another workspace would otherwise be taken for its huddle.)
    sourceKeys: (_orgId, source) => [slackSourceKey(source), legacySlackSourceKey(source)],
    async hasRoom(_orgId, { channelId }) {
      if (await hasRoomForHuddle(channelId)) return true;
      // A later event of the huddle (every edit of its message is one) gets it its board once there is room.
      // Stryker disable next-line StringLiteral: log text
      log.warn('too many live huddle boards: this huddle gets none for now', { channelId });
      return false;
    },
    // The link goes into the huddle thread, as a reply (its timestamp is what is remembered of it).
    postLink: async (orgId, userId, huddle, url) => [await (await slackOf(orgId, userId)).postBoardLink(huddle, url)],
    /** Speakers of a Slack transcript are display names people chose for themselves: they go through `displayName`, so that nobody speaks as "AI" (N7, R3). */
    async fetchTranscript(meeting) {
      const { source } = meeting;
      const { transcriptFileId, threadSearchedTs: searchedTs } = meeting;
      const huddle = await (await slackOfMeeting(meeting)).fetchHuddle(source, { transcriptFileId, searchedTs });
      // Fourth audit, S1: the first transcript file Slack names for the huddle is the one, for good. It is
      // stored before any of its lines; lines of any other file are not this huddle's transcript.
      let pinned = transcriptFileId;
      if (huddle.transcriptFileId !== transcriptFileId || huddle.searchedTs !== searchedTs) {
        const { meeting: after } = await transact(
          meeting.id,
          async (current) => ({
            value: undefined,
            change: quietly({ transcriptFileId: current.transcriptFileId || huddle.transcriptFileId, threadSearchedTs: huddle.searchedTs }),
          }),
          'ai',
        );
        pinned = after.transcriptFileId;
      }
      const segments = huddle.transcriptFileId === pinned ? huddle.segments : [];
      return { state: huddle.state, title: huddle.title, segments: segments.map((segment) => ({ ...segment, speaker: displayName(segment.speaker) })) };
    },
    /** Rewrites the reply, or (a huddle whose link was never posted) posts it. */
    async writeLink(meeting, url) {
      const { source, calloutBlockIds } = meeting;
      const [replyTs] = calloutBlockIds;
      const slack = await slackOfMeeting(meeting);
      if (replyTs === undefined) return [await slack.postBoardLink(source, url)];
      await slack.updateBoardLink(source.channelId, replyTs, url);
      return calloutBlockIds;
    },
    removeLink: async (meeting) => (await slackOfMeeting(meeting)).removeBoardLink(meeting.source.channelId, meeting.calloutBlockIds[0] as string),
  };

  const routes: Pick<App, 'handleSlackEvent'> = {
    async handleSlackEvent(rawBody, timestampHeader, signatureHeader) {
      const { slackSigningSecret, slackTeamId, slackAppId } = config;
      // Off unless configured completely: without the signing secret, or without the workspace and the app
      // whose events count (there is no "any workspace"), this is not an endpoint.
      if (slackSigningSecret === '' || slackTeamId === '' || slackAppId === '') throw new AppError('not_found');
      // Whoever cannot sign causes no work: nothing is parsed, read, stored or sent before this holds.
      if (!verifySlackSignature(rawBody, timestampHeader, signatureHeader, slackSigningSecret, nowMs())) throw new AppError('unauthorized');
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new AppError('invalid');
      }
      const action = parseSlackEvent(body);
      if (action.kind === 'challenge') return { challenge: action.challenge };
      if (action.kind === 'ignore') return { result: 'ignore' };
      const { huddle } = action;
      // Our app in somebody else's workspace, or another app that knows the secret: not ours to act on.
      if (huddle.teamId !== slackTeamId || action.appId !== slackAppId) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('slack event of another workspace or app ignored');
        return { result: 'ignore' };
      }
      // Slack delivers an event again when the answer took too long: one delivery is acted on once.
      const seenKey = SLACK_SEEN_PREFIX + action.eventId;
      if (!(await defaultOrgConfig.setIfAbsent(seenKey, clock.now(), SLACK_SEEN_SECONDS))) return { result: 'ignore' };
      try {
        await creation.ensure(provider, DEFAULT_ORG_ID, NO_USER, huddle);
      } catch (error) {
        // Not processed: Slack's retry of this delivery must not be taken for a duplicate.
        await defaultOrgConfig.delete(seenKey);
        throw error;
      }
      return { result: 'huddle' };
    },
  };

  return { provider, routes };
}
