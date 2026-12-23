/** The timeline's geometry and cursor arithmetic (pure). */
import { timeline, type TimelineTick } from '../../../../src/core/replay.js';
import type { BoardEvent, BoardSnapshot } from '../../../../src/core/types.js';
import { formatDateTime } from '../../time.js';
import { t } from '../../i18n/lang.js';

export interface TopicSegment {
  topicId: string;
  title: string;
  /** ms since the epoch. */
  from: number;
  to: number;
}

export interface TimelineModel {
  start: number;
  end: number;
  /** Which topic was discussed when. */
  segments: TopicSegment[];
  /** Tentative decisions, decisions and reversals. */
  marks: TimelineTick[];
}

/** `endIso` is "now" for a live meeting and the end time for a finished one; the axis never ends before the last event. */
export function buildTimeline(events: BoardEvent[], startIso: string, endIso: string): TimelineModel {
  const ticks = timeline(events);
  const start = Date.parse(startIso);
  const end = Math.max(Date.parse(endIso), ...events.map((event) => Date.parse(event.at)));
  const topics = ticks.filter((tick) => tick.kind === 'topic');
  return {
    start,
    end,
    segments: topics.map((tick, index) => ({ topicId: tick.itemId, title: tick.text, from: Date.parse(tick.at), to: index + 1 < topics.length ? Date.parse((topics[index + 1] as TimelineTick).at) : end })),
    marks: ticks.filter((tick) => tick.kind !== 'topic'),
  };
}

/** Where a moment sits on the axis, in percent (0–100). */
export function percent(ms: number, start: number, end: number): number {
  return Math.min(100, Math.max(0, ((ms - start) / (end - start)) * 100 || 0));
}

/** Slider position of the replay cursor: the index of the event shown; the last index means "live". */
export function indexOfCursor(events: BoardEvent[], replayAt: number | null): number {
  const index = events.findLastIndex((event) => event.revision <= (replayAt ?? Infinity));
  return Math.max(0, index);
}

/** The replay cursor for a slider position: a revision, or null (live) at or beyond the last event. */
export function cursorAtIndex(events: BoardEvent[], index: number): number | null {
  const event = events[Math.max(0, Math.round(index))];
  return event && event !== events.at(-1) ? event.revision : null;
}

/** Slider position for a moment: the last event at or before it. */
export function indexAtTime(events: BoardEvent[], ms: number): number {
  return Math.max(0, events.findLastIndex((event) => Date.parse(event.at) <= ms));
}

/** The moment under a pointer at horizontal position `x` over a track that spans `left`…`left + width`. */
export function momentAt(x: number, left: number, width: number, start: number, end: number): number {
  return start + ((x - left) / width) * (end - start);
}

/** What the stored history does not cover, in words (nothing when it is complete since the meeting began). */
export function historyNotes(meeting: Pick<BoardSnapshot['meeting'], 'historyTruncated' | 'historyClearedAt'>): string[] {
  const cleared = meeting.historyClearedAt ?? '';
  const when = formatDateTime(cleared);
  return [
    ...(cleared === '' ? [] : [when === '' ? t().timeline.cleared : t().timeline.clearedAt(when)]),
    ...(meeting.historyTruncated ? [t().timeline.truncated] : []),
  ];
}
