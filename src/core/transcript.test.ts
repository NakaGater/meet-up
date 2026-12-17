import { describe, expect, it } from 'vitest';
import {
  currentSegments,
  diffTranscript,
  lifecycleDecision,
  MAX_SUMMARIZE_BACKOFF_SECONDS,
  shouldSummarize,
  summarizeRetryDue,
  takeBatch,
  takeContext,
  tickClaim,
  chainRecovery,
} from './transcript.js';
import type { LifecycleArgs } from './transcript.js';
import type { TranscriptSegment } from './types.js';

const seg = (seq: number, sourceId: string, text: string, speaker = '') => ({ seq, sourceId, speaker, text });
const src = (sourceId: string, text: string, speaker = '') => ({ sourceId, speaker, text });

describe('diffTranscript', () => {
  it('assigns consecutive seqs after lastSeq to new segments in source order', () => {
    expect(diffTranscript([], [src('a', 'hello', '田中'), src('b', 'world')], 7)).toEqual([
      seg(8, 'a', 'hello', '田中'),
      seg(9, 'b', 'world'),
    ]);
  });

  it('returns nothing when the source matches what is stored', () => {
    const stored = [seg(1, 'a', 'hello', '田中'), seg(2, 'b', 'world')];
    expect(diffTranscript(stored, [src('a', 'hello', '田中'), src('b', 'world')], 2)).toEqual([]);
  });

  it('re-emits a segment whose text changed', () => {
    expect(diffTranscript([seg(1, 'a', 'helo')], [src('a', 'hello')], 1)).toEqual([seg(2, 'a', 'hello')]);
  });

  it('re-emits a segment whose speaker changed', () => {
    expect(diffTranscript([seg(1, 'a', 'hello', 'A')], [src('a', 'hello', 'B')], 1)).toEqual([
      seg(2, 'a', 'hello', 'B'),
    ]);
  });

  it('S2: with the speaker left out of the comparison, only a changed text makes a segment new; a new segment still carries its speaker', () => {
    const stored = [seg(1, 'a', 'hello', 'A')];
    expect(diffTranscript(stored, [src('a', 'hello', 'B')], 1, false)).toEqual([]);
    expect(diffTranscript(stored, [src('a', 'hello!', 'B'), src('b', 'new', 'B')], 1, false)).toEqual([seg(2, 'a', 'hello!', 'B'), seg(3, 'b', 'new', 'B')]);
    expect(diffTranscript(stored, [src('a', 'hello', 'B')], 1, true)).toEqual([seg(2, 'a', 'hello', 'B')]);
  });

  it('compares against the stored version with the highest seq, regardless of storage order', () => {
    const stored = [seg(5, 'a', 'new'), seg(1, 'a', 'old')];
    expect(diffTranscript(stored, [src('a', 'new')], 5)).toEqual([]);
    expect(diffTranscript(stored, [src('a', 'old')], 5)).toEqual([seg(6, 'a', 'old')]);
  });

  it('ignores empty and whitespace-only source segments without consuming a seq', () => {
    expect(diffTranscript([], [src('a', ''), src('b', ' \n\t'), src('c', 'x')], 0)).toEqual([seg(1, 'c', 'x')]);
  });

  it('ignores a segment that became empty in the source', () => {
    expect(diffTranscript([seg(1, 'a', 'hello')], [src('a', '')], 1)).toEqual([]);
  });

  it('keeps the text of stored segments verbatim', () => {
    expect(diffTranscript([], [src('a', ' padded ')], 0)).toEqual([seg(1, 'a', ' padded ')]);
  });

  it('emits exact repeats of a sourceId within one fetch only once', () => {
    expect(diffTranscript([], [src('a', 'x'), src('a', 'x')], 0)).toEqual([seg(1, 'a', 'x')]);
  });

  it('emits each differing occurrence of a repeated sourceId', () => {
    expect(diffTranscript([], [src('a', 'x'), src('a', 'y')], 0)).toEqual([seg(1, 'a', 'x'), seg(2, 'a', 'y')]);
  });

  it('does not modify its inputs', () => {
    const stored = [seg(2, 'a', 'x'), seg(1, 'a', 'w')];
    diffTranscript(stored, [src('a', 'y')], 2);
    expect(stored).toEqual([seg(2, 'a', 'x'), seg(1, 'a', 'w')]);
  });
});

describe('currentSegments', () => {
  it('returns only the latest version of each sourceId ordered by seq', () => {
    const stored = [seg(4, 'a', 'a2'), seg(2, 'b', 'b1'), seg(1, 'a', 'a1'), seg(3, 'c', 'c1')];
    expect(currentSegments(stored)).toEqual([seg(2, 'b', 'b1'), seg(3, 'c', 'c1'), seg(4, 'a', 'a2')]);
  });

  it('returns an empty list for an empty store', () => {
    expect(currentSegments([])).toEqual([]);
  });
});

describe('shouldSummarize', () => {
  const policy = { minChars: 400, maxWaitSeconds: 45 };
  const base = {
    pendingChars: 100,
    final: false,
    now: '2026-01-01T00:10:00.000Z',
    lastSummarizedAt: '2026-01-01T00:09:50.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('is false when little is pending and the last run was recent', () => {
    expect(shouldSummarize(base, policy)).toBe(false);
  });

  it('is true on the final pass when anything is pending', () => {
    expect(shouldSummarize({ ...base, pendingChars: 1, final: true }, policy)).toBe(true);
  });

  it('is false when nothing is pending, even on the final pass or after a long wait', () => {
    expect(shouldSummarize({ ...base, pendingChars: 0, final: true }, policy)).toBe(false);
    expect(shouldSummarize({ ...base, pendingChars: 0, lastSummarizedAt: '' }, policy)).toBe(false);
    expect(shouldSummarize({ ...base, pendingChars: 0 }, { minChars: 0, maxWaitSeconds: 45 })).toBe(false);
  });

  it('is true once pending text reaches minChars', () => {
    expect(shouldSummarize({ ...base, pendingChars: 399 }, policy)).toBe(false);
    expect(shouldSummarize({ ...base, pendingChars: 400 }, policy)).toBe(true);
  });

  it('is true once maxWaitSeconds elapsed since the last summarization', () => {
    expect(shouldSummarize({ ...base, lastSummarizedAt: '2026-01-01T00:09:15.001Z' }, policy)).toBe(false);
    expect(shouldSummarize({ ...base, lastSummarizedAt: '2026-01-01T00:09:15.000Z' }, policy)).toBe(true);
  });

  it('measures the wait from createdAt when never summarized', () => {
    expect(shouldSummarize({ ...base, lastSummarizedAt: '', createdAt: '2026-01-01T00:09:30.000Z' }, policy)).toBe(
      false,
    );
    expect(shouldSummarize({ ...base, lastSummarizedAt: '', createdAt: '2026-01-01T00:09:15.000Z' }, policy)).toBe(
      true,
    );
  });

  it('ignores createdAt once a summarization happened', () => {
    expect(shouldSummarize({ ...base, createdAt: '2025-01-01T00:00:00.000Z' }, policy)).toBe(false);
  });

  it('never fires the wait rule on unparseable timestamps', () => {
    expect(shouldSummarize({ ...base, now: 'garbage' }, policy)).toBe(false);
  });
});

describe('tickClaim', () => {
  const base = { seq: 7, tickSeq: 7, tickClaimedAt: '2026-01-01T00:00:00.000Z', now: '2026-01-01T00:00:10.000Z' };

  it('claims the expected tick, whatever the lease says', () => {
    expect(tickClaim(base, 150)).toBe('claim');
    expect(tickClaim({ ...base, now: '2026-01-01T01:00:00.000Z' }, 150)).toBe('claim');
    expect(tickClaim({ ...base, seq: 0, tickSeq: 0, tickClaimedAt: '' }, 150)).toBe('claim');
  });

  it('drops a duplicate of the tick that holds the lease', () => {
    expect(tickClaim({ ...base, seq: 6 }, 150)).toBe('drop');
    expect(tickClaim({ ...base, seq: 6, now: '2026-01-01T00:02:29.999Z' }, 150)).toBe('drop');
  });

  it('reclaims a redelivered tick exactly when its lease ran out', () => {
    expect(tickClaim({ ...base, seq: 6, now: '2026-01-01T00:02:30.000Z' }, 150)).toBe('reclaim');
    expect(tickClaim({ ...base, seq: 6 }, 10)).toBe('reclaim');
  });

  it('drops older and future ticks even after the lease ran out', () => {
    const late = { ...base, now: '2026-01-01T01:00:00.000Z' };
    expect(tickClaim({ ...late, seq: 5 }, 150)).toBe('drop');
    expect(tickClaim({ ...late, seq: 8 }, 150)).toBe('drop');
    expect(tickClaim({ ...late, seq: 0 }, 150)).toBe('drop');
  });

  it('never reclaims on unparseable timestamps', () => {
    expect(tickClaim({ ...base, seq: 6, tickClaimedAt: '' }, 150)).toBe('drop');
  });
});

describe('chainRecovery', () => {
  const T = '2026-01-01T00:00:00.000Z';
  const later = (seconds: number): string => new Date(Date.parse(T) + seconds * 1000).toISOString();

  it('leaves a chain alone whose latest tick was claimed recently', () => {
    const args = { tickSeq: 7, tickClaimedAt: T, createdAt: '2025-12-31T00:00:00.000Z' };
    expect(chainRecovery({ ...args, now: later(0) }, 300)).toBeUndefined();
    expect(chainRecovery({ ...args, now: later(299.999) }, 300)).toBeUndefined();
  });

  it('runs the latest claimed tick again once the chain has been silent for the stale time', () => {
    const args = { tickSeq: 7, tickClaimedAt: T, createdAt: '2025-12-31T00:00:00.000Z' };
    expect(chainRecovery({ ...args, now: later(300) }, 300)).toBe(6);
    expect(chainRecovery({ ...args, now: later(10) }, 10)).toBe(6);
    expect(chainRecovery({ ...args, tickSeq: 1, now: later(86400) }, 300)).toBe(0);
  });

  it('sends the first tick again for a meeting that was never ticked, measured from its creation', () => {
    const args = { tickSeq: 0, tickClaimedAt: '', createdAt: T };
    expect(chainRecovery({ ...args, now: later(299) }, 300)).toBeUndefined();
    expect(chainRecovery({ ...args, now: later(300) }, 300)).toBe(0);
  });

  it('proposes only ticks that the claim rule accepts for a dead chain', () => {
    const claimed = { tickSeq: 4, tickClaimedAt: T, createdAt: T, now: later(300) };
    expect(tickClaim({ ...claimed, seq: chainRecovery(claimed, 300) as number }, 150)).toBe('reclaim');
    const fresh = { tickSeq: 0, tickClaimedAt: '', createdAt: T, now: later(300) };
    expect(tickClaim({ ...fresh, seq: chainRecovery(fresh, 300) as number }, 150)).toBe('claim');
  });

  it('never takes a chain with unparseable timestamps for stale', () => {
    expect(chainRecovery({ tickSeq: 3, tickClaimedAt: 'soon', createdAt: T, now: later(9999) }, 300)).toBeUndefined();
    expect(chainRecovery({ tickSeq: 0, tickClaimedAt: '', createdAt: '', now: later(9999) }, 300)).toBeUndefined();
  });
});

describe('summarizeRetryDue', () => {
  const policy = { maxWaitSeconds: 45 };
  const at = (seconds: number): string => new Date(Date.parse('2026-01-01T00:00:00.000Z') + seconds * 1000).toISOString();
  const due = (failures: number, elapsedSeconds: number): boolean =>
    summarizeRetryDue({ failures, lastAttemptAt: at(0), now: at(elapsedSeconds) }, policy);

  it('allows a call right away when nothing failed', () => {
    expect(due(0, 0)).toBe(true);
    expect(summarizeRetryDue({ failures: 0, lastAttemptAt: '', now: at(0) }, policy)).toBe(true);
  });

  it('doubles the wait with every consecutive failure', () => {
    expect(due(1, 89.999)).toBe(false);
    expect(due(1, 90)).toBe(true);
    expect(due(2, 179.999)).toBe(false);
    expect(due(2, 180)).toBe(true);
  });

  it('never waits longer than ten minutes', () => {
    expect(due(4, 599.999)).toBe(false);
    expect(due(4, 600)).toBe(true);
    expect(due(30, 600)).toBe(true);
  });

  it('does not retry on unparseable timestamps', () => {
    expect(summarizeRetryDue({ failures: 1, lastAttemptAt: 'garbage', now: at(9999) }, policy)).toBe(false);
  });
});

describe('takeBatch', () => {
  const segment = (seq: number, length: number): TranscriptSegment => ({
    seq,
    sourceId: `s${seq}`,
    speaker: '',
    text: 'x'.repeat(length),
  });
  const seqs = (batch: TranscriptSegment[]): number[] => batch.map((s) => s.seq);

  it('takes everything that fits', () => {
    const pending = [segment(1, 4), segment(2, 6)];
    expect(takeBatch(pending, 10)).toEqual(pending);
    expect(takeBatch([], 10)).toEqual([]);
  });

  it('takes the oldest segments up to the character limit', () => {
    const pending = [segment(1, 4), segment(2, 6), segment(3, 1), segment(4, 1)];
    expect(seqs(takeBatch(pending, 10))).toEqual([1, 2]);
    expect(seqs(takeBatch(pending, 9))).toEqual([1]);
    expect(seqs(takeBatch(pending, 11))).toEqual([1, 2, 3]);
  });

  it('always takes at least one segment', () => {
    expect(seqs(takeBatch([segment(1, 50), segment(2, 1)], 10))).toEqual([1]);
    expect(seqs(takeBatch([segment(1, 50), segment(2, 1)], 0))).toEqual([1]);
  });
});

describe('lifecycleDecision', () => {
  const policy = { maxDurationSeconds: 3600, idleTimeoutSeconds: 600, settleSeconds: 60, endGraceSeconds: 900 };
  const base: LifecycleArgs = {
    sourceState: 'unknown',
    now: '2026-01-01T00:30:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastTranscriptAt: '2026-01-01T00:29:00.000Z',
    sourceEndedAt: '',
    hasTranscript: true,
    foundNewSegments: false,
  };

  it('continues within duration and not idle', () => {
    expect(lifecycleDecision(base, policy)).toBe('continue');
    expect(lifecycleDecision({ ...base, sourceState: 'in_progress' }, policy)).toBe('continue');
  });

  it('ends exactly when the maximum duration is reached, even while the source records', () => {
    const active: LifecycleArgs = { ...base, sourceState: 'in_progress', lastTranscriptAt: '2026-01-01T00:59:59.000Z' };
    expect(lifecycleDecision({ ...active, now: '2026-01-01T00:59:59.999Z' }, policy)).toBe('continue');
    expect(lifecycleDecision({ ...active, now: '2026-01-01T01:00:00.000Z' }, policy)).toBe('end');
  });

  it('ends at the maximum duration while draining', () => {
    const draining = { ...base, sourceEndedAt: '2026-01-01T00:59:59.000Z', now: '2026-01-01T01:00:00.000Z' };
    expect(lifecycleDecision(draining, policy)).toBe('end');
  });

  describe('without a readable source state', () => {
    it('ends exactly when the idle timeout is reached', () => {
      expect(lifecycleDecision({ ...base, lastTranscriptAt: '2026-01-01T00:20:00.001Z' }, policy)).toBe('continue');
      expect(lifecycleDecision({ ...base, lastTranscriptAt: '2026-01-01T00:20:00.000Z' }, policy)).toBe('end');
    });

    it('measures idle time from createdAt when no transcript was ever seen', () => {
      expect(lifecycleDecision({ ...base, lastTranscriptAt: '' }, policy)).toBe('end');
      expect(lifecycleDecision({ ...base, lastTranscriptAt: '', now: '2026-01-01T00:09:59.000Z' }, policy)).toBe(
        'continue',
      );
    });

    it('continues on unparseable timestamps', () => {
      expect(lifecycleDecision({ ...base, now: 'garbage' }, policy)).toBe('continue');
    });
  });

  it('never ends for idleness while the source says it is recording', () => {
    const silent: LifecycleArgs = { ...base, sourceState: 'in_progress', lastTranscriptAt: '2026-01-01T00:00:00.000Z' };
    expect(lifecycleDecision(silent, policy)).toBe('continue');
    expect(lifecycleDecision({ ...silent, sourceState: 'ended' }, policy)).toBe('end');
  });

  describe('draining after the source ended', () => {
    const draining: LifecycleArgs = {
      ...base,
      sourceState: 'ended',
      sourceEndedAt: '2026-01-01T00:29:00.000Z',
      // Long idle: the idle rule must not apply while draining.
      lastTranscriptAt: '2026-01-01T00:10:00.000Z',
    };

    it('ends once the transcript has been quiet for the settle time', () => {
      expect(lifecycleDecision({ ...draining, now: '2026-01-01T00:29:59.999Z' }, policy)).toBe('continue');
      expect(lifecycleDecision({ ...draining, now: '2026-01-01T00:30:00.000Z' }, policy)).toBe('end');
    });

    it('keeps draining while new segments still arrive', () => {
      expect(lifecycleDecision({ ...draining, foundNewSegments: true }, policy)).toBe('continue');
    });

    it('keeps draining while no transcript has shown up at all', () => {
      expect(lifecycleDecision({ ...draining, hasTranscript: false }, policy)).toBe('continue');
    });

    it('keeps draining while the source cannot be read or records again', () => {
      expect(lifecycleDecision({ ...draining, sourceState: 'unknown' }, policy)).toBe('continue');
      expect(lifecycleDecision({ ...draining, sourceState: 'in_progress' }, policy)).toBe('continue');
    });

    it('gives up waiting exactly when the grace period is over', () => {
      const waiting = { ...draining, hasTranscript: false, foundNewSegments: true };
      expect(lifecycleDecision({ ...waiting, now: '2026-01-01T00:43:59.999Z' }, policy)).toBe('continue');
      expect(lifecycleDecision({ ...waiting, now: '2026-01-01T00:44:00.000Z' }, policy)).toBe('end');
    });

    it('continues on unparseable timestamps', () => {
      expect(lifecycleDecision({ ...draining, sourceEndedAt: 'garbage' }, policy)).toBe('continue');
    });
  });
});

describe('takeContext', () => {
  const texts = (segments: TranscriptSegment[]): string[] => segments.map((s) => s.text);
  const segments = (...lengths: number[]): TranscriptSegment[] =>
    lengths.map((length, n) => seg(n + 1, `s${n + 1}`, String(n + 1).repeat(length)));

  it('returns nothing for no transcript', () => {
    expect(takeContext([], 100)).toEqual([]);
  });

  it('returns everything, in order, when it all fits', () => {
    const all = segments(10, 20, 30);
    expect(takeContext(all, 1000)).toEqual(all);
  });

  it('takes the newest segments and keeps their order', () => {
    expect(takeContext(segments(10, 20, 30, 40), 70).map((s) => s.seq)).toEqual([3, 4]);
  });

  it('fits exactly: the total may equal maxChars', () => {
    expect(takeContext(segments(10, 20, 30), 50).map((s) => s.seq)).toEqual([2, 3]);
    expect(takeContext(segments(10, 20, 30), 60).map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(takeContext(segments(30), 30).map((s) => s.seq)).toEqual([1]);
  });

  it('does not take a segment that is one character over', () => {
    expect(takeContext(segments(10, 20, 30), 49).map((s) => s.seq)).toEqual([3]);
    expect(takeContext(segments(10, 20, 30), 59).map((s) => s.seq)).toEqual([2, 3]);
    expect(takeContext(segments(30), 29)).toEqual([]);
  });

  it('measures the text of the segments, not speakers or ids', () => {
    const all = [seg(1, 'a-long-source-id', 'abc', 'A Long Speaker Name'), seg(2, 'b-long-source-id', 'de', 'Another Speaker')];
    expect(texts(takeContext(all, 5))).toEqual(['abc', 'de']);
    expect(texts(takeContext(all, 4))).toEqual(['de']);
  });

  it('returns nothing when maxChars is zero', () => {
    expect(takeContext(segments(10, 20), 0)).toEqual([]);
    expect(takeContext([seg(1, 'a', '')], 0)).toEqual([seg(1, 'a', '')]);
  });

  it('returns nothing when maxChars is negative', () => {
    expect(takeContext(segments(10, 20), -1)).toEqual([]);
    expect(takeContext([seg(1, 'a', '')], -1)).toEqual([]);
  });

  it('returns nothing when the newest segment alone is too long', () => {
    expect(takeContext(segments(5, 5, 100), 50)).toEqual([]);
  });

  it('stops at the first segment that does not fit, even if an older, shorter one would', () => {
    expect(takeContext(segments(5, 100, 5), 20).map((s) => s.seq)).toEqual([3]);
    expect(takeContext(segments(5, 5, 100, 5), 20).map((s) => s.seq)).toEqual([4]);
  });

  it('does not modify its input and returns the segments themselves', () => {
    const all = segments(10, 20, 30);
    const copy = structuredClone(all);
    const taken = takeContext(all, 50);
    expect(all).toEqual(copy);
    expect(taken[0]).toBe(all[1]);
  });
});
