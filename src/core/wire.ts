/**
 * Server -> browser wire objects. Only client-safe meeting fields are exposed (never key hashes or
 * storage bookkeeping).
 */
import type { BoardItem, BoardPatch, BoardSnapshot, Meeting } from './types.js';

function meetingView(meeting: Meeting): BoardSnapshot['meeting'] {
  return {
    id: meeting.id,
    title: meeting.title,
    status: meeting.status,
    summary: meeting.summary,
    summaryLocked: meeting.summaryLocked,
    revision: meeting.revision,
    createdAt: meeting.createdAt,
    endedAt: meeting.endedAt,
  };
}

/**
 * Full board for a client. Items are sorted by `order` (creation order) and include tombstones,
 * exactly like patches do, so clients can offer "restore" and treat both sources uniformly.
 */
export function toSnapshot(meeting: Meeting, items: BoardItem[], access: 'edit' | 'view'): BoardSnapshot {
  return { meeting: meetingView(meeting), items: [...items].sort((a, b) => a.order - b.order), access };
}

/**
 * Incremental update carrying `meeting.revision` (the revision after the change). When
 * `meetingChanged` is true the complete client-visible meeting view is attached; otherwise the
 * `meeting` property is absent.
 */
export function toPatch(meeting: Meeting, changedItems: BoardItem[], meetingChanged: boolean): BoardPatch {
  const patch: BoardPatch = { type: 'patch', meetingId: meeting.id, revision: meeting.revision, items: changedItems };
  return meetingChanged ? { ...patch, meeting: meetingView(meeting) } : patch;
}
