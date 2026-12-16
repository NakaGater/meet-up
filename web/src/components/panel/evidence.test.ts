import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { makeItem, makeSnapshot, T0 } from '../../fakeBackend.kit.js';
import { buildModel, type BoardModel } from '../../model.js';
import { initialState } from '../../state.js';
import { cardsCiting, citedSegments, selectedEvidence } from './evidence.js';

const items: BoardItem[] = [
  makeItem({ id: 't1', kind: 'topic', evidence: ['s1'] }),
  makeItem({ id: 'i2', kind: 'issue', parentId: 't1', evidence: ['s2', 's3'] }),
  makeItem({ id: 'f3', kind: 'fact', parentId: 'i2', evidence: ['s3'] }),
  makeItem({ id: 'f4', kind: 'fact', evidence: ['s9'], deleted: true }),
  makeItem({ id: 'n5', kind: 'note' }),
];
const model = (selection: string[]): BoardModel => buildModel({ ...initialState('田中', []), phase: 'ready', board: makeSnapshot(items), selection }, T0) as BoardModel;

describe('evidence links', () => {
  it('collects the utterances behind the selected cards', () => {
    expect([...selectedEvidence(model(['i2', 'f3', 'n5', 'gone']))]).toEqual(['s2', 's3']);
    expect([...selectedEvidence(model([]))]).toEqual([]);
  });
  it('knows which utterances visible cards cite', () => {
    expect([...citedSegments(model([]))].sort()).toEqual(['s1', 's2', 's3']);
  });
  it('finds the visible cards derived from an utterance', () => {
    expect(cardsCiting(model([]), 's3')).toEqual(['i2', 'f3']);
    expect(cardsCiting(model([]), 's9')).toEqual([]);
  });
});
