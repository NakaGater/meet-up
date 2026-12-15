import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import type { App } from '../app/app.js';
import type { Logger } from '../core/ports.js';
import { getApp, log } from './bootstrap.js';

/** Parses a tick message `{meetingId, seq}` (written by `SqsTickScheduler`). */
function parseTick(body: string): { meetingId: string; seq: number } {
  const { meetingId, seq } = JSON.parse(body) as { meetingId?: unknown; seq?: unknown };
  if (typeof meetingId !== 'string') throw new Error('tick message has no meetingId');
  if (typeof seq !== 'number') throw new Error('tick message has no seq');
  return { meetingId, seq };
}

/**
 * SQS tick queue -> one poll tick per message. Failed messages are reported individually
 * (partial batch response) so SQS redelivers only those. `app.tick` itself decides whether a
 * (re)delivered message is still wanted, so duplicates are harmless.
 */
export function makeTickHandler(app: () => Promise<Pick<App, 'tick'>>, logger: Pick<Logger, 'error'>) {
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const target = await app();
    const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
    for (const record of event.Records) {
      try {
        const { meetingId, seq } = parseTick(record.body);
        await target.tick(meetingId, seq);
      } catch (error) {
        logger.error('tick failed', { messageId: record.messageId, error: String(error) });
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };
}

export const handler = makeTickHandler(getApp, log);
