/**
 * Server -> browser wire objects. Only client-safe meeting fields are exposed (never key hashes or
 * storage bookkeeping).
 */
import type { BoardEvent, BoardItem, BoardPatch, BoardSnapshot, Meeting } from './types.js';

type AiPaused = BoardSnapshot['meeting']['aiPaused'];

function meetingView(meeting: Meeting, aiPaused: AiPaused): BoardSnapshot['meeting'] {
  return {
    id: meeting.id,
    title: meeting.title,
    status: meeting.status,
    summary: meeting.summary,
    summaryLocked: meeting.summaryLocked,
    nextUp: meeting.nextUp,
    aiPaused,
    revision: meeting.revision,
    createdAt: meeting.createdAt,
    endedAt: meeting.endedAt,
  };
}

/**
 * Full board for a client. Items are sorted by `order` (creation order) and include tombstones,
 * exactly like patches do, so clients can offer "restore" and treat both sources uniformly.
 */
export function toSnapshot(meeting: Meeting, items: BoardItem[], access: 'edit' | 'view', aiPaused: AiPaused = ''): BoardSnapshot {
  return { meeting: meetingView(meeting, aiPaused), items: [...items].sort((a, b) => a.order - b.order), access };
}

/**
 * Incremental update carrying `meeting.revision` (the revision after the change). When
 * `meetingChanged` is true the complete client-visible meeting view is attached; otherwise the
 * `meeting` property is absent.
 */
export function toPatch(meeting: Meeting, changedItems: BoardItem[], meetingChanged: boolean, aiPaused: AiPaused = ''): BoardPatch {
  const patch: BoardPatch = { type: 'patch', meetingId: meeting.id, revision: meeting.revision, items: changedItems };
  return meetingChanged ? { ...patch, meeting: meetingView(meeting, aiPaused) } : patch;
}

/**
 * The stored replay event for a patch: same revision, items and (when present) meeting fields, plus
 * who caused it ('AI' or a display name) and the ISO commit time.
 */
export function toEvent(patch: BoardPatch, by: string, at: string): BoardEvent {
  const event: BoardEvent = { revision: patch.revision, at, by, items: patch.items };
  return patch.meeting ? { ...event, meeting: patch.meeting } : event;
}
