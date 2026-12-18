import { describe, expect, it } from 'vitest';
import { makeSweepHandler } from './sweep.js';
import { ADMIN_KEY, createWorld, handleOf, notionMeeting, sqsEvent, tickBody, type World } from '../local/lambda-world.test.helper.js';
import { makeTickHandler } from './tick.js';

/** The sweep Lambda on the real application and in-memory ports. */
function setup(overrides: Parameters<typeof createWorld>[0] = {}) {
  const w = createWorld(overrides);
  return { w, run: makeSweepHandler(w.appOf) };
}

const rowsLeft = async (w: World, id: string): Promise<number> =>
  (await w.meetings.listItems(id)).length + (await w.meetings.listEvents(id, 0, 100)).length + (await w.meetings.listSegments(id)).length;

describe('sweep handler: tick chains', () => {
  it('reschedules the tick of a live meeting whose chain died, once it has been silent long enough', async () => {
    const { w, run } = setup();
    const m = await notionMeeting(w);
    // The first tick message is lost: nobody ever delivers it.
    w.clock.advance(314);
    expect(await run()).toEqual({ created: 0 });
    expect(w.scheduler.ticks).toEqual([]);

    w.clock.advance(1);
    expect(await run()).toEqual({ created: 0 });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
  });

  it('brings the meeting back to life: the repeated tick, delivered through the tick Lambda, carries on', async () => {
    const { w, run } = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'あ'.repeat(600), 'Ann');
    w.summarizer.enqueue({ ops: [{ op: 'add', kind: 'fact', text: 'back again' }] });
    w.clock.advance(315);
    await run();

    const queue = makeTickHandler(w.appOf, w.log);
    const resent = w.scheduler.drain();
    expect(await queue(sqsEvent(...resent.map(tickBody)))).toEqual({ batchItemFailures: [] });

    expect((await w.app.getSnapshot(m.id, m.key)).items).toMatchObject([{ text: 'back again' }]);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    // The chain is alive: the next sweep leaves it alone.
    w.clock.advance(60);
    await run();
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('leaves ended meetings alone', async () => {
    const { w, run } = setup();
    const created = handleOf(await w.app.createMeetingManually(ADMIN_KEY, { title: 'Done' }));
    const [first] = w.scheduler.drain();
    await w.app.endMeeting(created.id, created.key);
    w.scheduler.drain();
    await makeTickHandler(w.appOf, w.log)(sqsEvent(tickBody(first as { meetingId: string; seq: number })));
    w.clock.advance(100_000);
    await run();
    expect(w.scheduler.ticks).toEqual([]);
  });
});

describe('sweep handler: meetings the webhook missed', () => {
  it('creates a meeting for a live Notion meeting block and reports how many it created', async () => {
    const { w, run } = setup();
    w.notion.addMeetingBlock({ pageId: 'page-1', blockId: 'blk-1', title: 'Missed one' });
    w.notion.addMeetingBlock({ pageId: 'page-2', blockId: 'blk-2', title: 'Missed two' });
    expect(await run()).toEqual({ created: 2 });
    expect(w.notion.boardLinks.map((link) => link.blockId).sort()).toEqual(['blk-1', 'blk-2']);
    expect(w.scheduler.ticks).toHaveLength(2);
    // Found already: nothing new.
    w.scheduler.drain();
    expect(await run()).toEqual({ created: 0 });
    expect(w.notion.boardLinks).toHaveLength(2);
  });

  it('propagates a failure of the sweep so the invocation is marked failed, after repairing what it could', async () => {
    const { w, run } = setup();
    const m = await notionMeeting(w);
    w.clock.advance(315);
    w.notion.failures.listRecentMeetingBlocks = new Error('notion down');
    await expect(run()).rejects.toThrow('notion down');
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
  });
});

describe('sweep handler: interrupted deletions', () => {
  it('finishes the deletion of a meeting a request could only partly delete, a bounded piece per run', async () => {
    const { w, run } = setup({ deleteRowsPerCall: 4 });
    const m = handleOf(await w.app.createMeetingManually(ADMIN_KEY, { title: 'Big' }));
    w.scheduler.drain();
    for (const text of ['a', 'b', 'c']) await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'note', text });
    await w.app.ingestSegments(m.id, m.key, ['s1', 's2', 's3', 's4'].map((sourceId) => ({ sourceId, speaker: '', text: sourceId })));
    await w.app.deleteMeeting(m.id, m.key);
    expect(await w.meetings.listPendingDeletions()).toEqual([{ meetingId: m.id, orgId: 'default' }]);
    expect(await rowsLeft(w, m.id)).toBe(6);

    expect(await run()).toEqual({ created: 0 });
    expect(await rowsLeft(w, m.id)).toBe(2);
    expect(await w.meetings.listPendingDeletions()).toEqual([{ meetingId: m.id, orgId: 'default' }]);
    await run();
    expect(await rowsLeft(w, m.id)).toBe(0);
    expect(await w.meetings.listPendingDeletions()).toEqual([]);
  });
});
