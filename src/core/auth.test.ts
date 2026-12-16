import { beforeEach, describe, expect, it } from 'vitest';
import { accessFor, deriveViewKey, hashKey, safeEqual } from './auth.js';
import type { Meeting } from './types.js';

const meeting = (editKeyHash: string, viewKeyHash: string): Meeting => ({
  id: 'm1',
  title: 't',
  status: 'live',
  source: { type: 'push' },
  editKeyHash,
  viewKeyHash,
  summary: '',
  summaryLocked: false,
  nextUp: '',
  revision: 1,
  writeCount: 1,
  summarizedSeq: 0,
  lastSeq: 0,
  itemCounter: 0,
  createdAt: '',
  updatedAt: '',
  lastTranscriptAt: '',
  lastSummarizedAt: '',
  endedAt: '',
  tickSeq: 0,
  tickClaimedAt: '',
  endRequested: false,
  summarizeFailures: 0,
  lastSummarizeAttemptAt: '',
  sourceEndedAt: '',
  llmCalls: 0,
  calloutBlockIds: [],
});

describe('hashKey', () => {
  it('is the SHA-256 hex digest of the key', () => {
    expect(hashKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashKey('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('accessFor', () => {
  let m: Meeting;
  beforeEach(() => {
    m = meeting(hashKey('edit-key'), hashKey('view-key'));
  });

  it('grants edit for the edit key and view for the view key', () => {
    expect(accessFor(m, 'edit-key')).toBe('edit');
    expect(accessFor(m, 'view-key')).toBe('view');
  });

  it('grants nothing for a wrong or missing key', () => {
    expect(accessFor(m, 'edit-keY')).toBe('none');
    expect(accessFor(m, undefined)).toBe('none');
  });

  it('never accepts the stored hash itself as a key', () => {
    expect(accessFor(m, m.editKeyHash)).toBe('none');
  });

  it('never grants access for an empty key, even if a stored hash is the hash of the empty string', () => {
    expect(accessFor(meeting(hashKey(''), hashKey('')), '')).toBe('none');
  });

  it('prefers edit when both hashes match', () => {
    expect(accessFor(meeting(hashKey('k'), hashKey('k')), 'k')).toBe('edit');
  });

  it('treats malformed stored hashes as non-matching instead of failing', () => {
    expect(accessFor(meeting('', 'short'), 'k')).toBe('none');
    expect(accessFor(meeting('', hashKey('k')), 'k')).toBe('view');
    expect(accessFor(meeting(hashKey('k'), ''), 'k')).toBe('edit');
  });
});

describe('deriveViewKey', () => {
  it('is the base64url HMAC-SHA256 of the fixed context string keyed by the edit key', () => {
    expect(deriveViewKey('edit-key')).toBe('JLEoJgwdqNL_28bcK1TeVKd1804Yq9MsAIgd8ma971g');
    expect(deriveViewKey('')).toBe('S20W34Ik5HYsTHx6k1YFJwvbI8HOLnqUso9TV8oMG64');
  });
});

describe('safeEqual', () => {
  it('is true only for identical strings of any length', () => {
    expect(safeEqual('secret', 'secret')).toBe(true);
    expect(safeEqual('', '')).toBe(true);
    expect(safeEqual('secret', 'secreT')).toBe(false);
    expect(safeEqual('secret', 'secret-and-more')).toBe(false);
    expect(safeEqual('', 'x')).toBe(false);
  });
});
