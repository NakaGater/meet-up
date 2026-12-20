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
import type { DemoLine } from './player.js';
import { reveal } from './reveal.js';
import { DEMO_TITLE } from './script.js';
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

const INTRO = 'Notion の会議ノートが、会議のあいだにボードになる様子を再生します。';
const INVITE = 'ここからは、あなたの番です。カードを直す、仮決定を確定する、付箋を足す。このボードは本物です。';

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

function Note({ lines, live }: { lines: DemoLine[]; live: boolean }): JSX.Element {
  return (
    <section class="demo-note" aria-label="会議ノートの文字起こし">
      <p class="demo-note-kind">Notion の AI ミーティングノート</p>
      <p class="demo-note-title">{DEMO_TITLE}</p>
      <p class="demo-note-state" data-live={String(live)}>
        <i />
        {live ? '文字起こし中' : '文字起こし'}
      </p>
      {/* It scrolls, so it takes the focus: the arrow keys read back through the meeting. */}
      <div class="demo-note-scroll" role="group" aria-label="発言" tabIndex={0}>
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
  const main = playing ? { icon: PauseIcon, label: '一時停止', action: () => player.pause() } : done ? (still && !asked ? { icon: PlayIcon, label: '再生', action: again } : { icon: AgainIcon, label: 'もう一度再生', action: again }) : { icon: PlayIcon, label: '再生', action: () => player.play() };
  return (
    <div class="demo" data-status={state.status}>
      <section class="demo-ctl" aria-label="デモの操作">
        <div class="demo-bar">
          <button type="button" class="btn" data-tone="primary" onClick={act(main.action)}>
            {main.icon}
            <span>{main.label}</span>
          </button>
          {!done && (
            <button type="button" class="btn" onClick={act(() => player.finish())}>
              {SkipIcon}
              <span>最後まで進める</span>
            </button>
          )}
          <p class="demo-caption" role="status">
            {done ? INVITE : state.caption || INTRO}
          </p>
          <progress class="demo-progress" aria-label="デモの進み具合" max={state.total} value={state.played} />
        </div>
        {playing && (
          <button type="button" class="demo-take" onClick={act(() => player.pause())}>
            <span>クリックで一時停止して、ボードを操作できます</span>
          </button>
        )}
      </section>
      <Note lines={state.lines} live={playing} />
      <div class="demo-board" ref={board} {...(playing ? { inert: true } : {})}>
        <App key={session} env={session.env} MapView={MapView} />
      </div>
    </div>
  );
}
