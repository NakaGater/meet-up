import { describe, expect, it } from 'vitest';
import { makeTickHandler } from './tick.js';
import { ADMIN_KEY, createWorld, handleOf, notionMeeting, sqsEvent, tickBody, type Handle, type World } from '../local/lambda-world.test.helper.js';

/** The tick Lambda on the real application and in-memory ports; `deliver` plays one SQS batch. */
function setup() {
  const w = createWorld();
  const run = makeTickHandler(w.appOf, w.log);
  const deliver = (...bodies: string[]) => run(sqsEvent(...bodies));
  return { w, run, deliver };
}

const chars = (n: number): string => 'あ'.repeat(n);
const fact = (text: string) => ({ ops: [{ op: 'add' as const, kind: 'fact' as const, text }] });

const boardOf = async (w: World, m: Handle) => (await w.app.getSnapshot(m.id, m.key)).items.map((item) => `${item.kind}:${item.text}`);

/** A push meeting created by the admin; its first tick message is taken off the queue and returned. */
async function pushMeeting(w: World) {
  const m = handleOf(await w.app.createMeetingManually(ADMIN_KEY, { title: 'Standup' }));
  const [firstTick] = w.scheduler.drain();
  if (!firstTick) throw new Error('no first tick');
  return { ...m, firstTick };
}

describe('tick handler: a meeting whose source is a Slack huddle', () => {
  function slackSetup() {
    const { slackSim } = createWorld();
    const w = createWorld({ slackSigningSecret: slackSim.signingSecret, slackTeamId: slackSim.teamId, slackAppId: slackSim.appId });
    const run = makeTickHandler(w.appOf, w.log);
    return { w, deliver: (...bodies: string[]) => run(sqsEvent(...bodies)) };
  }

  it('reads the huddle transcript on every tick, puts what the summarizer made of it on the board, and ends after the huddle', async () => {
    const { w, deliver } = slackSetup();
    const ref = w.slackSim.startHuddle({ name: 'Design review' });
    const body = JSON.stringify(w.slackSim.event(ref));
    const signed = w.slackSim.sign(body);
    await w.app.handleSlackEvent(body, signed['x-slack-request-timestamp'], signed['x-slack-signature']);
    const [id] = await w.meetings.listLiveMeetingIds();
    const [firstTick] = w.scheduler.drain();
    if (!id || !firstTick) throw new Error('the huddle got no meeting');

    w.slackSim.say(ref, chars(600), 'Ann');
    w.summarizer.enqueue(fact('金曜にリリース'));
    expect(await deliver(tickBody(firstTick))).toEqual({ batchItemFailures: [] });
    expect(w.summarizer.inputs[0]).toMatchObject({ meetingTitle: 'Design review', newSegments: [{ speaker: 'Ann', text: chars(600) }] });
    expect((await w.meetings.listItems(id)).map((item) => `${item.kind}:${item.text}`)).toEqual(['fact:金曜にリリース']);

    w.slackSim.endHuddle(ref);
    let rounds = 0;
    while ((await w.meetings.getMeeting(id))?.status === 'live') {
      const [next] = w.scheduler.drain();
      if (!next || (rounds += 1) > 200) throw new Error('the meeting never ended');
      w.clock.advance(next.delaySeconds);
      expect(await deliver(tickBody(next))).toEqual({ batchItemFailures: [] });
    }
    expect(await w.meetings.getMeeting(id)).toMatchObject({ status: 'ended', sourceEndedAt: expect.stringMatching(/^20/) });
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.notion.calls).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });
});

describe('tick handler: a tick for a live meeting', () => {
  it('advances the board with what the summarizer made of the new transcript, and schedules the next tick', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600), 'Ann');
    w.summarizer.enqueue(fact('金曜にリリース'));

    expect(await deliver(tickBody(m.firstTick))).toEqual({ batchItemFailures: [] });

    expect(await boardOf(w, m)).toEqual(['fact:金曜にリリース']);
    expect(w.summarizer.inputs[0]?.newSegments).toMatchObject([{ speaker: 'Ann', text: chars(600) }]);
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.revision).toBe(1);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.log.entries).toEqual([]);
  });

  it('keeps the chain going: each scheduled tick, delivered later, makes progress', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    w.summarizer.enqueue(fact('one'), fact('two'));
    for (const [round, text] of ['one', 'two'].entries()) {
      w.notion.appendTranscript('blk', chars(600) + round, 'Ann');
      const [next] = round === 0 ? [m.firstTick] : w.scheduler.drain();
      if (!next) throw new Error('chain broke');
      w.clock.advance(15);
      expect(await deliver(tickBody(next))).toEqual({ batchItemFailures: [] });
      expect(await boardOf(w, m)).toContain(`fact:${text}`);
    }
    expect(await boardOf(w, m)).toEqual(['fact:one', 'fact:two']);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 2 }]);
  });

  it('pushes the new board to the people who have it open', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    await w.app.wsMessage('c1', JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: 'Ann' }));
    w.notion.appendTranscript('blk', chars(600), 'Ann');
    w.summarizer.enqueue(fact('decided'));
    await deliver(tickBody(m.firstTick));
    expect(w.broadcaster.messagesFor('c1').filter((message) => message.type === 'patch')).toMatchObject([{ revision: 1, items: [{ text: 'decided' }] }]);
  });

  it('ends a meeting that was asked to end, and then schedules no further tick', async () => {
    const { w, deliver } = setup();
    const m = await pushMeeting(w);
    await w.app.endMeeting(m.id, m.key);
    w.scheduler.drain();
    expect(await deliver(tickBody(m.firstTick))).toEqual({ batchItemFailures: [] });
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.status).toBe('ended');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('is content with a tick for a meeting that is gone (deleted since it was queued)', async () => {
    const { w, deliver } = setup();
    const m = await pushMeeting(w);
    await w.app.deleteMeeting(m.id, m.key);
    expect(await deliver(tickBody(m.firstTick))).toEqual({ batchItemFailures: [] });
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([]);
  });
});

describe('tick handler: duplicate and stale messages', () => {
  it('acts on a tick message only once, however often SQS delivers it', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600), 'Ann');
    w.summarizer.enqueue(fact('once'), fact('twice?'));

    await deliver(tickBody(m.firstTick));
    const after = await w.meetings.getMeeting(m.id);
    w.scheduler.drain();
    w.notion.appendTranscript('blk', chars(600), 'Ann');

    // The same message, in a later batch and twice in one batch.
    expect(await deliver(tickBody(m.firstTick))).toEqual({ batchItemFailures: [] });
    expect(await deliver(tickBody(m.firstTick), tickBody(m.firstTick))).toEqual({ batchItemFailures: [] });

    expect(await w.meetings.getMeeting(m.id)).toEqual(after);
    expect(await boardOf(w, m)).toEqual(['fact:once']);
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('drops messages that are stale or from the future without touching the meeting or reporting a failure', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    await deliver(tickBody(m.firstTick));
    w.scheduler.drain();
    const after = await w.meetings.getMeeting(m.id);
    w.clock.advance(100);
    const result = await deliver(...[0, 2, 5].map((seq) => tickBody({ meetingId: m.id, seq })));
    expect(result).toEqual({ batchItemFailures: [] });
    expect(await w.meetings.getMeeting(m.id)).toEqual(after);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('of two copies in one batch, the first does the work and the second is dropped', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    expect(await deliver(tickBody(m.firstTick), tickBody(m.firstTick))).toEqual({ batchItemFailures: [] });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
  });
});

describe('tick handler: a failing summarizer', () => {
  it('does not lose the batch or the transcript: no message is reported, the chain goes on, the next try succeeds', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600), 'Ann');
    w.summarizer.enqueue(new Error('model overloaded'), fact('recovered'));

    expect(await deliver(tickBody(m.firstTick))).toEqual({ batchItemFailures: [] });
    expect(await boardOf(w, m)).toEqual([]);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, orgId: 'default', error: 'Error' } }]);
    // Not even the cause is logged: it may quote meeting content.
    expect(JSON.stringify(w.log.entries)).not.toContain('overloaded');

    // After the back-off the same transcript is summarized.
    w.clock.advance(120);
    expect(await deliver(tickBody({ meetingId: m.id, seq: 1 }))).toEqual({ batchItemFailures: [] });
    expect(await boardOf(w, m)).toEqual(['fact:recovered']);
    expect(w.summarizer.inputs.map((input) => input.newSegments.length)).toEqual([1, 1]);
  });

  it('keeps processing the other meetings of the batch', async () => {
    const { w, deliver } = setup();
    const a = await notionMeeting(w);
    const b = await pushMeeting(w);
    await w.app.ingestSegments(b.id, b.key, [{ sourceId: 's1', speaker: 'Bob', text: chars(600) }]);
    w.notion.appendTranscript('blk', chars(600), 'Ann');
    w.summarizer.enqueue(new Error('boom'), fact('for B'));
    expect(await deliver(tickBody(a.firstTick), tickBody(b.firstTick))).toEqual({ batchItemFailures: [] });
    expect(await boardOf(w, a)).toEqual([]);
    expect(await boardOf(w, b)).toEqual(['fact:for B']);
    expect(w.scheduler.ticks.map((tick) => tick.meetingId).sort()).toEqual([a.id, b.id].sort());
  });
});

describe('tick handler: partial batch failure', () => {
  /** The queue refuses the successor of one meeting's tick. */
  function queueFailsFor(w: World, meetingId: string): { recover(): void } {
    const original = w.scheduler.scheduleTick.bind(w.scheduler);
    let broken = true;
    w.scheduler.scheduleTick = async (id, delay, seq) => {
      if (broken && id === meetingId) throw new Error('sqs down');
      return original(id, delay, seq);
    };
    return { recover: () => void (broken = false) };
  }

  it('reports only the message that failed, still processes the rest, and accepts its redelivery later', async () => {
    const { w, deliver } = setup();
    const a = await notionMeeting(w);
    const b = await pushMeeting(w);
    const c = handleOf(await w.app.createMeetingManually(ADMIN_KEY, { title: 'Third' }));
    const [cTick] = w.scheduler.drain();
    if (!cTick) throw new Error('no tick');
    const queue = queueFailsFor(w, b.id);

    const result = await deliver(tickBody(a.firstTick), tickBody(b.firstTick), tickBody(cTick));

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-2' }] });
    expect(w.scheduler.ticks.map((tick) => tick.meetingId).sort()).toEqual([a.id, c.id].sort());
    expect(w.log.entries).toEqual([{ level: 'error', message: 'tick failed', data: { messageId: 'msg-2', error: 'Error: sqs down' } }]);

    // SQS redelivers msg-2 once its visibility timeout passed (the lease of the claimed tick has run out).
    queue.recover();
    w.clock.advance(150);
    expect(await deliver(tickBody(b.firstTick))).toEqual({ batchItemFailures: [] });
    expect(w.scheduler.ticks.map((tick) => tick.meetingId)).toContain(b.id);
  });

  it('ignores a redelivery while the failed tick may still be running (its lease), and takes it up once the lease ran out', async () => {
    const { w, deliver } = setup();
    const b = await pushMeeting(w);
    const queue = queueFailsFor(w, b.id);
    expect(await deliver(tickBody(b.firstTick))).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });
    queue.recover();
    w.clock.advance(149);
    // Dropped silently: it may still be running.
    expect(await deliver(tickBody(b.firstTick))).toEqual({ batchItemFailures: [] });
    expect(w.scheduler.ticks).toEqual([]);
    w.clock.advance(1);
    expect(await deliver(tickBody(b.firstTick))).toEqual({ batchItemFailures: [] });
    expect(w.scheduler.ticks).toMatchObject([{ meetingId: b.id, seq: 1 }]);
  });

  it('reports malformed messages as failures without letting them stop the batch', async () => {
    const { w, deliver } = setup();
    const m = await notionMeeting(w);
    const result = await deliver(
      'not json',
      '{"meetingId":42,"seq":1}',
      '{}',
      tickBody(m.firstTick),
      '{"meetingId":"m5"}',
      '{"meetingId":"m6","seq":"6"}',
      'null',
    );
    expect(result).toEqual({
      batchItemFailures: [1, 2, 3, 5, 6, 7].map((n) => ({ itemIdentifier: `msg-${n}` })).filter((item) => item.itemIdentifier !== 'msg-4'),
    });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    const errors = w.log.entries.filter((entry) => entry.level === 'error');
    expect(errors.map((entry) => entry.data?.messageId)).toEqual(['msg-1', 'msg-2', 'msg-3', 'msg-5', 'msg-6', 'msg-7']);
    expect(errors[1]?.data?.error).toBe('Error: tick message has no meetingId');
    expect(errors[3]?.data?.error).toBe('Error: tick message has no seq');
  });

  it('handles an empty batch', async () => {
    const { deliver } = setup();
    expect(await deliver()).toEqual({ batchItemFailures: [] });
  });
});
