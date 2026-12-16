import { repositoryContract } from '../core/repositories.contract.test.helper.js';
import { FixedClock, MemoryConfigStore, MemoryConnectionRepository, MemoryMeetingRepository } from './memory.js';

repositoryContract('in-memory fakes', async () => {
  const connections = new MemoryConnectionRepository();
  const clock = new FixedClock();
  return { meetings: new MemoryMeetingRepository(connections), connections, config: new MemoryConfigStore(clock), clock };
});
