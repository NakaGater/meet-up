/**
 * Server -> browser wire objects. Only client-safe meeting fields are exposed (never key hashes or
 * storage bookkeeping).
 */
import type { BoardEvent, BoardItem, BoardPatch, BoardSnapshot, Meeting } from './types.js';

/** Client-visible meeting state that is derived from configuration rather than stored. */
export interface ViewFlags {
  /** Default ''. */
  aiPaused?: BoardSnapshot['meeting']['aiPaused'];
  /** Default false. */
  historyTruncated?: boolean;
}

function meetingView(meeting: Meeting, flags: ViewFlags): BoardSnapshot['meeting'] {
  return {
    id: meeting.id,
    title: meeting.title,
    status: meeting.status,
    summary: meeting.summary,
    summaryLocked: meeting.summaryLocked,
    nextUp: meeting.nextUp,
    aiPaused: flags.aiPaused ?? '',
    stopCause: meeting.usageStop,
    usageWarning: meeting.usageWarning,
    revision: meeting.revision,
    createdAt: meeting.createdAt,
    endedAt: meeting.endedAt,
    historyTruncated: flags.historyTruncated ?? false,
    historyClearedAt: meeting.historyClearedAt,
  };
}

/**
 * Full board for a client. Items are sorted by `order` (creation order) and include tombstones,
 * exactly like patches do, so clients can offer "restore" and treat both sources uniformly.
 */
export function toSnapshot(meeting: Meeting, items: BoardItem[], flags: ViewFlags = {}): BoardSnapshot {
  return { meeting: meetingView(meeting, flags), items: [...items].sort((a, b) => a.order - b.order) };
}

/**
 * Incremental update carrying `meeting.revision` (the revision after the change). When
 * `meetingChanged` is true the complete client-visible meeting view is attached; otherwise the
 * `meeting` property is absent. `removed` (ids of items purged for real) is attached only when not empty.
 */
export function toPatch(meeting: Meeting, changedItems: BoardItem[], meetingChanged: boolean, flags: ViewFlags = {}, removed: string[] = []): BoardPatch {
  const patch: BoardPatch = { type: 'patch', meetingId: meeting.id, revision: meeting.revision, items: changedItems };
  if (meetingChanged) patch.meeting = meetingView(meeting, flags);
  if (removed.length > 0) patch.removed = removed;
  return patch;
}

/**
 * The stored replay event for a patch: same revision, items and (when present) meeting fields and
 * removed ids, plus who caused it ('AI' or a display name) and the ISO commit time.
 */
export function toEvent(patch: BoardPatch, by: string, at: string): BoardEvent {
  const event: BoardEvent = { revision: patch.revision, at, by, items: patch.items };
  if (patch.meeting) event.meeting = patch.meeting;
  if (patch.removed) event.removed = patch.removed;
  return event;
}
