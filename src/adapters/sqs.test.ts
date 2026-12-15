import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { SqsTickScheduler } from './sqs.js';

// aws-sdk-client-mock's typings lag behind the installed AWS SDK (its runtime API is compatible),
// so the mock is used through this minimal structural view.
interface Stub {
  resolves(output: unknown): Stub;
  resolvesOnce(output: unknown): Stub;
  rejects(error: unknown): Stub;
}
interface AwsMock {
  reset(): void;
  on(command: unknown): Stub;
  calls(): unknown[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandCalls(command: unknown): Array<{ args: [{ input: any }] }>;
}
const mockAws = mockClient as unknown as (client: unknown) => AwsMock;

const sqs = mockAws(SQSClient);
const scheduler = new SqsTickScheduler(sqs as unknown as SQSClient, 'https://sqs.example/q');

beforeEach(() => {
  sqs.reset();
  sqs.on(SendMessageCommand).resolves({});
});

const sent = () => sqs.commandCalls(SendMessageCommand).map((call) => call.args[0].input);

describe('SqsTickScheduler', () => {
  it('enqueues a delayed tick message for the meeting', async () => {
    await scheduler.scheduleTick('m1', 15, 7);
    expect(sent()).toEqual([
      { QueueUrl: 'https://sqs.example/q', MessageBody: JSON.stringify({ meetingId: 'm1', seq: 7 }), DelaySeconds: 15 },
    ]);
  });

  it.each([
    [-5, 0],
    [0, 0],
    [900, 900],
    [901, 900],
    [86_400, 900],
  ])('clamps a delay of %d seconds to %d (SQS limits)', async (requested, expected) => {
    await scheduler.scheduleTick('m1', requested, 0);
    expect(sent()[0]?.DelaySeconds).toBe(expected);
  });
});
