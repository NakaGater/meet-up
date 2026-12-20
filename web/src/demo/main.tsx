// Stryker disable all: logic-free browser bootstrap (wires real browser globals into <Demo>); exercised by the E2E suite and the accessibility checks.
import { render } from 'preact';
import { MapView } from '../components/map/MapView.js';
import { frameScheduler } from '../frame.js';
import { Demo } from './Demo.js';

const root = document.getElementById('demo') as HTMLElement;

render(
  <Demo
    MapView={MapView}
    still={matchMedia('(prefers-reduced-motion: reduce)').matches}
    host={{
      timers: window,
      now: () => Date.now(),
      clipboard: { writeText: async (text) => navigator.clipboard.writeText(text) },
      frame: frameScheduler(window, window),
      prefersDark: () => matchMedia('(prefers-color-scheme: dark)').matches,
      isPhone: () => matchMedia('(max-width: 720px)').matches,
      // The focus view reads best at the size of the frame; `?view=map` or `?view=outline` opens another (the landing page's pictures are taken that way).
      view: new URLSearchParams(location.search).get('view') ?? 'focus',
    }}
    // In view = at least a third of the demo is on the screen (the demo is a frame of the landing page: the browser measures through it).
    watch={(listener) => {
      const observer = new IntersectionObserver((entries) => listener(entries.at(-1)?.isIntersecting === true), { threshold: 0.35 });
      observer.observe(root);
      return () => observer.disconnect();
    }}
  />,
  root,
);
