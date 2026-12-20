/** Test fixtures shared by the core tests (not a test file itself; excluded from mutation by its name). */
import type { BoardItem, Meeting } from './types.js';

export const T0 = '2026-12-15T00:00:00.000Z';
export const T1 = '2026-12-15T00:01:00.000Z';

/** A complete item; `order` defaults to the digits of the id (0 when it has none). */
export function card(over: Partial<BoardItem> & { id: string }): BoardItem {
  return {
    kind: 'fact',
    text: over.id,
    detail: '',
    status: '',
    owner: '',
    due: '',
    parentId: '',
    optionMode: '',
    axis: '',
    chosen: [],
    rationale: '',
    rejectedReason: '',
    speaker: '',
    plannedMinutes: 0,
    from: '',
    to: '',
    linkType: '',
    evidence: [],
    confidence: 'high',
    confirmedBy: '',
    rejectedEvidence: [],
    reconsider: '',
    revisits: 0,
    activeSeconds: 0,
    activeSince: '',
    pos: null,
    reactions: {},
    origin: 'ai',
    lockedFields: [],
    deleted: false,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    updatedBy: 'AI',
    order: Number(over.id.replace(/\D/g, '')),
    ...over,
  };
}

export const meeting: Meeting = {
  id: 'm1',
  orgId: 'default',
  connectionUserId: '',
  title: '週次定例',
  status: 'ended',
  source: { type: 'notion', pageId: 'p', blockId: 'b' },
  editKeyHash: 'edit-hash',
  summary: 'まとめ',
  summaryLocked: true,
  nextUp: '次は価格',
  revision: 12,
  writeCount: 30,
  summarizedSeq: 4,
  lastSeq: 5,
  itemCounter: 3,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:30:00.000Z',
  lastTranscriptAt: '2026-12-15T00:20:00.000Z',
  lastSummarizedAt: '2026-12-15T00:25:00.000Z',
  endedAt: '2026-12-15T01:00:00.000Z',
  tickSeq: 0,
  tickClaimedAt: '',
  endRequested: false,
  summarizeFailures: 0,
  lastSummarizeAttemptAt: '',
  sourceEndedAt: '',
  llmCalls: 0,
  calloutBlockIds: [],
  aiLockUntil: '',
  opWindowStart: '',
  opWindowCount: 0,
  eventCount: 0,
  historyClearedAt: '',
  linkPendingSince: '',
  rotatedAt: '',
  transcriptFileId: '',
  threadSearchedTs: '',
  resultBlockIds: [],
  resultsPendingSince: '',
  planOrdinal: 0,
  usage: {},
  meteredAt: '',
  usageLimited: false,
  usageStop: '',
  usageWarning: '',
};

export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}
