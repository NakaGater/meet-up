/**
 * Transcript bookkeeping: diffing a source transcript against stored segments
 * and deciding when to summarize / end a meeting. Pure functions.
 */
import type { SourceTranscript, TranscriptSegment } from './types.js';

/** Latest stored version (highest seq) of each sourceId. */
function latestBySource(stored: TranscriptSegment[]): Map<string, TranscriptSegment> {
  const latest = new Map<string, TranscriptSegment>();
  for (const segment of [...stored].sort((a, b) => a.seq - b.seq)) {
    latest.set(segment.sourceId, segment);
  }
  return latest;
}

/** Seconds from ISO time `from` to ISO time `to` (NaN when either is unparseable). */
function secondsBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 1000;
}

/**
 * Diffs the source transcript against the stored segments and returns the
 * segments to store (new or changed), with `seq = lastSeq+1..` in source order.
 *
 * A source segment is new/changed when the latest stored segment (highest seq)
 * with the same sourceId does not have identical text and speaker.
 *
 * Decisions where the brief is silent:
 *  - "Empty text" means empty after trimming whitespace; such segments are ignored.
 *    Text of kept segments is stored verbatim (not trimmed).
 *  - When the same sourceId appears more than once in one source fetch, each
 *    occurrence is compared against the previous occurrence, so exact repeats
 *    are emitted only once and the last differing occurrence wins.
 */
export function diffTranscript(
  stored: TranscriptSegment[],
  source: SourceTranscript['segments'],
  lastSeq: number,
): TranscriptSegment[] {
  const latest = latestBySource(stored);
  const result: TranscriptSegment[] = [];
  let seq = lastSeq;
  for (const { sourceId, speaker, text } of source) {
    const known = latest.get(sourceId);
    if (text.trim() === '' || (known?.text === text && known.speaker === speaker)) continue;
    seq += 1;
    const segment = { seq, sourceId, speaker, text };
    latest.set(sourceId, segment);
    result.push(segment);
  }
  return result;
}

/** Latest version of each sourceId only, ordered by seq. */
export function currentSegments(stored: TranscriptSegment[]): TranscriptSegment[] {
  return [...latestBySource(stored).values()].sort((a, b) => a.seq - b.seq);
}

export interface SummarizePolicy {
  minChars: number;
  maxWaitSeconds: number;
}

/**
 * Whether a summarization run is due. `pendingChars` is the total text length of
 * the pending segments (current segments with seq > summarizedSeq).
 *
 *  - nothing pending (pendingChars <= 0) -> false, even on the final pass
 *  - final pass -> true
 *  - pendingChars >= minChars -> true
 *  - otherwise true once `maxWaitSeconds` elapsed since `lastSummarizedAt`,
 *    or since `createdAt` when never summarized (`lastSummarizedAt === ''`).
 *
 * Unparseable timestamps never satisfy the wait rule.
 */
export function shouldSummarize(
  args: { pendingChars: number; final: boolean; now: string; lastSummarizedAt: string; createdAt: string },
  policy: SummarizePolicy,
): boolean {
  if (args.pendingChars <= 0) return false;
  if (args.final || args.pendingChars >= policy.minChars) return true;
  return secondsBetween(args.lastSummarizedAt || args.createdAt, args.now) >= policy.maxWaitSeconds;
}

export interface LifecyclePolicy {
  maxDurationSeconds: number;
  idleTimeoutSeconds: number;
}

/**
 * 'end' if the source ended, or now-createdAt >= maxDuration, or
 * now-lastTranscriptAt >= idleTimeout; else 'continue'.
 *
 * Decision: when no transcript was ever seen (`lastTranscriptAt === ''`) idle
 * time is measured from `createdAt`, so a meeting that never produces a
 * transcript still ends after the idle timeout. Unparseable timestamps never
 * trigger a time-based end.
 */
export function lifecycleDecision(
  args: { sourceState: 'in_progress' | 'ended'; now: string; createdAt: string; lastTranscriptAt: string },
  policy: LifecyclePolicy,
): 'continue' | 'end' {
  const ended =
    args.sourceState === 'ended' ||
    secondsBetween(args.createdAt, args.now) >= policy.maxDurationSeconds ||
    secondsBetween(args.lastTranscriptAt || args.createdAt, args.now) >= policy.idleTimeoutSeconds;
  return ended ? 'end' : 'continue';
}
