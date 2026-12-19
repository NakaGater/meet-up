// Stryker disable all: logic-free browser bootstrap (wires the real fetch and the colour scheme into <AccountPage>); exercised by the E2E suite.
import { render } from 'preact';
import { createPrefs, resolveTheme } from '../prefs.js';
import { AccountPage } from './AccountPage.js';
import { createAccountClient } from './client.js';

// The colour scheme the board uses: the device's choice (stored by the board, nothing secret) or the system's.
const prefs = createPrefs({ getItem: (key) => localStorage.getItem(key), setItem: () => undefined }, '');
document.documentElement.dataset.theme = resolveTheme(prefs.theme(), matchMedia('(prefers-color-scheme: dark)').matches);

render(<AccountPage client={createAccountClient((url, init) => fetch(url, init))} />, document.getElementById('app') as HTMLElement);
