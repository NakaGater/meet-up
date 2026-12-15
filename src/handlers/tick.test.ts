import type { SQSEvent } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { handler, makeTickHandler } from './tick.js';

const event = (...bodies: string[]): SQSEvent =>
  ({ Records: bodies.map((body, index) => ({ messageId: `msg-${index + 1}`, body })) }) as SQSEvent;

function setup(failing: string[] = []) {
  const ticked: string[] = [];
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const run = makeTickHandler(
    async () => ({
      tick: async (meetingId) => {
        ticked.push(meetingId);
        if (failing.includes(meetingId)) throw new Error(`cannot tick ${meetingId}`);
      },
    }),
    { error: (message, data) => errors.push({ message, data }) },
  );
  return { run, ticked, errors };
}

describe('tick handler', () => {
  it('ticks every meeting named in the batch', async () => {
    const { run, ticked, errors } = setup();
    expect(await run(event('{"meetingId":"m1"}', '{"meetingId":"m2"}'))).toEqual({ batchItemFailures: [] });
    expect(ticked).toEqual(['m1', 'm2']);
    expect(errors).toEqual([]);
  });

  it('reports only the failed messages for redelivery and keeps processing the rest', async () => {
    const { run, ticked, errors } = setup(['m2']);
    const result = await run(event('{"meetingId":"m1"}', '{"meetingId":"m2"}', '{"meetingId":"m3"}'));
    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-2' }] });
    expect(ticked).toEqual(['m1', 'm2', 'm3']);
    expect(errors).toEqual([{ message: 'tick failed', data: { messageId: 'msg-2', error: 'Error: cannot tick m2' } }]);
  });

  it('reports malformed messages as failures without ticking', async () => {
    const { run, ticked, errors } = setup();
    const result = await run(event('not json', '{"meetingId":42}', '{}', '{"meetingId":"m4"}'));
    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-1' }, { itemIdentifier: 'msg-2' }, { itemIdentifier: 'msg-3' }],
    });
    expect(ticked).toEqual(['m4']);
    expect(errors[1]).toEqual({
      message: 'tick failed',
      data: { messageId: 'msg-2', error: 'Error: tick message has no meetingId' },
    });
  });

  it('exports the Lambda entrypoint', () => {
    expect(handler).toBeTypeOf('function');
  });
});
