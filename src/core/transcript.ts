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
 * With `speakerCounts` false only the text is compared (fourth audit, S2: the speaker of a Slack line
 * is a display name looked up at read time, which may read differently from one read to the next
 * without anything having been said; such a line keeps the speaker it was first stored with).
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
  speakerCounts = true,
): TranscriptSegment[] {
  const latest = latestBySource(stored);
  const result: TranscriptSegment[] = [];
  let seq = lastSeq;
  for (const { sourceId, speaker, text } of source) {
    const known = latest.get(sourceId);
    if (text.trim() === '' || (known?.text === text && (!speakerCounts || known.speaker === speaker))) continue;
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

/**
 * What to do with a tick message carrying `seq` for a meeting whose next
 * expected tick is `tickSeq` (see `Meeting.tickSeq`):
 *
 *  - 'claim':   `seq === tickSeq`. The expected tick; the caller commits
 *               `tickSeq + 1` and `tickClaimedAt = now` before working.
 *  - 'reclaim': `seq === tickSeq - 1` and the lease of that tick ran out
 *               (`now - tickClaimedAt >= leaseSeconds`): the queue redelivered a
 *               tick whose first attempt crashed or timed out. The caller
 *               renews `tickClaimedAt` and keeps `tickSeq`.
 *  - 'drop':    anything else is a duplicate or stale message; acting on it
 *               would run two ticks at once or fork the tick chain.
 *
 * An unparseable `tickClaimedAt` never allows a reclaim.
 */
export function tickClaim(
  args: { seq: number; tickSeq: number; tickClaimedAt: string; now: string },
  leaseSeconds: number,
): 'claim' | 'reclaim' | 'drop' {
  if (args.seq === args.tickSeq) return 'claim';
  const leaseOver = secondsBetween(args.tickClaimedAt, args.now) >= leaseSeconds;
  return args.seq === args.tickSeq - 1 && leaseOver ? 'reclaim' : 'drop';
}

/**
 * Repair of a tick chain whose pending message got lost (e.g. it ended up in the
 * dead-letter queue): the sequence number of the tick message to send again, or
 * undefined while the chain looks alive.
 *
 * A chain is stale when its last sign of life, the latest claim (`tickClaimedAt`,
 * or `createdAt` while no tick was ever claimed), is at least `staleSeconds` old.
 * The number returned is one that `tickClaim` accepts for a dead chain only:
 *
 *  - never claimed -> `tickSeq`: the very first tick got lost.
 *  - otherwise -> `tickSeq - 1`: the latest claimed tick is run again as a
 *    redelivery. `tickClaim` takes it once that tick's lease ran out and drops it
 *    while the tick may still be running, so a repair can never run next to a
 *    live tick; and when the chain was alive after all, the repair and the
 *    chain's own message collapse into one like any duplicate.
 *
 * Unparseable timestamps never look stale.
 */
export function chainRecovery(
  args: { tickSeq: number; tickClaimedAt: string; createdAt: string; now: string },
  staleSeconds: number,
): number | undefined {
  const stale = secondsBetween(args.tickClaimedAt || args.createdAt, args.now) >= staleSeconds;
  if (!stale) return undefined;
  return args.tickClaimedAt === '' ? args.tickSeq : args.tickSeq - 1;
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
 *    (the closing call of a final pass without pending transcript is the
 *    caller's business: there is no batch to digest)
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

/** Longest wait between two summarizer attempts, however often it failed. */
export const MAX_SUMMARIZE_BACKOFF_SECONDS = 600;

/**
 * Whether the summarizer may be called again after `failures` consecutive
 * failed calls, the last one at `lastAttemptAt`: not before
 * `min(maxWaitSeconds * 2^failures, 600)` seconds have passed.
 * Always true without failures. An unparseable time never allows a retry
 * (the caller's final pass ignores the backoff, so nothing can hang on it).
 */
export function summarizeRetryDue(
  args: { failures: number; lastAttemptAt: string; now: string },
  policy: Pick<SummarizePolicy, 'maxWaitSeconds'>,
): boolean {
  if (args.failures <= 0) return true;
  const backoff = Math.min(policy.maxWaitSeconds * 2 ** args.failures, MAX_SUMMARIZE_BACKOFF_SECONDS);
  return secondsBetween(args.lastAttemptAt, args.now) >= backoff;
}

/**
 * The oldest pending segments to hand to one summarizer call: as many as fit in
 * `maxChars` of text, but always at least one (an over-long segment goes alone).
 * `pending` must be ordered by seq.
 */
export function takeBatch(pending: TranscriptSegment[], maxChars: number): TranscriptSegment[] {
  let size = 0;
  let count = 0;
  for (const segment of pending) {
    size += segment.text.length;
    if (count > 0 && size > maxChars) break;
    count += 1;
  }
  return pending.slice(0, count);
}

export interface LifecyclePolicy {
  /** Hard cap on a meeting's length, whatever the source says. */
  maxDurationSeconds: number;
  /** Ends a meeting without transcript changes for this long (not while the source reports recording). */
  idleTimeoutSeconds: number;
  /** After the source ended: how long the transcript must have been quiet before the meeting ends. */
  settleSeconds: number;
  /** After the source ended: latest end, even if no transcript ever showed up. */
  endGraceSeconds: number;
}

export interface LifecycleArgs {
  /**
   * What the source reported on this tick. 'unknown' = it could not be read, or
   * there is no source to ask (push meetings).
   */
  sourceState: 'in_progress' | 'ended' | 'unknown';
  now: string;
  createdAt: string;
  lastTranscriptAt: string;
  /** Since when the source has been 'ended' ('' = not ended). */
  sourceEndedAt: string;
  /** Whether any transcript segment is stored. */
  hasTranscript: boolean;
  /** Whether this tick stored new or changed segments. */
  foundNewSegments: boolean;
}

/**
 * Whether a live meeting goes on or gets its final pass now. In order:
 *
 *  1. `now - createdAt >= maxDurationSeconds` -> 'end'.
 *  2. Draining (`sourceEndedAt !== ''`): the source ended, but its transcript may
 *     only show up (or keep growing) afterwards. 'end' once
 *     `now - sourceEndedAt >= endGraceSeconds`, or once the transcript has
 *     settled: the source was read as 'ended' on this tick, a transcript is
 *     stored, this tick found nothing new and
 *     `now - sourceEndedAt >= settleSeconds`. Otherwise 'continue'.
 *  3. Source reports 'in_progress' -> 'continue' (no idle timeout while the
 *     source says it is recording: silence is not the end of a meeting).
 *  4. Otherwise (push meetings, unreadable source): 'end' once
 *     `now - lastTranscriptAt >= idleTimeoutSeconds`, measured from `createdAt`
 *     when no transcript was ever seen (`lastTranscriptAt === ''`).
 *
 * Unparseable timestamps never trigger a time-based end.
 */
export function lifecycleDecision(args: LifecycleArgs, policy: LifecyclePolicy): 'continue' | 'end' {
  if (secondsBetween(args.createdAt, args.now) >= policy.maxDurationSeconds) return 'end';
  if (args.sourceEndedAt !== '') {
    const endedFor = secondsBetween(args.sourceEndedAt, args.now);
    const settled =
      args.sourceState === 'ended' && args.hasTranscript && !args.foundNewSegments && endedFor >= policy.settleSeconds;
    return settled || endedFor >= policy.endGraceSeconds ? 'end' : 'continue';
  }
  if (args.sourceState === 'in_progress') return 'continue';
  const idleFor = secondsBetween(args.lastTranscriptAt || args.createdAt, args.now);
  return idleFor >= policy.idleTimeoutSeconds ? 'end' : 'continue';
}

/**
 * The context handed to the summarizer along with a batch: the newest of the already summarized
 * segments (given oldest first) whose texts together are at most `maxChars` characters long. Whole
 * segments only, in their original order; a segment that does not fit ends the selection, so the
 * result is always a gapless tail. `maxChars <= 0` yields nothing.
 */
export function takeContext(summarized: TranscriptSegment[], maxChars: number): TranscriptSegment[] {
  let chars = 0;
  let from = summarized.length;
  while (from > 0) {
    chars += (summarized[from - 1] as TranscriptSegment).text.length;
    if (chars > maxChars) break;
    from -= 1;
  }
  return summarized.slice(from);
}
