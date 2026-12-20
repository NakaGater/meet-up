/** The board as its key holders use it: reading it and its history, editing it, ending and deleting the meeting. */
import { applyHumanOp } from '../../core/board.js';
import type { SourceRegistry } from '../../core/ports.js';
import type { ApplyOutcome, BoardEvent } from '../../core/types.js';
import { toSnapshot } from '../../core/wire.js';
import type { App } from '../app.js';
import { DELETED_SOURCE_PREFIX, EVENTS_PAGE_BYTES, EVENTS_PAGE_SIZE, EVENTS_READ_CHUNK, RESULTS_RESYNC_SECONDS } from '../config.js';
import { displayName } from '../ws.js';
import { AI, boardOf, errorName } from './kernel.js';
import type { Kernel } from './kernel.js';
import type { Results } from './results.js';

export type OpOutcome = ApplyOutcome | { ok: true; summary: true };

/** Ops that change neither content nor structure: they are broadcast, but not part of the replay (N6). */
const LAYOUT_OPS: readonly string[] = ['move', 'unpin', 'react'];

export function createBoards(
  k: Kernel,
  sources: SourceRegistry,
  results: Pick<Results, 'writesResults' | 'resultsOwed'>,
  /** Whether the deployment takes payments (the snapshot says so). */
  paidPlans: boolean,
): Pick<App, 'getSnapshot' | 'getEvents' | 'applyOp' | 'clearHistory' | 'endMeeting' | 'deleteMeeting'> {
  const { config, meetings, connections, scheduler, clock, log, ref, orgConfig, flagsOf, drop, transact, quietly, authorize, authorizeOwner } = k;
  const { writesResults, resultsOwed } = results;

  return {
    async getSnapshot(meetingId, key) {
      const meeting = await authorize(meetingId, key);
      const snapshot = toSnapshot(meeting, await meetings.listItems(meetingId), flagsOf(meeting));
      return paidPlans ? { ...snapshot, paidPlans } : snapshot;
    },

    async getEvents(meetingId, key, after) {
      await authorize(meetingId, key);
      // N1: read in small chunks, so that neither the answer nor what is held in memory for it grows
      // beyond EVENTS_PAGE_BYTES plus one chunk (an event is at most MAX_EVENT_BYTES).
      const events: BoardEvent[] = [];
      let bytes = 0;
      let cursor = after;
      for (;;) {
        const chunk = await meetings.listEvents(meetingId, cursor, EVENTS_READ_CHUNK);
        for (const event of chunk) {
          const size = Buffer.byteLength(JSON.stringify(event));
          if (events.length >= EVENTS_PAGE_SIZE || (events.length > 0 && bytes + size > EVENTS_PAGE_BYTES)) return { events, more: true };
          events.push(event);
          bytes += size;
          cursor = event.revision;
        }
        if (chunk.length < EVENTS_READ_CHUNK) return { events, more: false };
      }
    },

    async applyOp(meetingId, key, editor, op) {
      await authorize(meetingId, key);
      const by = displayName(editor);
      /** The time this op made the results owed ('' = it did not): set by the attempt that is stored. */
      let resync: string | undefined;
      const { value: outcome, meeting } = await transact<OpOutcome>(meetingId, async (current) => {
        resync = '';
        const board = boardOf(current, await meetings.listItems(meetingId));
        const applied = applyHumanOp(board, op, { now: clock.now(), editor: by });
        const { summary, summaryLocked, itemCounter } = applied.state;
        const meetingChanged = applied.summaryChanged;
        // A refused op can still have purged old tombstones to make room (N1): that is stored, too.
        if (!meetingChanged && applied.changed.length === 0 && applied.purged.length === 0) return { value: applied.outcome };
        const replay = !LAYOUT_OPS.includes(op.op) || applied.purged.length > 0;
        // A change of an ended board is owed to the results on its page (where a card lies and who stamped it is not).
        const owes = replay && current.status === 'ended' && writesResults(current) && !resultsOwed(current);
        resync = owes ? clock.now() : '';
        return {
          value: applied.outcome,
          change: {
            set: { summary, summaryLocked, itemCounter, ...(owes ? { resultsPendingSince: resync } : {}) },
            items: applied.changed,
            removed: applied.purged,
            meetingChanged,
            // N6: where a card lies and who stamped it is not history (a purge is: replays must forget the item).
            replay,
            // The board stores a nameless editor as 'anonymous'; the replay event says the same.
            by: by || 'anonymous',
            human: true,
          },
        };
      });
      // An ended meeting has no tick chain: one is started for the owed results. Not at once: the changes
      // of the next moments go into the same write. (`tickSeq` makes it a duplicate of a tick that is pending.)
      if (resync) await scheduler.scheduleTick(meetingId, RESULTS_RESYNC_SECONDS, meeting.tickSeq);
      return { outcome };
    },

    async clearHistory(meetingId, key) {
      const meeting = await authorize(meetingId, key);
      const historyClearedAt = clock.now();
      // First the counter (which also tells the clients), then the rows: an event stored in between is
      // deleted with them and merely leaves the counter one too high.
      await transact(meetingId, async () => ({
        value: undefined,
        change: { set: { eventCount: 0, historyClearedAt }, items: [], meetingChanged: true, replay: false, by: AI },
      }));
      await meetings.deleteEvents(meetingId);
      // Stryker disable next-line StringLiteral: log text
      log.info('meeting history cleared', ref(meeting));
      return { historyClearedAt };
    },

    async endMeeting(meetingId, key) {
      await authorize(meetingId, key);
      const { meeting } = await transact(meetingId, async (current) => ({
        value: undefined,
        change: current.status === 'ended' || current.endRequested ? undefined : quietly({ endRequested: true }),
      }));
      // Wake the chain now. `tickSeq` makes this message a duplicate of the pending tick:
      // whichever arrives first does the final pass, the other one is dropped.
      if (meeting.status !== 'ended') await scheduler.scheduleTick(meetingId, 0, meeting.tickSeq);
    },

    async deleteMeeting(meetingId, credential) {
      const meeting = await authorizeOwner(meetingId, credential);
      if (!meeting) return;
      const connected = await connections.listConnections(meetingId);
      // The provider of the meeting's source: it knows the key the board was bound by when it was detected
      // (a push meeting has neither).
      const provider = sources.find(meeting.source);
      if (provider !== undefined) {
        // A source that is still running (or ended a moment ago) would be detected again and get a
        // new board. The tombstone outlives the longest time it can stay worth tracking; it
        // is written first, so that no detection can slip in between. It holds no meeting content.
        const sourceKey = provider.sourceKey(meeting.orgId, meeting.source);
        await orgConfig(meeting.orgId).set(DELETED_SOURCE_PREFIX + sourceKey, clock.now(), provider.deletedMarkSeconds);
      }
      // Third audit: the record goes first (nobody gets at the meeting any more); what one call cannot
      // remove in time is left to the sweep.
      await meetings.deleteMeeting(meetingId, config.deleteRowsPerCall);
      await drop(connected);
      if (meeting.calloutBlockIds.length > 0) {
        try {
          await sources.of(meeting.source).removeLink(meeting);
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('removing the board link failed', { ...ref(meeting), error: errorName(error) });
        }
      }
      // Stryker disable next-line StringLiteral: log text
      log.info('meeting deleted', ref(meeting));
    },
  };
}
