import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { TickScheduler } from '../core/ports.js';

/** SQS per-message delay limit. */
const MAX_DELAY_SECONDS = 900;

export class SqsTickScheduler implements TickScheduler {
  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async scheduleTick(meetingId: string, delaySeconds: number, seq: number): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify({ meetingId, seq }),
        DelaySeconds: Math.min(MAX_DELAY_SECONDS, Math.max(0, delaySeconds)),
      }),
    );
  }
}
