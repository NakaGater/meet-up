// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { createPanel, PANEL_ID } from './panel.js';
import type { Status } from './session.js';

const idle: Status = { phase: 'idle', editUrl: '', viewUrl: '', sent: 0, error: '' };
const live: Status = { phase: 'live', editUrl: 'https://b.test/#/m/m1/e', viewUrl: 'https://b.test/#/m/m1/v', sent: 3, error: '' };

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
    expect(link.getAttribute('href')).toBe(live.editUrl);
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener');
  });

  it('copies the edit and view links of the latest status', () => {
    const { panel, copied, byText } = setup();
    panel.render({ ...live, editUrl: 'old-edit', viewUrl: 'old-view' });
    panel.render(live);
    byText('Copy edit link').click();
    byText('Copy view link').click();
    expect(copied).toEqual([live.editUrl, live.viewUrl]);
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
    expect(shown(byText('Copy edit link'))).toBe(false);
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
