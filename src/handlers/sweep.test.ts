import { describe, expect, it } from 'vitest';
import { handler, makeSweepHandler } from './sweep.js';

describe('sweep handler', () => {
  it('runs one sweep and reports how many meetings it created', async () => {
    let sweeps = 0;
    const run = makeSweepHandler(async () => ({
      sweep: async () => {
        sweeps++;
        return [
          { meetingId: 'm1', editUrl: 'e1', viewUrl: 'v1' },
          { meetingId: 'm2', editUrl: 'e2', viewUrl: 'v2' },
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
