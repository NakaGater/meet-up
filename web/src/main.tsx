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
        // Read on every use, never here: inside a frame of another site (the board embedded in a Notion page,
        // ADR-18) a browser that blocks third-party storage throws on the very access to `localStorage`.
        // The preferences cope with a storage that throws (prefs.ts); the page must not die before it gets there.
        storage: { getItem: (key) => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) },
        clipboard: { writeText: async (text) => navigator.clipboard.writeText(text) },
        location,
        languages: () => navigator.languages,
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
