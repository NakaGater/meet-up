import type { Api, Meeting } from './api.js';
import type { Observation } from './extract.js';

export interface Status {
  phase: 'idle' | 'live' | 'ended';
  editUrl: string;
  viewUrl: string;
  /** Transcript lines confirmed by the backend for the current meeting. */
  sent: number;
  /** Last failure ('' when the last observation was fully processed). */
  error: string;
}

export interface SessionDeps {
  /** Reads the page. May throw (e.g. invalid selector). */
  read(): Observation;
  api: Api;
  /** Epoch milliseconds. */
  now(): number;
  onStatus(status: Status): void;
  /** Recording must be absent this long before the meeting is ended. */
  endGraceMs: number;
}

export const MAX_BATCH = 200;

/**
 * Push session state machine: idle -> (recording seen) create meeting once -> push new/changed
 * lines on every observation -> (recording gone for endGraceMs) end once -> idle again.
 * A failed step changes nothing it did not get confirmed, so the next observation retries it.
 * Observations are serialized, so overlapping ticks cannot double-create or double-send.
 */
export function createSession(deps: SessionDeps): { tick(): Promise<void> } {
  let meeting: Meeting | undefined;
  let lastRecordingAt = 0;
  let status: Status = { phase: 'idle', editUrl: '', viewUrl: '', sent: 0, error: '' };
  let queue: Promise<void> = Promise.resolve();
  const sent = new Map<string, string>();

  const emit = (patch: Partial<Status>): void => {
    status = { ...status, ...patch };
    deps.onStatus(status);
  };

  const step = async (): Promise<void> => {
    try {
      const observation = deps.read();
      const now = deps.now();
      if (!meeting) {
        if (!observation.recording) return;
        meeting = await deps.api.createMeeting(observation.title);
        sent.clear();
        emit({ phase: 'live', editUrl: meeting.editUrl, viewUrl: meeting.viewUrl, sent: 0 });
      }
      if (observation.recording) lastRecordingAt = now;
      const pending = observation.segments
        .map((segment) => ({ segment, version: JSON.stringify([segment.speaker, segment.text]) }))
        .filter(({ segment, version }) => sent.get(segment.sourceId) !== version);
      for (let start = 0; start < pending.length; start += MAX_BATCH) {
        const batch = pending.slice(start, start + MAX_BATCH);
        await deps.api.pushSegments(
          meeting,
          batch.map(({ segment }) => segment),
        );
        for (const { segment, version } of batch) sent.set(segment.sourceId, version);
      }
      let phase: Status['phase'] = 'live';
      if (!observation.recording && now - lastRecordingAt >= deps.endGraceMs) {
        await deps.api.endMeeting(meeting);
        meeting = undefined;
        phase = 'ended';
      }
      emit({ phase, sent: sent.size, error: '' });
    } catch (error) {
      emit({ error: String(error) });
    }
  };

  return {
    tick() {
      queue = queue.then(step);
      return queue;
    },
  };
}
