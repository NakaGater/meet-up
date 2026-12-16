import { afterAll, beforeAll } from 'vitest';
import { repositoryContract } from '../core/repositories.contract.test.helper.js';
import { FixedClock } from '../local/memory.js';
import { DynamoConfigStore, DynamoConnectionRepository, DynamoMeetingRepository } from './dynamo.js';
import { startEngine, type TestEngine } from './dynalite.test.helper.js';

let engine: TestEngine;
beforeAll(async () => {
  engine = await startEngine();
});
afterAll(async () => {
  await engine.close();
});

repositoryContract('DynamoDB adapter on dynalite', async () => {
  const { doc, table } = await engine.newTable();
  const clock = new FixedClock();
  return {
    meetings: new DynamoMeetingRepository(doc, table, clock, 90 * 24 * 3600),
    connections: new DynamoConnectionRepository(doc, table, clock),
    config: new DynamoConfigStore(doc, table, clock),
    clock,
  };
});
