import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import type { App } from '../app/app.js';
import type { Logger } from '../core/ports.js';
import { getApp, log } from './bootstrap.js';

function meetingIdOf(body: string): string {
  const { meetingId } = JSON.parse(body) as { meetingId?: unknown };
  if (typeof meetingId !== 'string') throw new Error('tick message has no meetingId');
  return meetingId;
}

/**
 * SQS tick queue -> one poll tick per message. Failed messages are reported individually
 * (partial batch response) so SQS redelivers only those.
 */
export function makeTickHandler(app: () => Promise<Pick<App, 'tick'>>, logger: Pick<Logger, 'error'>) {
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const target = await app();
    const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
    for (const record of event.Records) {
      try {
        await target.tick(meetingIdOf(record.body));
      } catch (error) {
        logger.error('tick failed', { messageId: record.messageId, error: String(error) });
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };
}

export const handler = makeTickHandler(getApp, log);
