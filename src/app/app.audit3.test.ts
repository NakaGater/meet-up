/**
 * Third security audit (docs-src/CONTRACT-V2.md, "Addendum: third audit"): each test plays the attack of
 * one finding against the app, through its public use cases, on the in-memory ports.
 */
import { describe, expect, it } from 'vitest';
import type { HumanOp, Meeting } from '../core/types.js';
import { createMemoryWorld } from '../local/memory.js';
import { createApp } from './app.js';
import type { CreatedMeeting } from './app.js';
import { defaultConfig } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

const ADMIN = 'admin-secret-0123456789-0123456789';
const PAGE = '11111111-2222-4333-8444-555555555555';
const EAGER = { minChars: 1, maxWaitSeconds: 0 };

function setup(overrides: Partial<AppConfig> = {}) {
  const world = createMemoryWorld();
  const config = defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN, ...overrides });
  return { ...world, world, app: createApp(world, config) };
}
type World = ReturnType<typeof setup>;

interface Handle {
  id: string;
  key: string;
}

function handle(created: CreatedMeeting | undefined): Handle {
  if (!created) throw new Error('expected a meeting to be created');
  return { id: created.meetingId, key: created.url.slice(created.url.lastIndexOf('/') + 1) };
}

async function pushMeeting(w: World): Promise<Handle> {
  const created = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
  w.scheduler.drain();
  return handle(created);
}

async function notionMeeting(w: World): Promise<Handle> {
  w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly' });
  const [created] = await w.app.detectPage(PAGE);
  w.scheduler.drain();
  return handle(created);
}

async function stored(w: World, id: string): Promise<Meeting> {
  const meeting = await w.meetings.getMeeting(id);
  if (!meeting) throw new Error(`meeting ${id} is not stored`);
  return meeting;
}

async function tick(w: World, id: string): Promise<void> {
  await w.app.tick(id, (await stored(w, id)).tickSeq);
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
  return 'ok';
}

const note = (text: string): HumanOp => ({ op: 'add', kind: 'note', text }) as HumanOp;

async function connect(w: World, m: Handle, connectionId: string): Promise<void> {
  await w.app.wsMessage(connectionId, JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: connectionId }));
  w.broadcaster.sent.length = 0;
}

const PING = JSON.stringify({ type: 'ping' });
const presence = (x: number): string => JSON.stringify({ type: 'presence', cursor: { x, y: 0 }, selection: '' });

describe('R1: the frames of an authenticated connection are metered', () => {
  async function room(overrides: Partial<AppConfig> = {}) {
    const w = setup(overrides);
    const m = await pushMeeting(w);
    await connect(w, m, 'ann');
    await connect(w, m, 'bob');
    // The next 10-second window: the frames of the handshake are behind us.
    w.clock.advance(10);
    return { w, m };
  }
  const send = async (w: World, frame: string, times: number): Promise<void> => {
    for (let n = 0; n < times; n += 1) await w.app.wsMessage('ann', frame);
  };

  it('closes a connection that sends more than 30 frames within one 10-second window', async () => {
    const { w } = await room();
    await send(w, PING, 30);
    expect(w.broadcaster.closed).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
    await w.app.wsMessage('ann', PING);
    expect(w.broadcaster.closed).toEqual(['ann']);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toMatchObject([{ data: { connectionId: 'ann' } }]);
    // Whoever else is connected is not affected.
    await w.app.wsMessage('bob', PING);
    expect(w.broadcaster.closed).toEqual(['ann']);
  });

  it('plays the audit: 5,000 frames on one authenticated connection end at the 31st', async () => {
    const { w } = await room();
    let closedAt = 0;
    for (let n = 1; n <= 5000 && closedAt === 0; n += 1) {
      await w.app.wsMessage('ann', n % 2 === 0 ? PING : presence(n));
      if (w.broadcaster.closed.length > 0) closedAt = n;
    }
    expect(closedAt).toBe(31);
  });

  it('relays nothing of a frame that is over the budget', async () => {
    const { w } = await room();
    await send(w, PING, 30);
    await w.app.wsMessage('ann', presence(1));
    expect(w.broadcaster.messagesFor('bob')).toEqual([]);
    expect(w.broadcaster.closed).toEqual(['ann']);
  });

  it('counts per window: windows start at multiples of 10 seconds, and each has the full budget', async () => {
    const { w } = await room();
    w.clock.advanceMs(9_999);
    await send(w, PING, 30);
    w.clock.advanceMs(1);
    await send(w, PING, 30);
    w.clock.advanceMs(9_999);
    expect(w.broadcaster.closed).toEqual([]);
    await w.app.wsMessage('ann', PING);
    expect(w.broadcaster.closed).toEqual(['ann']);
  });

  it('counts a frame that is not a well-formed message twice', async () => {
    const { w } = await room();
    await send(w, 'garbage', 15);
    expect(w.broadcaster.closed).toEqual([]);
    await w.app.wsMessage('ann', PING);
    expect(w.broadcaster.closed).toEqual(['ann']);
  });

  it('counts a repeated auth frame like any other well-formed frame, and ignores it', async () => {
    const { w, m } = await room();
    const auth = JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: 'again' });
    await send(w, auth, 30);
    expect(w.broadcaster.closed).toEqual([]);
    expect(w.broadcaster.sent).toEqual([]);
    await w.app.wsMessage('ann', auth);
    expect(w.broadcaster.closed).toEqual(['ann']);
  });

  it('never closes a client that behaves: one presence per second and a ping every 4 minutes, for an hour', async () => {
    const { w } = await room();
    for (let second = 0; second < 3600; second += 1) {
      await w.app.wsMessage('ann', presence(second));
      if (second % 240 === 0) await w.app.wsMessage('ann', PING);
      w.clock.advance(1);
    }
    expect(w.broadcaster.closed).toEqual([]);
    expect(w.broadcaster.messagesFor('bob')).toHaveLength(3600);
  });

  it('even leaves a client alone that sends presence three times as often', async () => {
    const { w } = await room();
    for (let n = 0; n < 300; n += 1) {
      await w.app.wsMessage('ann', presence(n));
      w.clock.advanceMs(334);
    }
    expect(w.broadcaster.closed).toEqual([]);
  });

  it('gets the connection with the count: an authenticated frame costs one store call and no read', async () => {
    const { w } = await room();
    const calls: string[] = [];
    for (const name of ['getConnection', 'countFrame', 'countUnauthenticated', 'listConnections'] as const) {
      const original = (w.connections[name] as (...args: never[]) => Promise<unknown>).bind(w.connections);
      (w.connections as unknown as Record<string, unknown>)[name] = async (...args: never[]) => {
        calls.push(name);
        return original(...args);
      };
    }
    await w.app.wsMessage('ann', PING);
    expect(calls).toEqual(['countFrame']);
    calls.length = 0;
    await w.app.wsMessage('ann', presence(1));
    expect(calls).toEqual(['countFrame', 'listConnections']);
  });

  it('does not count an oversized frame, which costs the connection anyway', async () => {
    const { w } = await room();
    let counted = 0;
    const countFrame = w.connections.countFrame.bind(w.connections);
    w.connections.countFrame = async (...args) => {
      counted += 1;
      return countFrame(...args);
    };
    await w.app.wsMessage('ann', 'x'.repeat(1025));
    expect(counted).toBe(0);
    expect(w.broadcaster.closed).toEqual(['ann']);
  });

  it('gives a connection that is not registered no budget of this kind: it has its three frames to authenticate', async () => {
    const { w } = await room();
    for (let n = 0; n < 3; n += 1) await w.app.wsMessage('stranger', PING);
    expect(w.broadcaster.closed).toEqual(['stranger']);
    expect(await w.connections.getConnection('stranger')).toBeUndefined();
  });
});

describe('R2: a long transcript does not let a paced writer starve the tick', () => {
  /**
   * The audit's simulation. Every read of the meeting and every commit costs `baseMs` of (simulated)
   * time, a read of the transcript `transcriptMs`. A key holder commits one op at every multiple of
   * 50 ms (20 per second, the allowed rate): it wins against the tick whenever one of its slots lies
   * between the tick's read of the meeting and the tick's commit.
   */
  async function simulate(transcriptMs: number, baseMs: number) {
    const w = setup({ summarize: EAGER });
    const m = await notionMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Mallory', note('n'));
    w.notion.appendTranscript('blk', 'hello world this is a line', 'A');
    const repo = w.meetings;
    let attacking = false;
    let lastRead = 0;
    let transcriptReads = 0;
    const adversary: Record<string, number> = {};
    const getMeeting = repo.getMeeting.bind(repo);
    repo.getMeeting = async (id) => {
      if (!attacking) {
        w.clock.advanceMs(baseMs);
        lastRead = Date.parse(w.clock.now());
      }
      return getMeeting(id);
    };
    const listSegments = repo.listSegments.bind(repo);
    repo.listSegments = async (id) => {
      transcriptReads += 1;
      w.clock.advanceMs(transcriptMs);
      return listSegments(id);
    };
    const commit = repo.commit.bind(repo);
    repo.commit = async (...args) => {
      if (!attacking) {
        w.clock.advanceMs(baseMs);
        if (Math.floor(Date.parse(w.clock.now()) / 50) > Math.floor(lastRead / 50)) {
          attacking = true;
          const result = await codeOf(w.app.applyOp(m.id, m.key, 'Mallory', { op: 'move', id: 'i1', pos: { x: lastRead, y: 0 } }));
          adversary[result] = (adversary[result] ?? 0) + 1;
          attacking = false;
        }
      }
      return commit(...args);
    };
    await tick(w, m.id);
    const errors = w.log.entries.filter((entry) => entry.level === 'error');
    return { w, m, errors, adversary, transcriptReads };
  }

  it.each([30, 45, 60, 150, 1000])('stores the transcript although reading it takes %i ms and ops arrive 20 times a second', async (transcriptMs) => {
    const { w, m, errors, adversary, transcriptReads } = await simulate(transcriptMs, 5);
    expect(errors).toEqual([]);
    expect((await stored(w, m.id)).lastSeq).toBe(1);
    expect(await w.meetings.listSegments(m.id)).toMatchObject([{ seq: 1, text: 'hello world this is a line' }]);
    // The adversary did get its ops in; the tick read the transcript once to store it (and once more to digest it).
    expect(adversary.ok).toBeGreaterThan(0);
    expect(transcriptReads).toBeLessThanOrEqual(3);
  });

  it('reads the transcript again when someone else stored transcript in between, so that nothing is stored twice', async () => {
    const w = setup({ maxOpsPerSecond: 1000 });
    const m = await pushMeeting(w);
    const line = (sourceId: string) => ({ sourceId, speaker: '', text: `text of ${sourceId}` });
    const commit = w.meetings.commit.bind(w.meetings);
    let raced = false;
    w.meetings.commit = async (...args) => {
      if (!raced) {
        raced = true;
        // Another request stores `b` (and its segment) while ours is between its read and its commit.
        expect(await w.app.ingestSegments(m.id, m.key, [line('b')])).toEqual({ accepted: 1 });
      }
      return commit(...args);
    };
    expect(await w.app.ingestSegments(m.id, m.key, [line('b'), line('a')])).toEqual({ accepted: 1 });
    expect(await w.meetings.listSegments(m.id)).toEqual([
      { seq: 1, ...line('b') },
      { seq: 2, ...line('a') },
    ]);
    expect((await stored(w, m.id)).lastSeq).toBe(2);
  });

  it('does not read the transcript again for an attempt that an op made necessary', async () => {
    const w = setup({ maxOpsPerSecond: 1000 });
    const m = await pushMeeting(w);
    let reads = 0;
    const listSegments = w.meetings.listSegments.bind(w.meetings);
    w.meetings.listSegments = async (id) => {
      reads += 1;
      return listSegments(id);
    };
    const commit = w.meetings.commit.bind(w.meetings);
    let races = 3;
    w.meetings.commit = async (...args) => {
      if (races > 0) {
        races -= 1;
        const inner = w.meetings.commit;
        w.meetings.commit = commit;
        await w.app.applyOp(m.id, m.key, 'Ann', note(`n${races}`));
        w.meetings.commit = inner;
      }
      return commit(...args);
    };
    expect(await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: 'x' }])).toEqual({ accepted: 1 });
    expect(reads).toBe(1);
  });
});

describe('R4: transcript text and speakers are stored without invisible characters', () => {
  const DIRTY_TEXT = 'pay‮ 000,1$ \u0000to​ me\nnext\u0007 line ';
  const CLEAN_TEXT = 'pay 000,1$ to me\nnext line';
  const DIRTY_SPEAKER = '‮Ann\u0000\n‍';

  it('cleans what the extension pushes, and serves it clean', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect(await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: DIRTY_SPEAKER, text: DIRTY_TEXT }])).toEqual({ accepted: 1 });
    const clean = [{ seq: 1, sourceId: 's1', speaker: 'Ann', text: CLEAN_TEXT }];
    expect(await w.meetings.listSegments(m.id)).toEqual(clean);
    expect(await w.app.getTranscript(m.id, m.key)).toEqual({ segments: clean, more: false });
  });

  it('takes the same dirty segment again for what it is: nothing new', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const dirty = [{ sourceId: 's1', speaker: DIRTY_SPEAKER, text: DIRTY_TEXT }];
    await w.app.ingestSegments(m.id, m.key, dirty);
    expect(await w.app.ingestSegments(m.id, m.key, dirty)).toEqual({ accepted: 0 });
    expect(await w.meetings.listSegments(m.id)).toHaveLength(1);
  });

  it('cleans what is fetched from Notion, tick after tick, and hands the model the clean text', async () => {
    const w = setup({ summarize: EAGER });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', DIRTY_TEXT, DIRTY_SPEAKER);
    await tick(w, m.id);
    await tick(w, m.id);
    expect(await w.meetings.listSegments(m.id)).toEqual([{ seq: 1, sourceId: 'blk-s1', speaker: 'Ann', text: CLEAN_TEXT }]);
    expect((await stored(w, m.id)).lastSeq).toBe(1);
    expect(w.summarizer.inputs[0]?.newSegments).toEqual([{ seq: 1, sourceId: 'blk-s1', speaker: 'Ann', text: CLEAN_TEXT }]);
  });
});

describe('Deleting a large meeting can be interrupted', () => {
  async function large(w: World): Promise<Handle> {
    const m = await pushMeeting(w);
    for (const text of ['a', 'b', 'c']) await w.app.applyOp(m.id, m.key, 'Ann', note(text));
    await w.app.ingestSegments(
      m.id,
      m.key,
      ['s1', 's2', 's3', 's4'].map((sourceId) => ({ sourceId, speaker: '', text: sourceId })),
    );
    return m;
  }
  const rowsLeft = async (w: World, id: string): Promise<number> =>
    (await w.meetings.listItems(id)).length + (await w.meetings.listEvents(id, 0, 100)).length + (await w.meetings.listSegments(id)).length;

  it('makes the meeting inaccessible at once, although one request only removes part of its rows', async () => {
    const w = setup({ deleteRowsPerCall: 4 });
    const m = await large(w);
    await connect(w, m, 'c1');
    expect(await rowsLeft(w, m.id)).toBe(10);
    await w.app.deleteMeeting(m.id, m.key);
    expect(await w.meetings.getMeeting(m.id)).toBeUndefined();
    expect(await codeOf(w.app.getSnapshot(m.id, m.key))).toBe('not_found');
    expect(await codeOf(w.app.getTranscript(m.id, m.key))).toBe('not_found');
    expect(await codeOf(w.app.applyOp(m.id, m.key, 'Ann', note('late')))).toBe('not_found');
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(await rowsLeft(w, m.id)).toBe(6);
    expect(await w.meetings.listPendingDeletions()).toEqual([m.id]);
  });

  it('lets the sweep finish what the request left, a bounded piece per run, and says so', async () => {
    const w = setup({ deleteRowsPerCall: 4 });
    const m = await large(w);
    await w.app.deleteMeeting(m.id, m.key);
    w.log.entries.length = 0;
    await w.app.sweep();
    expect(await rowsLeft(w, m.id)).toBe(2);
    expect(await w.meetings.listPendingDeletions()).toEqual([m.id]);
    await w.app.sweep();
    expect(await rowsLeft(w, m.id)).toBe(0);
    expect(await w.meetings.listPendingDeletions()).toEqual([]);
    expect(w.log.entries.map((entry) => entry.data)).toEqual([
      { meetingId: m.id, done: false },
      { meetingId: m.id, done: true },
    ]);
    // Nothing is pending: the next sweep has nothing to do.
    await w.app.sweep();
    expect(w.log.entries).toHaveLength(2);
  });

  it('carries on with at most three interrupted deletions per sweep', async () => {
    const w = setup({ deleteRowsPerCall: 1 });
    const meetings: Handle[] = [];
    for (let n = 0; n < 4; n += 1) meetings.push(await large(w));
    for (const m of meetings) await w.app.deleteMeeting(m.id, m.key);
    const left = async (): Promise<number[]> => Promise.all(meetings.map((m) => rowsLeft(w, m.id)));
    expect(await left()).toEqual([9, 9, 9, 9]);
    await w.app.sweep();
    expect(await left()).toEqual([8, 8, 8, 9]);
  });

  it('finishes interrupted deletions even when Notion cannot be reached, after repairing the tick chains', async () => {
    const w = setup({ deleteRowsPerCall: 5 });
    const m = await large(w);
    await w.app.deleteMeeting(m.id, m.key);
    w.notion.failures.listRecentMeetingBlocks = new Error('notion down');
    await expect(w.app.sweep()).rejects.toThrow('notion down');
    expect(await rowsLeft(w, m.id)).toBe(0);
  });

  it('removes a whole ordinary meeting within the request', async () => {
    const w = setup();
    const m = await large(w);
    await w.app.deleteMeeting(m.id, m.key);
    expect(await rowsLeft(w, m.id)).toBe(0);
    expect(await w.meetings.listPendingDeletions()).toEqual([]);
  });

  it('bounds the repeated deletion after a late transcript write in the same way (N3)', async () => {
    const w = setup({ deleteRowsPerCall: 1 });
    const m = await pushMeeting(w);
    const putSegments = w.meetings.putSegments.bind(w.meetings);
    w.meetings.putSegments = async (id, segments) => {
      await w.app.deleteMeeting(m.id, m.key);
      await putSegments(id, segments);
    };
    const two = ['s1', 's2'].map((sourceId) => ({ sourceId, speaker: '', text: sourceId }));
    expect(await codeOf(w.app.ingestSegments(m.id, m.key, two))).toBe('not_found');
    expect(await w.meetings.listSegments(m.id)).toHaveLength(1);
    expect(await w.meetings.listPendingDeletions()).toEqual([m.id]);
  });
});

describe('R3: a replay event says who committed it, apart from any name', () => {
  it("marks a key holder's change 'human' and the system's 'ai', even when the name reads like the AI's", async () => {
    const w = setup({ summarize: EAGER });
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'ꓮꓲ', note('by a person'));
    await w.app.applyOp(m.id, m.key, '', { op: 'set_summary', summary: 's' });
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: 'x' }]);
    w.summarizer.enqueue({ ops: [{ op: 'add', kind: 'fact', text: 'by the model' }] });
    await tick(w, m.id);
    const { events } = await w.app.getEvents(m.id, m.key, 0);
    expect(events.map(({ by, actor }) => ({ by, actor }))).toEqual([
      { by: 'AI（参加者）', actor: 'human' },
      { by: 'anonymous', actor: 'human' },
      { by: 'AI', actor: 'ai' },
    ]);
    const items = await w.meetings.listItems(m.id);
    expect(items.map(({ origin, updatedBy }) => ({ origin, updatedBy }))).toEqual([
      { origin: 'human', updatedBy: 'AI（参加者）' },
      { origin: 'ai', updatedBy: 'AI' },
    ]);
  });
});
