// Stryker disable all: logic-free browser bootstrap (wires real browser globals into <App>); exercised by the E2E suite.
import { render } from 'preact';
import { App } from './components/App.js';
import { MapView } from './components/map/MapView.js';
import { loadConfig } from './config.js';
import { frameScheduler } from './frame.js';

const root = document.getElementById('app') as HTMLElement;

void loadConfig((url) => fetch(url), location).then((config) => {
  render(
    <App
      MapView={MapView}
      env={{
        config,
        fetch: (url, init) => fetch(url, init),
        WebSocket,
        timers: window,
        storage: localStorage,
        clipboard: { writeText: async (text) => navigator.clipboard.writeText(text) },
        location,
        now: () => Date.now(),
        frame: frameScheduler(window, window),
        onHashChange: (listener) => {
          window.addEventListener('hashchange', listener);
          return () => window.removeEventListener('hashchange', listener);
        },
        prefersDark: () => matchMedia('(prefers-color-scheme: dark)').matches,
        isPhone: () => matchMedia('(max-width: 720px)').matches,
      }}
    />,
    root,
  );
});
