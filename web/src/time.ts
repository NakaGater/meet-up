/** Time formatting for the board (pure). */
import type { BoardItem } from '../../src/core/types.js';
import { elapsedSeconds } from '../../src/core/view.js';

/** `m:ss` (minutes are not capped at 59); anything negative or not a number is `0:00`. */
export function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds) || 0);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Meeting-relative clock of an ISO time (`m:ss` since `startIso`). */
export function clockAt(startIso: string, atIso: string): string {
  return formatClock(elapsedSeconds(startIso, atIso));
}

const WEEKDAYS = '日月火水木金土';

/** `11月5日（木）` in the device's time zone; '' when the time is unparsable. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1}月${date.getDate()}日（${WEEKDAYS.charAt(date.getDay())}）`;
}

/** `11月5日（木）9:05` in the device's time zone; '' when the time is unparsable. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${formatDate(iso)} ${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** Seconds a topic has been active so far, including the running stretch. */
export function topicSeconds(topic: BoardItem, nowIso: string): number {
  return topic.activeSeconds + elapsedSeconds(topic.activeSince, nowIso);
}

/** True when a time-boxed topic has used more than its planned minutes. */
export function isOverTime(topic: BoardItem, nowIso: string): boolean {
  return topic.plannedMinutes > 0 && topicSeconds(topic, nowIso) > topic.plannedMinutes * 60;
}
