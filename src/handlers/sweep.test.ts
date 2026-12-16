import { describe, expect, it, vi } from 'vitest';
import { handler, makeSweepHandler } from './sweep.js';

// The composition root needs AWS; the entrypoint export is wired to it and only checked for existence here.
vi.mock('./bootstrap.js', () => ({
  getApp: async () => ({}),
  getOriginSecret: async () => '',
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

describe('sweep handler', () => {
  it('runs one sweep and reports how many meetings it created', async () => {
    let sweeps = 0;
    const run = makeSweepHandler(async () => ({
      sweep: async () => {
        sweeps++;
        return [
          { meetingId: 'm1', url: 'u1' },
          { meetingId: 'm2', url: 'u2' },
        ];
      },
    }));
    expect(await run()).toEqual({ created: 2 });
    expect(sweeps).toBe(1);
  });

  it('propagates a failed sweep so the invocation is marked failed', async () => {
    const boom = new Error('notion down');
    const run = makeSweepHandler(async () => ({ sweep: () => Promise.reject(boom) }));
    await expect(run()).rejects.toBe(boom);
  });

  it('exports the Lambda entrypoint', () => {
    expect(handler).toBeTypeOf('function');
  });
});
