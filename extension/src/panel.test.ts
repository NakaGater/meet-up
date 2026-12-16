// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { createPanel, PANEL_ID } from './panel.js';
import type { Status } from './session.js';

const idle: Status = { phase: 'idle', url: '', sent: 0, error: '' };
const live: Status = { phase: 'live', url: 'https://b.test/#/m/m1/k', sent: 3, error: '' };

function setup() {
  const copied: string[] = [];
  const panel = createPanel(document, { copy: (text) => copied.push(text) });
  const root = document.getElementById(PANEL_ID)!;
  const shown = (element: Element) => element.closest('[hidden]') === null;
  const byText = (text: string) => [...root.querySelectorAll<HTMLElement>('a, button')].find((el) => el.textContent === text)!;
  return { panel, copied, root, shown, byText };
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('floating panel', () => {
  it('is mounted hidden with the id the stylesheet targets, and stays hidden while idle', () => {
    const { panel, root, shown } = setup();
    expect(root.parentElement).toBe(document.body);
    expect(PANEL_ID).toBe('meetup-panel');
    expect(shown(root)).toBe(false);
    panel.render(idle);
    expect(shown(root)).toBe(false);
  });

  it('shows live status with a board link that opens in a new tab', () => {
    const { panel, root, shown, byText } = setup();
    panel.render(live);
    expect(shown(root)).toBe(true);
    expect(root.textContent).toContain('meet-up: Live · 3 lines sent');
    const link = byText('Open board') as HTMLAnchorElement;
    expect(shown(link)).toBe(true);
    expect(link.getAttribute('href')).toBe(live.url);
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener');
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'http://b.test/#/m/m1/k', 'not a url', 'ftp://b.test/x'])(
    'offers no link at all for %j (third audit, X2)',
    (url) => {
      const { panel, root, shown, byText } = setup();
      panel.render(live);
      panel.render({ ...live, url });
      expect(shown(byText('Open board'))).toBe(false);
      expect(shown(byText('Copy link'))).toBe(false);
      expect(byText('Open board').hasAttribute('href')).toBe(false);
      expect(shown(root)).toBe(true);
    },
  );

  it('links to a board on the local machine over plain http', () => {
    const { panel, shown, byText } = setup();
    panel.render({ ...live, url: 'http://localhost:8787/#/m/m1/k' });
    expect(shown(byText('Open board'))).toBe(true);
    expect(byText('Open board').getAttribute('href')).toBe('http://localhost:8787/#/m/m1/k');
  });

  it('copies the board link of the latest status', () => {
    const { panel, copied, byText } = setup();
    panel.render({ ...live, url: 'old-link' });
    panel.render(live);
    byText('Copy link').click();
    expect(copied).toEqual([live.url]);
  });

  it('offers exactly one link: open it or copy it (there is no view-only link)', () => {
    const { panel, root } = setup();
    panel.render(live);
    expect([...root.querySelectorAll('a, button')].map((element) => element.textContent)).toEqual(['Open board', 'Copy link']);
  });

  it('keeps the link available after the meeting ended', () => {
    const { panel, root, shown, byText } = setup();
    panel.render({ ...live, phase: 'ended' });
    expect(root.textContent).toContain('meet-up: Ended · 3 lines sent');
    expect(shown(byText('Open board'))).toBe(true);
  });

  it('shows an error even while idle, without offering links that do not exist', () => {
    const { panel, root, shown, byText } = setup();
    panel.render({ ...idle, error: 'create meeting failed: HTTP 401' });
    expect(shown(root)).toBe(true);
    expect(root.textContent).toContain('meet-up: Waiting for a recording · 0 lines sent');
    expect(root.textContent).toContain('create meeting failed: HTTP 401');
    expect(shown(byText('Open board'))).toBe(false);
    expect(shown(byText('Copy link'))).toBe(false);
  });

  it('clears the error and hides again when back to a clean idle state', () => {
    const { panel, root, shown } = setup();
    panel.render({ ...live, error: 'boom' });
    expect(root.textContent).toContain('boom');
    panel.render(live);
    expect(root.textContent).not.toContain('boom');
    panel.render(idle);
    expect(shown(root)).toBe(false);
  });

  it('shows a live panel even if it carries an error', () => {
    const { panel, root, shown } = setup();
    panel.render({ ...live, error: 'push segments failed: HTTP 500' });
    expect(shown(root)).toBe(true);
  });
});
