import type { SQSEvent } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { handler, makeTickHandler } from './tick.js';

// The composition root needs AWS; the entrypoint export is wired to it and only checked for existence here.
vi.mock('./bootstrap.js', () => ({
  getApp: async () => ({}),
  getOriginSecret: async () => '',
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

const event = (...bodies: string[]): SQSEvent =>
  ({ Records: bodies.map((body, index) => ({ messageId: `msg-${index + 1}`, body })) }) as SQSEvent;

function setup(failing: string[] = []) {
  const ticked: string[] = [];
  const seqs: number[] = [];
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const run = makeTickHandler(
    async () => ({
      tick: async (meetingId, seq) => {
        ticked.push(meetingId);
        seqs.push(seq);
        if (failing.includes(meetingId)) throw new Error(`cannot tick ${meetingId}`);
      },
    }),
    { error: (message, data) => errors.push({ message, data }) },
  );
  return { run, ticked, seqs, errors };
}

describe('tick handler', () => {
  it('ticks every meeting named in the batch', async () => {
    const { run, ticked, seqs, errors } = setup();
    expect(await run(event('{"meetingId":"m1","seq":0}', '{"meetingId":"m2","seq":41}'))).toEqual({ batchItemFailures: [] });
    expect(ticked).toEqual(['m1', 'm2']);
    expect(seqs).toEqual([0, 41]);
    expect(errors).toEqual([]);
  });

  it('reports only the failed messages for redelivery and keeps processing the rest', async () => {
    const { run, ticked, errors } = setup(['m2']);
    const result = await run(event('{"meetingId":"m1","seq":1}', '{"meetingId":"m2","seq":2}', '{"meetingId":"m3","seq":3}'));
    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-2' }] });
    expect(ticked).toEqual(['m1', 'm2', 'm3']);
    expect(errors).toEqual([{ message: 'tick failed', data: { messageId: 'msg-2', error: 'Error: cannot tick m2' } }]);
  });

  it('reports malformed messages as failures without ticking', async () => {
    const { run, ticked, errors } = setup();
    const result = await run(
      event('not json', '{"meetingId":42,"seq":1}', '{}', '{"meetingId":"m4","seq":4}', '{"meetingId":"m5"}', '{"meetingId":"m6","seq":"6"}'),
    );
    expect(result).toEqual({
      batchItemFailures: [
        { itemIdentifier: 'msg-1' },
        { itemIdentifier: 'msg-2' },
        { itemIdentifier: 'msg-3' },
        { itemIdentifier: 'msg-5' },
        { itemIdentifier: 'msg-6' },
      ],
    });
    expect(ticked).toEqual(['m4']);
    expect(errors[1]).toEqual({
      message: 'tick failed',
      data: { messageId: 'msg-2', error: 'Error: tick message has no meetingId' },
    });
    expect(errors[3]).toEqual({
      message: 'tick failed',
      data: { messageId: 'msg-5', error: 'Error: tick message has no seq' },
    });
  });

  it('exports the Lambda entrypoint', () => {
    expect(handler).toBeTypeOf('function');
  });
});
