/** The transcript of a meeting: storing what a source (or a push) brings, and reading it back a page at a time. */
import { stripInvisible } from '../../core/text.js';
import { currentSegments, diffTranscript } from '../../core/transcript.js';
import type { SourceRegistry } from '../../core/ports.js';
import type { Meeting, SourceTranscript, TranscriptSegment } from '../../core/types.js';
import {
  MAX_SEGMENTS_PER_INGEST,
  MAX_SEGMENT_TEXT,
  MAX_SOURCE_ID,
  MAX_SPEAKER,
  TRANSCRIPT_MAX_PAGE_SIZE,
  TRANSCRIPT_PAGE_CHARS,
  TRANSCRIPT_PAGE_SIZE,
} from '../config.js';
import type { App } from '../app.js';
import { AppError } from '../errors.js';
import { AI } from './kernel.js';
import type { Kernel, Writer } from './kernel.js';

export type IngestSegment = SourceTranscript['segments'][number];

function isShortString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function isIngestSegment(value: unknown): value is IngestSegment {
  const { sourceId, speaker, text } = (value ?? {}) as Record<string, unknown>;
  return (
    isShortString(sourceId, MAX_SOURCE_ID) &&
    sourceId !== '' &&
    isShortString(speaker, MAX_SPEAKER) &&
    isShortString(text, MAX_SEGMENT_TEXT)
  );
}

export function createTranscripts(k: Kernel, sources: SourceRegistry) {
  const { config, meetings, clock, log, ref, transact, authorize } = k;

  /**
   * Stores new/changed source segments (and a changed title), and keeps track of since
   * when the source has been reporting the meeting as ended. Returns the meeting afterwards,
   * how many segments were stored and how many were refused.
   *
   * SEC-1: a meeting is full once it holds `maxSegmentsPerMeeting` segment rows or
   * `maxTranscriptChars` characters of transcript; segments are stored in order while it is
   * not full (so the character cap can be exceeded by one segment). The moment it becomes
   * full is logged, exactly once per meeting.
   *
   * Second audit, N3: the segments are written after the commit, without a condition. Should the
   * meeting have been deleted in between, they would outlive it (until their TTL): so the meeting is
   * read again afterwards, and when it is gone the deletion is repeated (it is idempotent) and the
   * caller gets `not_found`.
   *
   * Third audit, R2: reading the whole transcript takes long for a long meeting, and a commit attempt that
   * spends that time between reading the meeting and writing it loses against every op that lands in
   * between: a paced stream of ops could make the tick lose all its attempts. So the transcript is read
   * once and read again only when `lastSeq` moved, i.e. when someone else stored transcript meanwhile
   * (every stored segment raises it); an attempt repeated because of an op costs one read of the meeting
   * record and the write, nothing more.
   * R4: speaker and text are stored without invisible / control characters (`stripInvisible`), whatever
   * the path they came in by (Notion, the extension's push, the dev endpoints all end here).
   *
   * Fourth audit, S2: with `speakerCounts` false a segment is stored again only when its TEXT changed
   * (see `diffTranscript`): the speakers of a Slack transcript are names looked up at read time.
   */
  async function recordTranscript(
    meetingId: string,
    source: IngestSegment[],
    title: string,
    writer: Writer,
    sourceState?: SourceTranscript['state'],
    speakerCounts = true,
  ): Promise<{ meeting: Meeting; stored: number; refused: number }> {
    // R4: what nobody can see never reaches the store, the page or the prompt (a line feed is kept in the text).
    const cleaned = source.map(({ sourceId, speaker, text }) => ({ sourceId, speaker: stripInvisible(speaker), text: stripInvisible(text, true) }));
    // R2: the stored transcript as of `lastSeq` (see the doc comment).
    let read: { lastSeq: number; segments: TranscriptSegment[] } | undefined;
    const { value, meeting } = await transact(meetingId, async (current) => {
      const now = clock.now();
      if (read?.lastSeq !== current.lastSeq) read = { lastSeq: current.lastSeq, segments: await meetings.listSegments(meetingId) };
      const existing = read.segments;
      const fresh = diffTranscript(existing, cleaned, current.lastSeq, speakerCounts);
      let chars = existing.reduce((sum, segment) => sum + segment.text.length, 0);
      const isFull = (stored: number): boolean => stored >= config.maxSegmentsPerMeeting || chars >= config.maxTranscriptChars;
      const wasFull = isFull(existing.length);
      const segments: TranscriptSegment[] = [];
      for (const segment of fresh) {
        if (isFull(existing.length + segments.length)) break;
        segments.push(segment);
        chars += segment.text.length;
      }
      const result = { segments, refused: fresh.length - segments.length, filled: !wasFull && isFull(existing.length + segments.length) };
      const titleChanged = title !== '' && title !== current.title;
      // Decision: a source that records again after it ended leaves the draining phase.
      // (Pushed segments come without a source state; push meetings never drain.)
      const sourceEndedAt = sourceState === 'ended' ? current.sourceEndedAt || now : '';
      const set: Partial<Meeting> = {};
      for (const segment of segments) {
        set.lastSeq = segment.seq;
        set.lastTranscriptAt = now;
      }
      if (titleChanged) set.title = title;
      if (sourceEndedAt !== current.sourceEndedAt) set.sourceEndedAt = sourceEndedAt;
      if (Object.keys(set).length === 0) return { value: result };
      return { value: result, change: { set, items: [], meetingChanged: titleChanged, by: AI } };
    }, writer);
    // The seq range is reserved by the commit above, so concurrent writers never collide.
    await meetings.putSegments(meetingId, value.segments);
    if (!(await meetings.getMeeting(meetingId))) {
      await meetings.deleteMeeting(meetingId, config.deleteRowsPerCall);
      throw new AppError('not_found');
    }
    // Stryker disable next-line StringLiteral: log text
    if (value.filled) log.warn('transcript cap reached, further transcript is not stored', ref(meeting));
    return { meeting, stored: value.segments.length, refused: value.refused };
  }

  const routes: Pick<App, 'getTranscript' | 'ingestSegments'> = {
    async getTranscript(meetingId, key, after = 0, limit = TRANSCRIPT_PAGE_SIZE) {
      await authorize(meetingId, key);
      const size = Math.min(limit, TRANSCRIPT_MAX_PAGE_SIZE);
      const rest = currentSegments(await meetings.listSegments(meetingId)).filter((segment) => segment.seq > after);
      const segments: TranscriptSegment[] = [];
      let chars = 0;
      for (const segment of rest) {
        if (segments.length >= size || chars >= TRANSCRIPT_PAGE_CHARS) break;
        segments.push(segment);
        chars += segment.text.length;
      }
      return { segments, more: segments.length < rest.length };
    },

    async ingestSegments(meetingId, key, segments) {
      const meeting = await authorize(meetingId, key);
      if (!Array.isArray(segments)) throw new AppError('invalid');
      if (segments.length > MAX_SEGMENTS_PER_INGEST) throw new AppError('too_large');
      if (!segments.every(isIngestSegment)) throw new AppError('invalid');
      // Only a meeting without a source provider takes pushed transcript.
      if (sources.find(meeting.source) !== undefined) throw new AppError(
        'invalid',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'not a push-source meeting',
      );
      if (meeting.status === 'ended') throw new AppError(
        'conflict',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'meeting ended',
      );
      const { stored, refused } = await recordTranscript(
        meetingId,
        segments,
        '',
        // Stryker disable next-line StringLiteral: equivalent, every writer but 'ai' is treated as a person
        'human',
      );
      if (refused > 0) throw new AppError(
        'full',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'transcript limit reached',
      );
      return { accepted: stored };
    },
  };

  return { recordTranscript, routes };
}

export type Transcripts = ReturnType<typeof createTranscripts>;
