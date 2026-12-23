/**
 * The timeline: which topic was discussed when, where decisions were made or taken back, and a scrubber that
 * shows the board as it was at any change (read-only) — to answer "how did we get here?". Folded away by
 * default; the history is loaded when it is first opened.
 */
import type { JSX } from 'preact';
import { useEffect } from 'preact/hooks';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import { TICK_LABEL } from '../../labels.js';
import { clockAt } from '../../time.js';
import type { Ctx, ViewProps } from '../ctx.js';
import { TimelineIcon } from '../icons.js';
import { buildTimeline, cursorAtIndex, historyNotes, indexAtTime, indexOfCursor, momentAt, percent } from './model.js';
import { Button } from '../../ui/Button.js';
import { t } from '../../i18n/lang.js';

/** Slider keys: how many changes to move (Home / End: to the first one / back to live). */
const STEP = new Map([
  ['ArrowLeft', -1],
  ['ArrowDown', -1],
  ['ArrowRight', 1],
  ['ArrowUp', 1],
  ['PageDown', -10],
  ['PageUp', 10],
  ['Home', -Infinity],
  ['End', Infinity],
]);

function Track({ ctx }: { ctx: Ctx }): JSX.Element {
  const { store, clock } = ctx;
  const state = store.getState();
  const { events } = state;
  const notes: Partial<Record<typeof state.eventsStatus, string>> = { loading: t().timeline.loading, error: t().timeline.error, ready: t().timeline.none };
  if (events.length === 0) return <p class="tl-note">{notes[state.eventsStatus]}</p>;
  const { meeting } = state.board as BoardSnapshot;
  const axis = buildTimeline(events, meeting.createdAt, meeting.endedAt || new Date(clock.now()).toISOString());
  const index = indexOfCursor(events, state.replayAt);
  const shown = state.replayAt === null ? axis.end : Date.parse((events[index] as { at: string }).at);
  const clockOf = (ms: number): string => clockAt(meeting.createdAt, new Date(ms).toISOString());
  const at = (ms: number): number => percent(ms, axis.start, axis.end);
  const go = (next: number): void => store.replayTo(cursorAtIndex(events, next));
  const seek = (event: PointerEvent): void => {
    const box = (event.currentTarget as Element).getBoundingClientRect();
    go(indexAtTime(events, momentAt(event.clientX, box.left, box.width, axis.start, axis.end)));
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const step = STEP.get(event.key);
    if (step === undefined) return;
    event.preventDefault();
    go(index + step);
  };
  return (
    <div class="tlw">
      <span class="tl0">0:00</span>
      <div
        class="tl-track"
        role="slider"
        tabIndex={0}
        aria-label={t().timeline.slider}
        aria-valuemin={0}
        aria-valuemax={events.length - 1}
        aria-valuenow={index}
        aria-valuetext={state.replayAt === null ? t().timeline.live(clockOf(shown)) : clockOf(shown)}
        onKeyDown={onKeyDown}
        onPointerDown={(event) => {
          // Mouse, finger and pen alike: the track keeps receiving the pointer while it is dragged outside it.
          if (event.button !== 0) return;
          (event.currentTarget as Element).setPointerCapture(event.pointerId);
          seek(event);
        }}
        onPointerMove={(event) => event.buttons === 1 && seek(event)}
      >
        <div class="tl-segs">
          {axis.segments.map((segment) => (
            <div
              class="seg"
              key={segment.from}
              title={t().timeline.segment(segment.title, clockOf(segment.from), clockOf(segment.to))}
              style={{ left: `${at(segment.from)}%`, width: `${at(segment.to) - at(segment.from)}%` }}
            >
              <span>{segment.title}</span>
            </div>
          ))}
        </div>
        {axis.marks.map((mark, position) => (
          <button
            type="button"
            class="tick"
            key={position}
            data-kind={mark.kind}
            style={{ left: `${at(Date.parse(mark.at))}%` }}
            aria-label={t().timeline.mark(clockOf(Date.parse(mark.at)), TICK_LABEL[mark.kind], mark.text)}
            title={t().timeline.mark(clockOf(Date.parse(mark.at)), TICK_LABEL[mark.kind], mark.text)}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => go(indexOfCursor(events, mark.revision))}
          />
        ))}
        <div class="playhead" style={{ left: `${at(shown)}%` }}>
          <span>{clockOf(shown)}</span>
        </div>
      </div>
      <span class="tl0">{clockOf(axis.end)}</span>
    </div>
  );
}

export function Timeline({ ctx, ui }: ViewProps): JSX.Element {
  const { store, model } = ctx;
  const notes = historyNotes(model.meeting);
  useEffect(() => {
    if (ui.timelineOpen) void store.loadEvents();
  }, [ui.timelineOpen]);
  return (
    <footer class="tl" aria-label={t().timeline.name} data-open={ui.timelineOpen} data-replay={model.replaying}>
      <Button variant="ghost" title={t().timeline.openTitle} aria-expanded={ui.timelineOpen} onClick={ui.toggleTimeline}>
        {TimelineIcon}
        {t().timeline.name}
      </Button>
      {ui.timelineOpen && <Track ctx={ctx} />}
      {ui.timelineOpen && notes.length > 0 && (
        <ul class="tl-notes" aria-label={t().timeline.notes}>
          {notes.map((note) => (
            <li class="tl-note" key={note}>
              {note}
            </li>
          ))}
        </ul>
      )}
      {model.replaying && (
        <Button class="livebtn" title={t().timeline.latestTitle} onClick={() => store.replayTo(null)}>
          {t().common.backToLive}
        </Button>
      )}
    </footer>
  );
}
