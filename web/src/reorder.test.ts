import { describe, expect, it } from 'vitest';
import { makePatch } from './fakeBackend.kit.js';
import { createReorder, REORDER_MAX, REORDER_MS } from './reorder.js';

const revisions = (patches: Array<{ revision: number }>): number[] => patches.map((patch) => patch.revision);

describe('reorder window', () => {
  it('has a short window and a bounded buffer', () => {
    expect(REORDER_MS).toBe(400);
    expect(REORDER_MAX).toBe(64);
  });

  it('holds patches ahead of the board and hands them out in order once the run is complete', () => {
    const reorder = createReorder();
    expect(reorder.add(makePatch(4), 'm1', 1)).toBe(true);
    expect(reorder.add(makePatch(2), 'm1', 1)).toBe(true);
    expect(reorder.size).toBe(2);
    expect(revisions(reorder.drain(1))).toEqual([2]);
    expect(reorder.size).toBe(1);
    expect(reorder.add(makePatch(3), 'm1', 2)).toBe(true);
    expect(revisions(reorder.drain(2))).toEqual([3, 4]);
    expect(reorder.size).toBe(0);
  });

  it('keeps what does not connect, and drops what the board has passed', () => {
    const reorder = createReorder();
    reorder.add(makePatch(5), 'm1', 1);
    reorder.add(makePatch(9), 'm1', 1);
    expect(reorder.drain(1)).toEqual([]);
    expect(reorder.size).toBe(2);
    expect(reorder.drain(6)).toEqual([]);
    expect(reorder.size).toBe(1);
  });

  it('drops stale patches, other meetings and revisions that are no whole number (they could never be applied in turn)', () => {
    const reorder = createReorder();
    for (const patch of [makePatch(1), makePatch(0), { ...makePatch(3), meetingId: 'other' }, makePatch(2.5), makePatch(Infinity), makePatch(Number.NaN), makePatch(2 ** 60)]) {
      expect(reorder.add(patch, 'm1', 1)).toBe(true);
    }
    expect(reorder.size).toBe(0);
  });

  it('replaces a patch repeated for the same revision, even when full', () => {
    const reorder = createReorder();
    for (let n = 0; n < REORDER_MAX; n++) expect(reorder.add(makePatch(10 + n), 'm1', 1)).toBe(true);
    expect(reorder.add(makePatch(10, [], { title: 'again' }), 'm1', 1)).toBe(true);
    expect(reorder.size).toBe(REORDER_MAX);
    expect(reorder.add(makePatch(10 + REORDER_MAX), 'm1', 1)).toBe(false);
    expect(reorder.size).toBe(REORDER_MAX);
  });

  it('drops a held patch the board has reached by other means (a snapshot), even the one it is at', () => {
    const reorder = createReorder();
    reorder.add(makePatch(5), 'm1', 1);
    reorder.add(makePatch(8), 'm1', 1);
    expect(reorder.drain(5)).toEqual([]);
    expect(reorder.size).toBe(1);
    expect(revisions(reorder.drain(7))).toEqual([8]);
  });

  it('can be emptied', () => {
    const reorder = createReorder();
    reorder.add(makePatch(5), 'm1', 1);
    reorder.clear();
    expect(reorder.size).toBe(0);
    expect(reorder.drain(4)).toEqual([]);
  });
});
