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
      ? new Response(JSON.stringify({ meetingId: 'm1', url: 'https://b.test/#/m/m1/ek' }), { status: 201 })
      : new Response('{"accepted":1}', { status: 200 });
  });
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async () => ({
          settings: { apiBase: 'https://api.test/', pushToken: 'push-token', selectors: { root: '.m', recording: '.rec', line: '.l', title: '' } },
        }),
      },
    },
    runtime: {
      id: 'this-extension',
      onMessage: { addListener: (listener: (typeof listeners)[number]) => listeners.push(listener) },
      sendMessage: (message: unknown) => new Promise((resolve) => listeners[0]!(message, { id: 'this-extension' }, resolve)),
    },
  });
  document.title = 'Sync';
  document.body.innerHTML = '<div class="m"><div class="l" data-block-id="b1">Alice: hi</div></div>';

  await import('./background.js');
  await import('./content.js');
  await vi.advanceTimersByTimeAsync(100);
  expect(requests).toEqual([]);

  document.querySelector('.m')!.insertAdjacentHTML('beforeend', '<i class="rec"></i>');
  await vi.advanceTimersByTimeAsync(1500);

  expect(requests).toEqual([
    { url: 'https://api.test/api/meetings', auth: 'Bearer push-token', body: { title: 'Sync' } },
    { url: 'https://api.test/api/meetings/m1/segments', auth: 'Bearer ek', body: { segments: [{ sourceId: 'b1', speaker: 'Alice', text: 'hi' }] } },
  ]);
  const panel = document.getElementById('meetup-panel')!;
  expect(panel.hidden).toBe(false);
  expect(panel.textContent).toContain('Live · 1 lines sent');
  expect(panel.querySelector('a')!.getAttribute('href')).toBe('https://b.test/#/m/m1/ek');
});
