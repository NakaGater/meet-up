/**
 * The tick: one step of a meeting's tick chain. It settles what the meeting owes its source (link,
 * results), reads the source's transcript through the meeting's provider, has the summarizer digest it,
 * and ends the meeting when its time has come.
 */
import { applyAiResult } from '../../core/board.js';
import type { Accounts } from '../accounts.js';
import type { App } from '../app.js';
import type { SourceRegistry } from '../../core/ports.js';
import {
  currentSegments,
  lifecycleDecision,
  shouldSummarize,
  summarizeRetryDue,
  takeBatch,
  tickClaim,
  takeContext,
} from '../../core/transcript.js';
import type { LifecycleArgs } from '../../core/transcript.js';
import type { AiResult, Meeting, SourceTranscript, TranscriptSegment } from '../../core/types.js';
import { AI_LOCK_MS, MAX_FINAL_SUMMARIZE_CALLS, MAX_SEGMENT_TEXT, MAX_SPEAKER, MAX_TITLE } from '../config.js';
import type { Metering } from '../metering.js';
import { AI, boardOf, errorName } from './kernel.js';
import type { Kernel } from './kernel.js';
import type { Links } from './links.js';
import type { Results } from './results.js';
import type { Transcripts } from './transcript.js';
import type { Usage } from './usage.js';

export function createTicks(
  k: Kernel,
  sources: SourceRegistry,
  parts: { usage: Usage; links: Links; results: Results; transcripts: Transcripts; metering: Metering; accounts: Pick<Accounts, 'suspended'> },
): Pick<App, 'tick'> {
  const { config, meetings, scheduler, summarizer, clock, log, ref, nowMs, tryTransact, transact, UNCHANGED, quietly } = k;
  const { metering, accounts } = parts;
  const { isMetered, settleLimit, admit, metered } = parts.usage;
  const { linkOwed, settleLink } = parts.links;
  const { writesResults, resultsOwed, settleResults } = parts.results;
  const { recordTranscript } = parts.transcripts;

  /** The tail of the already summarized transcript that the summarizer gets as context. */
  const contextOf = (summarized: TranscriptSegment[]): TranscriptSegment[] => takeContext(summarized, config.contextChars);

  /** An AI result that changes nothing. */
  // Stryker disable next-line ObjectLiteral: equivalent, applyAiResult reads a missing `ops` as no ops
  const NO_OPS: AiResult = { ops: [] };

  function logSkipped(meeting: Meeting, skipped: Array<{ index: number; reason: string }>): void {
    for (const skip of skipped) {
      // Stryker disable next-line StringLiteral: log text
      log.info('AI op skipped', { ...ref(meeting), index: skip.index, reason: skip.reason });
    }
  }

  const hasBudget = (meeting: Meeting): boolean => meeting.llmCalls < config.maxLlmCallsPerMeeting;

  /**
   * Counts one LLM call against the meeting's budget BEFORE it is made (second audit, N2). Returns the
   * meeting afterwards, or undefined when no call may be made: the budget is used up, or `wanted`
   * says the call has become pointless. Rejects (`busy`) when the reservation could not be stored.
   */
  async function reserveCall(meetingId: string, wanted: (current: Meeting) => boolean): Promise<Meeting | undefined> {
    const { value, meeting } = await transact<true | undefined>(
      meetingId,
      async (current) => (hasBudget(current) && wanted(current) ? { value: true, change: quietly({ llmCalls: current.llmCalls + 1 }) } : UNCHANGED),
      'ai',
    );
    return value ? meeting : undefined;
  }

  /** Takes the AI apply lease (N2): from now on, and for AI_LOCK_MS at most, people's writes wait. */
  async function takeLease(meetingId: string): Promise<void> {
    const aiLockUntil = (): string => new Date(nowMs() + AI_LOCK_MS).toISOString();
    await transact(meetingId, async () => ({ value: undefined, change: quietly({ aiLockUntil: aiLockUntil() }) }), 'ai');
  }

  /**
   * One summarizer call for `batch` (the oldest pending segments), folded into the board.
   * Returns the meeting afterwards, or undefined when the batch was not digested.
   *
   * A failed call is counted (`summarizeFailures`, `lastSummarizeAttemptAt`) so that the
   * caller backs off; after `maxSummarizeFailures` consecutive failures the batch is
   * skipped for good, so that one indigestible stretch of transcript cannot freeze the board.
   *
   * Decision: when the batch has meanwhile been digested by someone else (two ticks
   * overlapping despite the lease), no call is made; when that happens during the call, its
   * outcome is discarded, so the same transcript is never applied to the board twice.
   *
   * Every call, whatever its outcome, counts against the meeting's LLM budget (`llmCalls`): it is
   * reserved before the call (`reserveCall`). The result is stored under the AI apply lease.
   */
  async function summarizeBatch(
    meeting: Meeting,
    segments: TranscriptSegment[],
    batch: TranscriptSegment[],
    final: boolean,
  ): Promise<Meeting | undefined> {
    const meetingId = meeting.id;
    const fromSeq = Math.min(...batch.map((s) => s.seq));
    const toSeq = Math.max(...batch.map((s) => s.seq));
    if (!(await reserveCall(meetingId, (current) => current.summarizedSeq < toSeq))) return undefined;
    let result: AiResult;
    try {
      result = await summarizer.summarize({
        meetingTitle: meeting.title,
        summary: meeting.summary,
        nextUp: meeting.nextUp,
        items: await meetings.listItems(meetingId),
        contextSegments: contextOf(segments.filter((s) => s.seq <= meeting.summarizedSeq)),
        newSegments: batch,
        final,
      });
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.error('summarizer failed', { ...ref(meeting), error: errorName(error) });
      const { value: skipped } = await transact<boolean | undefined>(
        meetingId,
        async (current) => {
          if (current.summarizedSeq >= toSeq) return UNCHANGED;
          const failures = current.summarizeFailures + 1;
          const skip = failures >= config.maxSummarizeFailures;
          const now = clock.now();
          // Metering: a call that failed is counted like one whose result was stored (a failure somebody induces is not free).
          const set: Partial<Meeting> = { ...(isMetered(current) ? metered(current, now) : {}), summarizeFailures: skip ? 0 : failures, lastSummarizeAttemptAt: now };
          if (skip) set.summarizedSeq = toSeq;
          return { value: skip, change: quietly(set) };
        },
        'ai',
      );
      // Stryker disable next-line StringLiteral: log text
      if (skipped) log.error('transcript skipped after repeated summarizer failures', { ...ref(meeting), fromSeq, toSeq });
      return undefined;
    }
    await takeLease(meetingId);
    const { meeting: after } = await transact(
      meetingId,
      async (current) => {
        if (current.summarizedSeq >= toSeq) return { value: undefined, change: quietly({ aiLockUntil: '' }) };
        const now = clock.now();
        const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), result, { now });
        logSkipped(meeting, applied.skipped);
        return {
          value: undefined,
          change: {
            set: {
              // Metering: the time this result counts is stored with the result, in one commit (see core/plans.ts).
              ...(isMetered(current) ? metered(current, now) : {}),
              summary: applied.state.summary,
              nextUp: applied.state.nextUp,
              itemCounter: applied.state.itemCounter,
              summarizedSeq: toSeq,
              lastSummarizedAt: now,
              summarizeFailures: 0,
              aiLockUntil: '',
            },
            items: applied.changed,
            removed: applied.purged,
            meetingChanged: applied.summaryChanged || applied.nextUpChanged,
            by: AI,
          },
        };
      },
      'ai',
    );
    return after;
  }

  /**
   * The closing call of a final pass that has no transcript left to digest: the model
   * sees the board once more with `final: true` (and no new transcript), so that it can
   * close the topics and write the final summary. A failure only costs these last
   * touches: it is logged and the meeting ends with the board as it is.
   */
  async function closingResult(meeting: Meeting, segments: TranscriptSegment[]): Promise<AiResult> {
    try {
      return await summarizer.summarize({
        meetingTitle: meeting.title,
        summary: meeting.summary,
        nextUp: meeting.nextUp,
        items: await meetings.listItems(meeting.id),
        contextSegments: contextOf(segments),
        newSegments: [],
        final: true,
      });
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.error('closing summarizer call failed', { ...ref(meeting), error: errorName(error) });
      return NO_OPS;
    }
  }

  /**
   * Takes the lease for tick `seq`. Returns the meeting afterwards, or undefined when
   * the message must be dropped (duplicate/stale, unknown or ended meeting).
   */
  async function claimTick(meetingId: string, seq: number): Promise<Meeting | undefined> {
    const claimed = await tryTransact<boolean | undefined>(
      meetingId,
      async (current) => {
        const now = clock.now();
        const { tickSeq, tickClaimedAt } = current;
        const claim = tickClaim({ seq, tickSeq, tickClaimedAt, now }, config.tickLeaseSeconds);
        // (S3: an ended meeting has ticks only for as long as it owes its link or its results.)
        if ((current.status === 'ended' && !linkOwed(current) && !resultsOwed(current)) || claim === 'drop') return UNCHANGED;
        return { value: true, change: quietly({ tickSeq: seq + 1, tickClaimedAt: now }) };
      },
      'ai',
    );
    return claimed?.value ? claimed.meeting : undefined;
  }

  /** What a tick does for an ended meeting: the results it owes its page. Returns whether another tick is needed. */
  async function settleEnded(meetingId: string): Promise<boolean> {
    await settleResults(meetingId);
    const after = await meetings.getMeeting(meetingId);
    return after !== undefined && (linkOwed(after) || resultsOwed(after));
  }

  /** The work of one claimed tick. Returns whether the meeting needs another tick. */
  async function runTick(claimed: Meeting): Promise<boolean> {
    let meeting = claimed;
    const meetingId = meeting.id;

    // Fourth audit, S3 / S4: first the link, if one is owed. After the end of the meeting it is all a tick is for.
    await settleLink(meetingId);
    if (meeting.status === 'ended') return settleEnded(meetingId);

    // Stryker disable next-line StringLiteral: equivalent, lifecycleDecision only tests sourceState for 'ended' and 'in_progress'
    let sourceState: LifecycleArgs['sourceState'] = 'unknown';
    let stored = 0;
    const provider = sources.find(meeting.source);
    if (provider !== undefined) {
      let source: SourceTranscript | undefined;
      try {
        source = await provider.fetchTranscript(meeting);
      } catch (error) {
        // Carry on with what is stored, so that a permanently unreadable source still times out.
        // Stryker disable next-line StringLiteral: log text
        log.warn('fetching the transcript failed', { ...ref(meeting), error: errorName(error) });
      }
      if (source) {
        sourceState = source.state;
        // Whatever the source sends, a stored segment is never larger than a pushed one may be.
        const bounded = source.segments.map(({ sourceId, speaker, text }) => ({
          sourceId,
          speaker: speaker.slice(0, MAX_SPEAKER),
          text: text.slice(0, MAX_SEGMENT_TEXT),
        }));
        // S2: where speakers are names looked up at read time, only the text of a line says whether it changed.
        ({ meeting, stored } = await recordTranscript(meetingId, bounded, source.title.slice(0, MAX_TITLE), 'ai', sourceState, provider.capabilities.stableSpeakers));
      }
    }

    // Metering. A meeting its creation did not get to count is counted now; and whatever the meeting
    // record says was used is added to the totals (a tick that died between storing a result and adding
    // its time left that behind; adding again what is added already changes nothing).
    const usesPlan = isMetered(meeting);
    if (usesPlan) {
      if (meeting.planOrdinal === 0) meeting = await admit(meeting);
      await metering.sync(meeting);
    }
    /** Whether the AI may be called now: for a metered meeting, asked afresh before every call. */
    const allowed = async (): Promise<boolean> => {
      // An account whose deletion is scheduled gets no AI (and no usage) any more.
      if (usesPlan && (await accounts.suspended(meeting.orgId))) return false;
      if (usesPlan) meeting = await settleLimit(meeting);
      return !meeting.usageLimited;
    };

    const now = clock.now();
    const { createdAt, lastTranscriptAt, lastSummarizedAt, sourceEndedAt } = meeting;
    const segments = currentSegments(await meetings.listSegments(meetingId));
    const hasTranscript = segments.length > 0;
    const foundNewSegments = stored > 0;
    const decision = lifecycleDecision(
      { sourceState, now, createdAt, lastTranscriptAt, sourceEndedAt, hasTranscript, foundNewSegments },
      config.lifecycle,
    );
    const final = meeting.endRequested || decision === 'end';
    // Whether the whole transcript is on the board already (decided before this tick digests more).
    const digested = hasTranscript && segments.every((s) => s.seq <= meeting.summarizedSeq);

    // One batch per tick keeps a tick short; the final pass drains what is left (within limits).
    const maxCalls = final ? MAX_FINAL_SUMMARIZE_CALLS : 1;
    for (let call = 0; call < maxCalls; call += 1) {
      const pending = segments.filter((s) => s.seq > meeting.summarizedSeq);
      const pendingChars = pending.reduce((sum, s) => sum + s.text.length, 0);
      const { summarizeFailures: failures, lastSummarizeAttemptAt: lastAttemptAt } = meeting;
      const due =
        shouldSummarize({ pendingChars, final, now, lastSummarizedAt, createdAt }, config.summarize) &&
        // The final pass is the last chance: it does not wait for the backoff.
        (final || summarizeRetryDue({ failures, lastAttemptAt, now }, config.summarize));
      // SEC-1: once the meeting's LLM budget is used up the AI stops; everything else keeps working.
      // S4: nor is the model called for a board nobody can open yet (its link was never posted).
      const unposted = meeting.linkPendingSince !== '' && meeting.calloutBlockIds.length === 0;
      if (!due || !hasBudget(meeting) || unposted) break;
      // Metering: at the limit of its account's plan the AI stops, like at the end of the budget; the
      // meeting stays open, people go on editing and the transcript goes on being stored.
      if (!(await allowed())) break;
      const batch = takeBatch(pending, config.maxCharsPerSummarize);
      const after = await summarizeBatch(meeting, segments, batch, final && batch.length === pending.length);
      // A failure never blocks the end of the meeting; what is left stays unsummarized.
      if (!after) break;
      meeting = after;
      if (usesPlan) {
        // The time just stored goes into the totals at once, and a limit it reached shows on the board at once.
        await metering.sync(meeting);
        meeting = await settleLimit(meeting);
      }
    }

    // A meeting that gets no AI keeps no chain of its own going: the sweep sends it a tick whenever its
    // chain has been silent for long enough (`recoverChains`), which stores what was said, ends it when
    // its source ended, and takes the chain up again once the AI is allowed.
    if (!final) return !meeting.usageLimited;
    // Nothing was left to digest on this final pass: the model still gets one call to close the board
    // (reserved like every call; none for a meeting that ended meanwhile or has no budget left).
    const reserved = digested && (await allowed()) ? await reserveCall(meetingId, (current) => current.status !== 'ended') : undefined;
    const closing = reserved ? await closingResult(reserved, segments) : NO_OPS;
    await takeLease(meetingId);
    await transact(
      meetingId,
      async (current) => {
        if (current.status === 'ended') return { value: undefined, change: quietly({ aiLockUntil: '' }) };
        // The closing changes and the end reach the clients as one patch.
        const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), closing, { now });
        logSkipped(meeting, applied.skipped);
        const { summary, nextUp, itemCounter } = applied.state;
        return {
          value: undefined,
          change: {
            // The results are owed to the page from the very commit that ends the meeting.
            set: { summary, nextUp, itemCounter, status: 'ended', endedAt: now, aiLockUntil: '', resultsPendingSince: writesResults(current) ? now : '' },
            items: applied.changed,
            removed: applied.purged,
            meetingChanged: true,
            by: AI,
          },
        };
      },
      'ai',
    );
    // (S3: the chain goes on while the ended meeting still owes a link that people hold, or its results.)
    return settleEnded(meetingId);
  }

  return {
    async tick(meetingId, seq) {
      const claimed = await claimTick(meetingId, seq);
      if (!claimed) return;
      let again = true;
      try {
        again = await runTick(claimed);
      } catch (error) {
        // Never let a failing tick break the chain: the successor tries again.
        // Stryker disable next-line StringLiteral: log text
        log.error('tick failed', { ...ref(claimed), seq, error: errorName(error) });
      }
      if (again) await scheduler.scheduleTick(meetingId, config.pollIntervalSeconds, claimed.tickSeq);
    },
  };
}
