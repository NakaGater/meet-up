/**
 * The landing page's demo: a meeting note on one side, on the other the real board (the same <App>, store and
 * components as the product) fed by the in-page meeting. While the story plays the board only shows; paused or
 * at the end it is the visitor's to use. Nothing moves until the demo is in view, and nothing at all for a
 * visitor who asked for reduced motion until they press play.
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { App, type AppProps } from '../components/App.js';
import { useMount, useStoreState } from '../hooks.js';
import { language, t } from '../i18n/lang.js';
import type { DemoLine } from './player.js';
import { reveal } from './reveal.js';
import { createSession, type DemoHost, type DemoSession } from './session.js';

export interface DemoProps {
  host: DemoHost;
  MapView: AppProps['MapView'];
  /** The visitor asked for reduced motion: the finished board is shown, and the story plays only when asked. */
  still: boolean;
  /** Tells whether the demo is in view (called with the answer whenever it changes); returns how to stop listening. */
  watch(listener: (visible: boolean) => void): () => void;
  /** Builds a run (the tests pass a short story). */
  create?: (host: DemoHost) => DemoSession;
}

/** A card the story is about is brought into view this long after its step: the board draws a change at the next frame. */
export const REVEAL_MS = 250;

// Stryker disable all: decorative, aria-hidden icons — every button also carries its name in words.
const icon = (path: JSX.Element): JSX.Element => (
  <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">
    {path}
  </svg>
);
const PlayIcon = icon(<path d="M8 5.5v13l11-6.5z" fill="currentColor" />);
const PauseIcon = icon(<path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor" />);
const AgainIcon = icon(<path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5" stroke-width="2" />);
const SkipIcon = icon(<path d="M5 5.5v13l9-6.5zM17 5h2.5v14H17z" fill="currentColor" />);
// Stryker restore all

function Note({ title, lines, live }: { title: string; lines: DemoLine[]; live: boolean }): JSX.Element {
  return (
    <section class="demo-note" aria-label={t().demo.noteLabel}>
      <p class="demo-note-kind">{t().demo.noteKind}</p>
      <p class="demo-note-title">{title}</p>
      <p class="demo-note-state" data-live={String(live)}>
        <i />
        {live ? t().demo.transcribing : t().demo.transcript}
      </p>
      {/* It scrolls, so it takes the focus: the arrow keys read back through the meeting. */}
      <div class="demo-note-scroll" role="group" aria-label={t().demo.lines} tabIndex={0}>
        <ol class="demo-lines">
          {lines.map((line, index) => (
            <li key={index}>
              <b>{line.speaker}</b>
              {line.text}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

export function Demo({ host, MapView, still, watch, create = createSession }: DemoProps): JSX.Element {
  // The language is settled before the first words are drawn.
  useState(() => language.set(host.lang ?? 'ja'));
  /** The first run of a visitor who asked for reduced motion is shown finished; a run that was asked for plays. */
  const start = (asked: boolean): { session: DemoSession; asked: boolean } => {
    const session = create(host);
    if (asked) session.player.play();
    else if (still) session.player.finish();
    return { session, asked };
  };
  const [{ session, asked }, setRun] = useState(() => start(false));
  const { player } = session;
  const state = useStoreState(player);
  const board = useRef<HTMLDivElement>(null);
  /** The story was held because the demo left the view (not by the visitor): it continues when it is back. */
  const held = useRef<boolean | undefined>(undefined);
  const current = useRef(player);
  current.current = player;

  useMount(() =>
    watch((visible) => {
      const now = current.current;
      const { status } = now.getState();
      if (visible && (held.current || (status === 'idle' && !still))) now.play();
      held.current = !visible && (held.current === true || status === 'playing');
      if (held.current) now.pause();
    }),
  );
  const playing = state.status === 'playing';
  const done = state.status === 'done';
  useEffect(() => {
    // Also at the end: the last step leaves the story done, and a story finished at once ends on the card of its last step.
    if (!(playing || done) || state.show === '') return undefined;
    const timer = host.timers.setTimeout(() => reveal(board.current as HTMLElement, state.show, !still), REVEAL_MS);
    return () => host.timers.clearTimeout(timer);
  }, [state.played, state.status]);

  /** What the visitor does with the controls is theirs: nothing continues on its own afterwards. */
  const act = (action: () => void) => (): void => {
    held.current = false;
    action();
  };
  const again = (): void => setRun(start(true));
  const main = playing ? { icon: PauseIcon, label: t().demo.pause, action: () => player.pause() } : done ? (still && !asked ? { icon: PlayIcon, label: t().demo.play, action: again } : { icon: AgainIcon, label: t().demo.replay, action: again }) : { icon: PlayIcon, label: t().demo.play, action: () => player.play() };
  return (
    <div class="demo" data-status={state.status}>
      <section class="demo-ctl" aria-label={t().demo.controls}>
        <div class="demo-bar">
          <button type="button" class="btn" data-tone="primary" onClick={act(main.action)}>
            {main.icon}
            <span>{main.label}</span>
          </button>
          {!done && (
            <button type="button" class="btn" onClick={act(() => player.finish())}>
              {SkipIcon}
              <span>{t().demo.skip}</span>
            </button>
          )}
          <p class="demo-caption" role="status">
            {done ? t().demo.invite : state.caption || t().demo.intro}
          </p>
          <progress class="demo-progress" aria-label={t().demo.progress} max={state.total} value={state.played} />
        </div>
        {playing && (
          <button type="button" class="demo-take" onClick={act(() => player.pause())}>
            <span>{t().demo.take}</span>
          </button>
        )}
      </section>
      <Note title={session.title} lines={state.lines} live={playing} />
      <div class="demo-board" ref={board} {...(playing ? { inert: true } : {})}>
        <App key={session} env={session.env} MapView={MapView} />
      </div>
    </div>
  );
}
