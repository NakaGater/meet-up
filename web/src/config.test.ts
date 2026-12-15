import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const serving = (body: unknown) => {
  const urls: string[] = [];
  return { urls, fetch: async (url: string) => (urls.push(url), { json: async () => body }) };
};
const https = { protocol: 'https:', host: 'board.example' };

describe('loadConfig', () => {
  it('uses the endpoints from ./config.json', async () => {
    const server = serving({ apiBaseUrl: 'https://api.example', wsUrl: 'wss://ws.example/prod' });
    expect(await loadConfig(server.fetch, https)).toEqual({ apiBaseUrl: 'https://api.example', wsUrl: 'wss://ws.example/prod' });
    expect(server.urls).toEqual(['./config.json']);
  });

  it('falls back to the same origin for values that are empty or missing', async () => {
    expect(await loadConfig(serving({ apiBaseUrl: '', wsUrl: '' }).fetch, https)).toEqual({
      apiBaseUrl: '',
      wsUrl: 'wss://board.example/ws',
    });
    expect(await loadConfig(serving({}).fetch, https)).toEqual({ apiBaseUrl: '', wsUrl: 'wss://board.example/ws' });
  });

  it('uses plain ws on a plain http page', async () => {
    const config = await loadConfig(serving({}).fetch, { protocol: 'http:', host: 'localhost:8787' });
    expect(config.wsUrl).toBe('ws://localhost:8787/ws');
  });

  it('falls back when config.json cannot be fetched or is not JSON', async () => {
    const offline = async (): Promise<never> => {
      throw new TypeError('offline');
    };
    expect(await loadConfig(offline, https)).toEqual({ apiBaseUrl: '', wsUrl: 'wss://board.example/ws' });
    const html = async () => ({
      json: async (): Promise<never> => {
        throw new SyntaxError('not json');
      },
    });
    expect(await loadConfig(html, https)).toEqual({ apiBaseUrl: '', wsUrl: 'wss://board.example/ws' });
  });
});
