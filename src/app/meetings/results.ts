/**
 * Results at the source (core/results.ts): the results section of an ended meeting, written back by the
 * provider of its source where that provider can (`SourceCapabilities.resultsWriteBack`).
 */
import type { MeetingSourceProvider, SourceRegistry } from '../../core/ports.js';
import { resultsBlocks } from '../../core/results.js';
import type { Meeting } from '../../core/types.js';
import { PLANS_GO_PATH, RESULTS_RETRY_SECONDS } from '../config.js';
import { errorName } from './kernel.js';
import type { Kernel } from './kernel.js';

type ResultsWriter = NonNullable<MeetingSourceProvider['results']>;

export function createResults(k: Kernel, sources: SourceRegistry) {
  const { meetings, log, ref, secondsSince, tryTransact, quietly } = k;

  /** How the results of the meeting's source are written back; undefined for a source that takes none. */
  const writerOf = (meeting: Meeting): ResultsWriter | undefined => sources.find(meeting.source)?.results;
  /**
   * `writesResults`: whether the meeting is one whose results are written to its source at all (its
   * provider writes results, the switch is on, and the meeting has a place for them).
   * `owedWriter`: how to write them, when the tick still has them to write: they became owed less than
   * RESULTS_RETRY_SECONDS ago (never, when nothing is owed: see `secondsSince`), and the switch is on.
   */
  const writesResults = (meeting: Meeting): boolean => {
    const writer = writerOf(meeting);
    return writer !== undefined && writer.enabled && writer.placeOf(meeting);
  };
  const owedWriter = (meeting: Meeting): ResultsWriter | undefined => {
    const writer = writerOf(meeting);
    return writer?.enabled && secondsSince(meeting.resultsPendingSince) < RESULTS_RETRY_SECONDS ? writer : undefined;
  };
  const resultsOwed = (meeting: Meeting): boolean => owedWriter(meeting) !== undefined;

  /**
   * Writes the results section of an ended meeting to its source, in place of the one written
   * before, if it is owed. A failure changes nothing and fails nothing: it is logged (no content), the
   * section stays owed and a later tick tries again. What was written is remembered whatever happened
   * meanwhile (the next write deletes exactly these blocks); the section stops being owed only when the
   * board is still the one that was written, so a change made during the write is written by the next tick.
   */
  async function settleResults(meetingId: string): Promise<void> {
    const meeting = await meetings.getMeeting(meetingId);
    if (!meeting) return;
    const writer = owedWriter(meeting);
    if (!writer) return;
    const blocks = resultsBlocks(meeting, await meetings.listItems(meetingId), `${k.config.publicBaseUrl}${PLANS_GO_PATH}?from=notion`);
    let resultBlockIds: string[];
    try {
      resultBlockIds = await writer.write(meeting, blocks);
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('writing the results to the page failed', { ...ref(meeting), error: errorName(error) });
      return;
    }
    await tryTransact(
      meetingId,
      async (current) => ({
        value: undefined,
        change: quietly({ resultBlockIds, resultsPendingSince: current.revision === meeting.revision ? '' : current.resultsPendingSince }),
      }),
      'ai',
    );
  }

  return { writesResults, resultsOwed, settleResults };
}

export type Results = ReturnType<typeof createResults>;
