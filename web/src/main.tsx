// Stryker disable all: logic-free browser bootstrap (wires real browser globals into <App>); exercised by the E2E suite.
import { render } from 'preact';
import { App } from './components/App.js';
import { loadConfig } from './config.js';

const root = document.getElementById('app') as HTMLElement;

void loadConfig((url) => fetch(url), location).then((config) => {
  render(
    <App
      env={{
        config,
        fetch: (url, init) => fetch(url, init),
        WebSocket,
        timers: window,
        storage: localStorage,
        clipboard: { writeText: async (text) => navigator.clipboard.writeText(text) },
        location,
      }}
    />,
    root,
  );
});

// A different meeting link pasted into the same tab: start over with a clean state.
window.addEventListener('hashchange', () => location.reload());
