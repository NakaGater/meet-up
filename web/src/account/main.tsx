// Stryker disable all: logic-free browser bootstrap (wires the real fetch and the colour scheme into <AccountPage>); exercised by the E2E suite.
import { render } from 'preact';
import { createPrefs, resolveTheme } from '../prefs.js';
import { checkoutNotice, inviteFrom, joinNotice } from './account.js';
import { AccountPage } from './AccountPage.js';
import { createAccountClient } from './client.js';

// The colour scheme the board uses: the device's choice (stored by the board, nothing secret) or the system's.
const prefs = createPrefs({ getItem: (key) => localStorage.getItem(key), setItem: () => undefined }, '');
document.documentElement.dataset.theme = resolveTheme(prefs.theme(), matchMedia('(prefers-color-scheme: dark)').matches);

// What the board and this screen keep the chosen language in.
const storage = { getItem: (key: string) => localStorage.getItem(key), setItem: (key: string, value: string) => localStorage.setItem(key, value) };

// An invite link carries its token in the fragment (which no server is sent): it is taken out of the address at once,
// and kept nowhere but in the page that is open.
const invite = inviteFrom(location.hash);
const search = location.search;
const notice = joinNotice(search);
// Coming back from the payment page: what happened there is said once, and taken out of the address (a reload does not say it again).
const checkout = checkoutNotice(search);
const revealPlan = location.hash === '#plan';
if (invite !== undefined || notice !== undefined || checkout !== undefined) history.replaceState(null, '', location.pathname);

render(
  <AccountPage
    client={createAccountClient((url, init) => fetch(url, init))}
    invite={invite}
    notice={() => joinNotice(search)}
    origin={location.origin}
    go={(url) => location.assign(url)}
    copy={(text) => navigator.clipboard.writeText(text)}
    revealPlan={revealPlan}
    checkout={() => checkoutNotice(search)}
    languages={() => navigator.languages}
    storage={storage}
  />,
  document.getElementById('app') as HTMLElement,
);
