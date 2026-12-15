import { describe, expect, it } from 'vitest';
import { currentSegments, diffTranscript, lifecycleDecision, shouldSummarize } from './transcript.js';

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

describe('lifecycleDecision', () => {
  const policy = { maxDurationSeconds: 3600, idleTimeoutSeconds: 600 };
  const base = {
    sourceState: 'in_progress' as const,
    now: '2026-01-01T00:30:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastTranscriptAt: '2026-01-01T00:29:00.000Z',
  };

  it('continues while recording, within duration and not idle', () => {
    expect(lifecycleDecision(base, policy)).toBe('continue');
  });

  it('ends when the source ended', () => {
    expect(lifecycleDecision({ ...base, sourceState: 'ended' }, policy)).toBe('end');
  });

  it('ends exactly when the maximum duration is reached', () => {
    const active = { ...base, lastTranscriptAt: '2026-01-01T00:59:59.000Z' };
    expect(lifecycleDecision({ ...active, now: '2026-01-01T00:59:59.999Z' }, policy)).toBe('continue');
    expect(lifecycleDecision({ ...active, now: '2026-01-01T01:00:00.000Z' }, policy)).toBe('end');
  });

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

  it('continues on unparseable timestamps while the source is recording', () => {
    expect(lifecycleDecision({ ...base, now: 'garbage' }, policy)).toBe('continue');
  });
});
