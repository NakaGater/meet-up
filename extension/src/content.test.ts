// @vitest-environment jsdom
// Smoke test of the real entry files wired together (content script <-> background) over a fake chrome API.
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('detects a recording on the page, creates a board, pushes lines and shows the link', async () => {
  vi.useFakeTimers();
  const requests: Array<{ url: string; auth: string; body: unknown }> = [];
  const listeners: Array<(message: unknown, sender: unknown, respond: (response: unknown) => void) => unknown> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, auth: (init.headers as Record<string, string>).authorization!, body: JSON.parse(String(init.body)) });
    return url.endsWith('/api/meetings')
      ? new Response(JSON.stringify({ meetingId: 'm1', url: 'https://api.test/#/m/m1/ek' }), { status: 201 })
      : new Response('{"accepted":1}', { status: 200 });
  });
  const storageReads: unknown[] = [];
  const accessLevels: unknown[] = [];
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (keys: unknown) => {
          storageReads.push(keys);
          return { settings: { apiBase: 'https://api.test/', selectors: { root: '.m', recording: '.rec', line: '.l', title: '' } }, pushToken: 'push-token' };
        },
        setAccessLevel: async (options: unknown) => void accessLevels.push(options),
      },
    },
    runtime: {
      id: 'this-extension',
      onMessage: { addListener: (listener: (typeof listeners)[number]) => listeners.push(listener) },
      sendMessage: (message: unknown) =>
        new Promise((resolve) => listeners[0]!(message, { id: 'this-extension', url: 'https://www.notion.so/p', tab: { url: 'https://www.notion.so/p' } }, resolve)),
    },
  });
  document.title = 'Sync';
  document.body.innerHTML = '<div class="m"><div class="l" data-block-id="b1">Alice: hi</div></div>';

  await import('./background.js');
  // Third audit, X1: the background closes the storage to content scripts ...
  expect(accessLevels).toEqual([{ accessLevel: 'TRUSTED_CONTEXTS' }]);
  expect(storageReads).toEqual([]);
  await import('./content.js');
  await vi.advanceTimersByTimeAsync(100);
  expect(requests).toEqual([]);
  // ... and the content script got its (non-secret) settings from the background, which read the storage once for it.
  expect(storageReads).toEqual([['settings', 'pushToken']]);

  document.querySelector('.m')!.insertAdjacentHTML('beforeend', '<i class="rec"></i>');
  await vi.advanceTimersByTimeAsync(1500);

  expect(requests).toEqual([
    { url: 'https://api.test/api/meetings', auth: 'Bearer push-token', body: { title: 'Sync' } },
    { url: 'https://api.test/api/meetings/m1/segments', auth: 'Bearer ek', body: { segments: [{ sourceId: 'b1', speaker: 'Alice', text: 'hi' }] } },
  ]);
  const panel = document.getElementById('meetup-panel')!;
  expect(panel.hidden).toBe(false);
  expect(panel.textContent).toContain('Live · 1 lines sent');
  expect(panel.querySelector('a')!.getAttribute('href')).toBe('https://api.test/#/m/m1/ek');
});
