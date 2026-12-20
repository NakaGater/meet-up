/**
 * How a meeting comes to be: the one function that creates it, and detection, which decides whether
 * something a source provider found gets one. Nothing here knows which provider it is.
 */
import { hashKey } from '../../core/auth.js';
import type { Detection, MeetingSourceProvider } from '../../core/ports.js';
import type { Meeting, MeetingSource } from '../../core/types.js';
import { DELETED_SOURCE_PREFIX, MAX_TITLE } from '../config.js';
import type { CreatedMeeting } from '../app.js';
import { errorName } from './kernel.js';
import type { Kernel } from './kernel.js';
import type { Links } from './links.js';
import type { Usage } from './usage.js';

/** Where a new meeting's board link goes: the source it is bound to. Absent for a meeting without a source. */
interface LinkTarget {
  /** The key the board is bound to its source by: a source that is bound already gets no second board. */
  sourceKey: string;
  /** `SourceCapabilities.linkOnlyAtSource`: the link is owed from the start, until it is posted. */
  owedUntilPosted: boolean;
  /** Posts the board link where the participants of the source will find it, and returns what it posted it as (kept for rewriting / removing it later). */
  post(url: string): Promise<string[]>;
}

export function createCreation(k: Kernel, usage: Usage, links: Pick<Links, 'confirmLink'>) {
  const { config, meetings, scheduler, clock, ids, log, ref, orgConfig, boardUrl } = k;
  const { isMetered, admit } = usage;
  const { confirmLink } = links;

  async function createMeeting(
    orgId: string,
    connectionUserId: string,
    source: MeetingSource,
    title: string,
    target?: LinkTarget,
  ): Promise<CreatedMeeting | undefined> {
    const meetingId = ids.randomId();
    const key = ids.randomId();
    const now = clock.now();
    const meeting: Meeting = {
      id: meetingId,
      orgId,
      connectionUserId,
      title: title.slice(0, MAX_TITLE),
      status: 'live',
      source,
      editKeyHash: hashKey(key),
      summary: '',
      summaryLocked: false,
      nextUp: '',
      llmCalls: 0,
      calloutBlockIds: [],
      revision: 0,
      writeCount: 0,
      summarizedSeq: 0,
      lastSeq: 0,
      itemCounter: 0,
      createdAt: now,
      updatedAt: now,
      lastTranscriptAt: now,
      lastSummarizedAt: '',
      endedAt: '',
      tickSeq: 0,
      tickClaimedAt: '',
      endRequested: false,
      summarizeFailures: 0,
      lastSummarizeAttemptAt: '',
      sourceEndedAt: '',
      aiLockUntil: '',
      opWindowStart: '',
      opWindowCount: 0,
      eventCount: 0,
      historyClearedAt: '',
      // Fourth audit, S4: nobody is handed the link of a huddle's board but the huddle thread. Until it
      // is posted there it is owed, and the tick posts it should this call not get that far.
      linkPendingSince: target?.owedUntilPosted ? now : '',
      // This call is the first writer of the link (see `confirmLink`).
      rotatedAt: target ? now : '',
      transcriptFileId: '',
      threadSearchedTs: '',
      resultBlockIds: [],
      resultsPendingSince: '',
      planOrdinal: 0,
      usage: {},
      meteredAt: '',
      usageLimited: false,
      usageStop: '',
      usageWarning: '',
    };
    if (!(await meetings.createMeeting(meeting, target?.sourceKey))) return undefined;
    const created: CreatedMeeting = { meetingId, url: boardUrl(meetingId, key) };
    // Metering: the meeting is counted against its account's month, and beyond the plan's limit its board
    // says so from the start (it is still created: the link in the page leads to the explanation).
    // Before the tick chain starts, so that the two never count at once; should it fail, the first tick counts.
    if (isMetered(meeting)) {
      try {
        await admit(meeting);
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('counting the meeting failed, the first tick counts it', { ...ref(meeting), error: errorName(error) });
      }
    }
    // The start of the meeting's one tick chain. S4: before the link is posted, so that the chain runs
    // whatever becomes of that call (and of this function while it waits for it).
    await scheduler.scheduleTick(meetingId, 0, meeting.tickSeq);
    if (target) {
      try {
        // Remembered so that the link can be rewritten on rotation and removed on deletion.
        // (Posting the first link is no rotation: once it is done, the key can be rotated at once.)
        await confirmLink(meetingId, now, meeting.editKeyHash, await target.post(created.url), { rotatedAt: '' });
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('posting the board link failed', { ...ref(meeting), error: errorName(error) });
      }
    }
    return created;
  }

  function isWorthTracking(found: Detection): boolean {
    if (found.state === 'in_progress') return true;
    const endedForMs = Date.parse(clock.now()) - Date.parse(found.lastActivityAt);
    return found.state === 'ended' && endedForMs <= config.recentlyEndedWindowSeconds * 1000;
  }

  /** Creates the meeting of something `provider` found, bound to its source; the link is posted with the connection of user `userId` of org `orgId`. */
  function createFor<D extends Detection>(provider: MeetingSourceProvider<MeetingSource, D>, orgId: string, userId: string, found: D, title: string): Promise<CreatedMeeting | undefined> {
    const source = provider.sourceOf(found);
    return createMeeting(orgId, userId, source, title, {
      sourceKey: provider.sourceKey(orgId, source),
      owedUntilPosted: provider.capabilities.linkOnlyAtSource,
      post: (url) => provider.postLink(orgId, userId, found, url),
    });
  }

  /**
   * The meeting of something `provider` found for org `orgId` with the connection of its user `userId`
   * (the meeting is read and written with it from then on), unless the source has, or had, one, is not
   * worth one, or there is no room for one more. Returns the created meeting, or undefined.
   */
  async function ensure<D extends Detection>(provider: MeetingSourceProvider<MeetingSource, D>, orgId: string, userId: string, found: D): Promise<CreatedMeeting | undefined> {
    if (!isWorthTracking(found)) return undefined;
    const source = provider.sourceOf(found);
    for (const sourceKey of provider.sourceKeys(orgId, source)) {
      // (For the key a new board is bound to, this only saves a write: createMeeting refuses a bound source.)
      if ((await meetings.findMeetingIdBySource(sourceKey)) !== undefined) return undefined;
      // The board of this block / huddle was deleted: detection leaves it alone (only an admin brings a block's back).
      if ((await orgConfig(orgId).get(DELETED_SOURCE_PREFIX + sourceKey)) !== undefined) return undefined;
    }
    // Nothing is sent to the source. A later event or sweep gets the meeting its board once there is room.
    if (!(await provider.hasRoom(orgId, source))) return undefined;
    return createFor(provider, orgId, userId, found, provider.titleOf(found));
  }

  async function ensureAll<D extends Detection>(provider: MeetingSourceProvider<MeetingSource, D>, orgId: string, userId: string, found: D[]): Promise<CreatedMeeting[]> {
    const created: CreatedMeeting[] = [];
    for (const one of found) {
      const meeting = await ensure(provider, orgId, userId, one);
      if (meeting) created.push(meeting);
    }
    return created;
  }

  return { createMeeting, createFor, isWorthTracking, ensure, ensureAll };
}

export type Creation = ReturnType<typeof createCreation>;
