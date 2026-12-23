/**
 * Fourth audit (Slack huddles as a meeting source): every attack the auditor demonstrated, as a regression
 * test through the app's public surface. Signed Events API bodies in, ticks delivered, and the simulated
 * workspace (src/local/slack-sim.ts) behind the REAL gateway.
 */
import { describe, expect, it } from 'vitest';
import { HttpSlackGateway } from '../adapters/slack-http.js';
import { hashKey } from '../core/auth.js';
import type { SlackGateway, SlackHuddleRef } from '../core/ports.js';
import type { Meeting } from '../core/types.js';
import { createMemoryWorld, FixedClock, memoryOrgConnections } from '../local/memory.js';
import type { HuddleOptions } from '../local/slack-sim.js';
import { createApp } from './app.js';
import type { App, Deps, SlackEventResult } from './app.js';
import { defaultConfig, LINK_CONFIRM_SECONDS, LINK_RETRY_SECONDS, ROTATE_MIN_INTERVAL_SECONDS } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

const T0 = '2026-01-01T00:00:00.000Z';
const ADMIN = 'admin-secret-0123456789-0123456789';
const BASE = 'https://board.example';
const PAGE = '11111111-2222-4333-8444-555555555555';
const EAGER = { minChars: 1, maxWaitSeconds: 0 };
const LIMITED = { status: 429, headers: { 'retry-after': '30' } };

/** ISO time `seconds` after the start of the test clock. */
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const keyOf = (text: string): string => text.slice(text.lastIndexOf('/') + 1);

function setup(overrides: Partial<AppConfig> = {}) {
  const world = createMemoryWorld();
  const config = defaultConfig({
    publicBaseUrl: BASE,
    adminKey: ADMIN,
    slackSigningSecret: world.slackSim.signingSecret,
    slackTeamId: world.slackSim.teamId,
    slackAppId: world.slackSim.appId,
    ...overrides,
  });
  /** What happens at Slack's end while a call of that method is on its way: run once, right before the simulator answers. */
  const pending: Record<string, Array<() => unknown>> = {};
  const fetchThen = (async (url: string | URL | Request, init?: RequestInit) => {
    await pending[new URL(String(url)).pathname.replace('/api/', '')]?.shift()?.();
    return world.slackSim.fetch(url, init);
  }) as typeof fetch;
  const slack: SlackGateway = new HttpSlackGateway({ token: world.slackSim.botToken, fetch: fetchThen, sleep: world.sleep });
  const deps = { ...world, slack, orgConnections: memoryOrgConnections(world, { notion: world.notion, slack }) };
  const during = (method: string, action: () => unknown): void => void (pending[method] ??= []).push(action);
  return { ...deps, appConfig: config, during, app: createApp(deps, config) };
}
type World = ReturnType<typeof setup>;

/** Another container of the same deployment: its own process state (the gateway's name cache), the same stores. */
function otherContainer(w: World, deps: Partial<Deps> & { slack?: SlackGateway } = {}): App {
  const slack = deps.slack ?? new HttpSlackGateway({ token: w.slackSim.botToken, fetch: w.slackSim.fetch, sleep: w.sleep });
  return createApp({ ...w, orgConnections: memoryOrgConnections(w, { notion: w.notion, slack }), ...deps }, w.appConfig);
}

function deliver(w: World, body: string): Promise<SlackEventResult> {
  const headers = w.slackSim.sign(body);
  return w.app.handleSlackEvent(body, headers['x-slack-request-timestamp'], headers['x-slack-signature']);
}

const announce = (w: World, ref: SlackHuddleRef): Promise<SlackEventResult> => deliver(w, JSON.stringify(w.slackSim.event(ref)));

const sourceKey = (ref: SlackHuddleRef): string => `slack:T0LOCAL-${ref.channelId}-${ref.messageTs.replace('.', '-')}`;

async function meetingIdOf(w: World, ref: SlackHuddleRef): Promise<string> {
  const id = await w.meetings.findMeetingIdBySource(sourceKey(ref));
  if (id === undefined) throw new Error('the huddle has no meeting');
  return id;
}

interface Running {
  ref: SlackHuddleRef;
  id: string;
  /** The edit key, taken from the link posted into the huddle thread. */
  key: string;
}

/** A huddle that was detected and whose link was posted; its first tick is taken off the queue. */
async function huddleMeeting(w: World, options: HuddleOptions = {}): Promise<Running> {
  const ref = w.slackSim.startHuddle(options);
  await announce(w, ref);
  w.scheduler.drain();
  return { ref, id: await meetingIdOf(w, ref), key: keyOf(w.slackSim.replies.at(-1)?.text ?? '') };
}

/** A huddle that was detected while Slack refused the link: nobody has its key. */
async function unpostedHuddle(w: World, options: HuddleOptions = {}): Promise<{ ref: SlackHuddleRef; id: string }> {
  w.slackSim.script('chat.postMessage', LIMITED);
  const ref = w.slackSim.startHuddle(options);
  await announce(w, ref);
  w.scheduler.drain();
  return { ref, id: await meetingIdOf(w, ref) };
}

async function stored(w: World, id: string): Promise<Meeting> {
  const meeting = await w.meetings.getMeeting(id);
  if (!meeting) throw new Error(`meeting ${id} is not stored`);
  return meeting;
}

/** Delivers the tick message the meeting is waiting for. */
async function tick(w: World, id: string, app: App = w.app): Promise<void> {
  await app.tick(id, (await stored(w, id)).tickSeq);
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

async function expectAppError(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await failure(promise);
  expect(error).toBeInstanceOf(AppError);
  expect(error).toMatchObject({ code });
}

/** Whether `key` opens the board. */
async function opens(w: World, id: string, key: string): Promise<boolean> {
  try {
    await w.app.getSnapshot(id, key);
    return true;
  } catch {
    return false;
  }
}

/** The key the link in the huddle thread carries now. */
const threadKey = (w: World): string => keyOf(w.slackSim.replies.at(-1)?.text ?? '');

const connect = (w: World, meetingId: string, connectionId: string): Promise<void> =>
  w.connections.addConnection({ connectionId, meetingId, peer: `peer-${connectionId}`, name: 'Ann' });

/** A live meeting detected from a Notion page; the initial tick is taken off the queue. */
async function notionMeeting(w: World, title = 'Weekly sync'): Promise<{ id: string; key: string }> {
  w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title });
  const [created] = await w.app.detectPage(PAGE);
  w.scheduler.drain();
  if (!created) throw new Error('expected a meeting');
  return { id: created.meetingId, key: keyOf(created.url) };
}

describe('S1: the transcript of a huddle comes from the file Slack named for it, and from no other', () => {
  it('does not ingest the transcript of another huddle that a channel member shares in the thread', async () => {
    const w = setup();
    const other = w.slackSim.startHuddle({ channelId: 'C0BOARD' });
    w.slackSim.say(other, '（別のハドル）人員整理を行います。', '社長');
    const victim = await huddleMeeting(w, { late: true });
    w.slackSim.say(victim.ref, 'このハドルの発言です。', '佐藤');
    // Before Slack's own notes are in the thread: as the file itself, and through the other huddle's canvas.
    w.slackSim.chat(victim.ref, 'fyi', [{ id: w.slackSim.transcriptFileId(other), filetype: 'huddle_transcript' }]);
    w.slackSim.chat(victim.ref, 'notes', [w.slackSim.canvasFile(w.slackSim.startHuddle({ notes: 'canvas' }))]);
    await tick(w, victim.id);
    expect(await w.meetings.listSegments(victim.id)).toEqual([]);
    expect((await stored(w, victim.id)).transcriptFileId).toBe('');
    w.slackSim.endHuddle(victim.ref);
    await tick(w, victim.id);
    const own = w.slackSim.transcriptFileId(victim.ref);
    expect(await w.meetings.listSegments(victim.id)).toEqual([{ seq: 1, sourceId: `${own}:0`, speaker: '佐藤', text: 'このハドルの発言です。' }]);
    expect((await stored(w, victim.id)).transcriptFileId).toBe(own);
  });

  it('remembers the file once Slack named it, and keeps reading that one when the thread later shows another', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.say(m.ref, '最初の発言', '佐藤');
    await tick(w, m.id);
    const own = w.slackSim.transcriptFileId(m.ref);
    expect(await stored(w, m.id)).toMatchObject({ transcriptFileId: own, threadSearchedTs: '1767225600.999999' });
    const other = w.slackSim.startHuddle();
    w.slackSim.say(other, '別のハドル', '社長');
    // Whatever the thread says from now on (here: Slack itself seems to name another file).
    const message = { type: 'message', subtype: 'huddle_thread', ts: m.ref.messageTs, room: {}, files: [{ id: w.slackSim.transcriptFileId(other), filetype: 'huddle_transcript' }] };
    w.slackSim.script('conversations.replies', { json: { ok: true, messages: [message] } });
    w.slackSim.say(m.ref, '次の発言', '佐藤');
    await tick(w, m.id);
    expect((await w.meetings.listSegments(m.id)).map((segment) => segment.sourceId)).toEqual([`${own}:0`, `${own}:1`]);
    expect((await stored(w, m.id)).transcriptFileId).toBe(own);
  });

  it('believes no gateway that answers with another file than the one that was found first, not even when two ticks find different ones at the same moment', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    const answer = { state: 'in_progress' as const, title: '', searchedTs: '1767225600.000900' };
    const lines = (fileId: string) => ({ ...answer, transcriptFileId: fileId, segments: [{ sourceId: `${fileId}:0`, speaker: '佐藤', text: `${fileId} の発言` }] });
    const asked: unknown[] = [];
    let answers = [lines('F0FIRST'), lines('F0SECOND'), lines('F0FIRST')];
    const slack: SlackGateway = {
      ...w.slack,
      fetchHuddle: async (_huddle, progress) => {
        asked.push(progress);
        return answers.shift() ?? lines('F0NONE');
      },
    };
    const app = otherContainer(w, { slack });
    await tick(w, m.id, app);
    await tick(w, m.id, app);
    await tick(w, m.id, app);
    expect((await w.meetings.listSegments(m.id)).map((segment) => segment.sourceId)).toEqual(['F0FIRST:0']);
    expect(await stored(w, m.id)).toMatchObject({ transcriptFileId: 'F0FIRST', threadSearchedTs: '1767225600.000900' });
    // Each read is told what the last one found.
    expect(asked).toEqual([
      { transcriptFileId: '', searchedTs: '' },
      { transcriptFileId: 'F0FIRST', searchedTs: '1767225600.000900' },
      { transcriptFileId: 'F0FIRST', searchedTs: '1767225600.000900' },
    ]);

    // Two ticks at once (a lease that ran out): each read the thread before either stored what it found.
    const racing = await huddleMeeting(w);
    answers = [lines('F0LOSER')];
    const before = await stored(w, racing.id);
    const commit = w.meetings.commit.bind(w.meetings);
    let commits = 0;
    w.meetings.commit = async (...args) => {
      commits += 1;
      // (The first commit of the tick is its claim; the second would store the file it found.)
      if (commits === 2) await commit({ ...(await stored(w, racing.id)), transcriptFileId: 'F0WINNER', writeCount: before.writeCount + 2 }, before.writeCount + 1, []);
      return commit(...args);
    };
    await tick(w, racing.id, app);
    expect((await stored(w, racing.id)).transcriptFileId).toBe('F0WINNER');
    expect(await w.meetings.listSegments(racing.id)).toEqual([]);
    // (Nothing went wrong on the way: the lines of the other file are simply not this huddle's.)
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('stores how far the thread was searched only when that changed: a tick with nothing new writes the meeting once (its claim)', async () => {
    const w = setup();
    const m = await huddleMeeting(w, { notes: 'canvas_info' });
    w.slackSim.say(m.ref, '発言', '佐藤');
    // The canvas does not name the transcript yet.
    w.slackSim.script('files.info', { json: { ok: true, file: w.slackSim.canvasFile(m.ref) } });
    await tick(w, m.id);
    const first = await stored(w, m.id);
    expect(first).toMatchObject({ transcriptFileId: '', threadSearchedTs: '1767225600.999999' });
    w.slackSim.script('files.info', { json: { ok: true, file: w.slackSim.canvasFile(m.ref) } });
    await tick(w, m.id);
    expect((await stored(w, m.id)).writeCount).toBe(first.writeCount + 1);
    // Now it does: the thread is the same, only the file is new. It is stored, then its lines.
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ transcriptFileId: w.slackSim.transcriptFileId(m.ref), threadSearchedTs: '1767225600.999999', lastSeq: 1 });
  });
});

describe('S5: no amount of chat in the huddle thread hides the notes', () => {
  it('finds the transcript behind 300 replies: each tick searches on from where the last one stopped', async () => {
    const w = setup();
    const m = await huddleMeeting(w, { late: true });
    w.slackSim.say(m.ref, '重要な決定です。', '佐藤');
    for (let i = 0; i < 300; i += 1) w.slackSim.chat(m.ref, 'spam');
    w.slackSim.endHuddle(m.ref);
    await tick(w, m.id);
    const searched = (await stored(w, m.id)).threadSearchedTs;
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(searched).not.toBe('');
    await tick(w, m.id);
    expect((await w.meetings.listSegments(m.id)).map((segment) => segment.text)).toEqual(['重要な決定です。']);
    // The second tick asked for the first page and for what came after the reply the first tick ended with.
    expect(w.slackSim.requestsFor('conversations.replies').slice(3).map((request) => request.args.oldest)).toEqual([undefined, searched]);
  });

  it('is not held up by files members post early in the thread', async () => {
    const w = setup();
    const m = await huddleMeeting(w, { notes: 'canvas_info' });
    w.slackSim.say(m.ref, '発言', '佐藤');
    for (const id of ['F0A', 'F0B', 'F0C']) w.slackSim.chat(m.ref, 'look', [{ id, filetype: 'png' }]);
    await tick(w, m.id);
    expect((await w.meetings.listSegments(m.id)).map((segment) => segment.text)).toEqual(['発言']);
  });
});

describe('S2: the name of a speaker is not what makes a line new', () => {
  it('stores nothing again when two tick containers know a speaker by different names (a rename in Slack)', async () => {
    const w = setup({ summarize: EAGER });
    const m = await huddleMeeting(w);
    const second = otherContainer(w);
    for (let i = 0; i < 200; i += 1) w.slackSim.say(m.ref, `line ${i}`, 'Mallory');
    await tick(w, m.id);
    const before = await stored(w, m.id);
    expect([(await w.meetings.listSegments(m.id)).length, before.lastSeq, before.llmCalls]).toEqual([200, 200, 1]);
    // Mallory renames herself: the first container remembers the old name, the second looks the new one up.
    w.slackSim.script('users.info', { json: { ok: true, user: { profile: { display_name: 'Mallory2' } } } });
    for (let round = 0; round < 6; round += 1) {
      await tick(w, m.id, round % 2 === 0 ? second : w.app);
      w.clock.advance(15);
    }
    const after = await stored(w, m.id);
    expect([(await w.meetings.listSegments(m.id)).length, after.lastSeq, after.llmCalls]).toEqual([200, 200, 1]);
    // What she says from now on carries the name its reader knows; her old lines keep theirs.
    w.slackSim.say(m.ref, 'one more', 'Mallory');
    await tick(w, m.id, second);
    expect((await w.meetings.listSegments(m.id)).slice(-2).map((segment) => segment.speaker)).toEqual(['Mallory', 'Mallory2']);
  });

  it('still stores a Slack line again when its text changed', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.say(m.ref, 'first reading', 'Ann');
    await tick(w, m.id);
    const fileId = w.slackSim.transcriptFileId(m.ref);
    w.slackSim.script('files.info', { json: { ok: true, file: { id: fileId, filetype: 'huddle_transcript', huddle_transcription: { lines: [{ contents: 'corrected reading', user_id: w.slackSim.user('Ann') }] } } } });
    await tick(w, m.id);
    expect((await w.meetings.listSegments(m.id)).map((segment) => [segment.seq, segment.sourceId, segment.text])).toEqual([
      [1, `${fileId}:0`, 'first reading'],
      [2, `${fileId}:0`, 'corrected reading'],
    ]);
  });

  it('still stores a pushed line again when its speaker changed', async () => {
    const w = setup();
    const created = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
    const key = keyOf(created.url);
    await w.app.ingestSegments(created.meetingId, key, [{ sourceId: 's1', speaker: 'Ann', text: 'こんにちは。' }]);
    w.clock.advance(5);
    await w.app.ingestSegments(created.meetingId, key, [{ sourceId: 's1', speaker: 'Bob', text: 'こんにちは。' }]);
    expect((await w.meetings.listSegments(created.meetingId)).map((segment) => [segment.seq, segment.speaker])).toEqual([
      [1, 'Ann'],
      [2, 'Bob'],
    ]);
  });

  it('still stores a Notion block again when its speaker changed', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'こんにちは。', 'Ann');
    await tick(w, m.id);
    // Notion now names another speaker for the same block.
    const fetchTranscript = w.notion.fetchTranscript.bind(w.notion);
    w.notion.fetchTranscript = async (blockId) => {
      const transcript = await fetchTranscript(blockId);
      return { ...transcript, segments: transcript.segments.map((segment) => ({ ...segment, speaker: 'Bob' })) };
    };
    await tick(w, m.id);
    expect((await w.meetings.listSegments(m.id)).map((segment) => [segment.seq, segment.speaker])).toEqual([
      [1, 'Ann'],
      [2, 'Bob'],
    ]);
  });
});

describe('S8: a display name cannot pass for the label of an unnamed speaker', () => {
  it('stores the name in quotation marks next to the real label', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.say(m.ref, 'こんにちは。', '退職者');
    w.slackSim.say(m.ref, '私は別人です。', '参加者1');
    w.slackSim.script('users.info', { json: { ok: false, error: 'user_not_found' } });
    await tick(w, m.id);
    expect((await w.meetings.listSegments(m.id)).map((segment) => segment.speaker)).toEqual(['参加者1', '「参加者1」']);
  });
});

describe('S3: rotating the key never leaves the huddle thread with a dead link for good', () => {
  it('does not wait when Slack rate-limits the rewrite; the link stays owed, and the tick settles it with a key of its own', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.script('chat.update', LIMITED);
    const { url } = await w.app.rotateKeys(m.id, m.key);
    const rotated = keyOf(url);
    // One attempt, no pause: the http function is not held.
    expect(w.sleeps).toEqual([]);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(1);
    expect(threadKey(w)).toBe(m.key);
    expect(await stored(w, m.id)).toMatchObject({ editKeyHash: hashKey(rotated), linkPendingSince: T0, rotatedAt: T0 });
    expect([await opens(w, m.id, m.key), await opens(w, m.id, rotated)]).toEqual([false, true]);

    // A tick that comes while that rotation may still be writing leaves the link alone.
    w.clock.advanceMs(ROTATE_MIN_INTERVAL_SECONDS * 1000 - 1);
    await tick(w, m.id);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(1);

    w.clock.advanceMs(1);
    await connect(w, m.id, 'c1');
    await tick(w, m.id);
    // The thread carries a link that works; the rotator has no board to himself.
    const settled = threadKey(w);
    expect(w.slackSim.replies).toHaveLength(1);
    expect(new Set([m.key, rotated, settled]).size).toBe(3);
    expect([await opens(w, m.id, settled), await opens(w, m.id, rotated), await opens(w, m.id, m.key)]).toEqual([true, false, false]);
    expect(await stored(w, m.id)).toMatchObject({ editKeyHash: hashKey(settled), linkPendingSince: '', rotatedAt: at(30) });
    // Whoever was connected got in with the old key.
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(await w.connections.listConnections(m.id)).toEqual([]);
    expect(JSON.stringify(w.log.entries)).not.toContain(settled);
    // Two things were worth an info line: the rotation, and the tick settling the link.
    const said = { level: 'info', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } };
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([said, said]);
    // Settled: the next ticks write nothing more to the thread.
    w.clock.advance(60);
    await tick(w, m.id);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(2);
    expect(threadKey(w)).toBe(settled);
  });

  it('keeps the rotated key valid while Slack still refuses, and tries again no sooner than the interval', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.script('chat.update', LIMITED, LIMITED);
    const rotated = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    w.clock.advance(30);
    await connect(w, m.id, 'c1');
    await tick(w, m.id);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(2);
    expect(await opens(w, m.id, rotated)).toBe(true);
    expect(await stored(w, m.id)).toMatchObject({ editKeyHash: hashKey(rotated), linkPendingSince: T0, rotatedAt: at(30) });
    expect(w.broadcaster.closed).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'warn').at(-1)).toEqual({ level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'default', error: 'SlackHttpError' } });
    w.clock.advance(15);
    await tick(w, m.id);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(2);
    w.clock.advance(15);
    await tick(w, m.id);
    expect([await opens(w, m.id, threadKey(w)), await opens(w, m.id, rotated)]).toEqual([true, false]);
  });

  it(`lets a key holder rotate once per ${ROTATE_MIN_INTERVAL_SECONDS} s and meeting: sooner is refused before anything is sent`, async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    const first = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    const sent = w.slackSim.requests.length;
    const before = await stored(w, m.id);
    await expectAppError(w.app.rotateKeys(m.id, first), 'rate_limited');
    w.clock.advanceMs(29_999);
    await expectAppError(w.app.rotateKeys(m.id, first), 'rate_limited');
    expect(w.slackSim.requests).toHaveLength(sent);
    expect(await stored(w, m.id)).toEqual(before);
    expect(await opens(w, m.id, first)).toBe(true);
    expect(ROTATE_MIN_INTERVAL_SECONDS).toBe(30);
    w.clock.advanceMs(1);
    const second = keyOf((await w.app.rotateKeys(m.id, first)).url);
    expect(threadKey(w)).toBe(second);
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: '', rotatedAt: at(30) });
  });

  it('limits a key holder on a board without a source as well, from the first rotation on', async () => {
    const w = setup();
    const created = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
    const key = keyOf(created.url);
    expect((await stored(w, created.meetingId)).rotatedAt).toBe('');
    const rotated = keyOf((await w.app.rotateKeys(created.meetingId, key)).url);
    await expectAppError(w.app.rotateKeys(created.meetingId, rotated), 'rate_limited');
    expect(await stored(w, created.meetingId)).toMatchObject({ linkPendingSince: '', rotatedAt: T0 });
    // Nothing is posted anywhere for such a board.
    expect(w.notion.calls).toEqual([]);
    expect(w.slackSim.requests).toEqual([]);
    expect(w.scheduler.drain()).toEqual([{ meetingId: created.meetingId, delaySeconds: 0, seq: 0 }]);
  });

  it('always lets the admin rotate; within the interval the thread is left to the tick, which settles it', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    const first = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    w.clock.advance(10);
    const admin = keyOf((await w.app.rotateKeys(m.id, ADMIN)).url);
    // Revoked at once; but another write of the link may still be on its way, so this one does not write.
    expect([await opens(w, m.id, first), await opens(w, m.id, admin)]).toEqual([false, true]);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(1);
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: at(10), rotatedAt: T0 });
    w.clock.advance(20);
    await tick(w, m.id);
    expect([await opens(w, m.id, threadKey(w)), await opens(w, m.id, admin)]).toEqual([true, false]);
    // Outside the interval the admin's rotation writes the thread itself.
    w.clock.advance(30);
    const later = keyOf((await w.app.rotateKeys(m.id, ADMIN)).url);
    expect(threadKey(w)).toBe(later);
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: '', rotatedAt: at(60) });
  });

  it(`does not count a rewrite as done that took longer than ${LINK_CONFIRM_SECONDS} s: another writer may have begun, so the tick settles the link`, async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.during('chat.update', () => w.clock.advanceMs(LINK_CONFIRM_SECONDS * 1000));
    const slow = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    expect(LINK_CONFIRM_SECONDS).toBe(15);
    expect(threadKey(w)).toBe(slow);
    const posted = (await stored(w, m.id)).calloutBlockIds;
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: T0, rotatedAt: T0 });
    w.clock.advance(15);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: '', calloutBlockIds: posted, editKeyHash: hashKey(threadKey(w)) });
    expect(threadKey(w)).not.toBe(slow);

    // One millisecond faster and it counts.
    const quick = await huddleMeeting(w);
    w.during('chat.update', () => w.clock.advanceMs(LINK_CONFIRM_SECONDS * 1000 - 1));
    const key = keyOf((await w.app.rotateKeys(quick.id, quick.key)).url);
    expect(await stored(w, quick.id)).toMatchObject({ linkPendingSince: '', editKeyHash: hashKey(key) });
  });

  it('does not count a rewrite as done when the key was replaced while it was on its way', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    let admin = '';
    w.during('chat.update', async () => {
      admin = keyOf((await w.app.rotateKeys(m.id, ADMIN)).url);
    });
    const holder = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    // The thread got the key holder's link, the meeting has the admin's key: the link is owed.
    expect(threadKey(w)).toBe(holder);
    expect(await stored(w, m.id)).toMatchObject({ editKeyHash: hashKey(admin), linkPendingSince: T0, rotatedAt: T0 });
    w.clock.advance(30);
    await tick(w, m.id);
    expect(await opens(w, m.id, threadKey(w))).toBe(true);
    expect((await stored(w, m.id)).linkPendingSince).toBe('');
  });

  it('does not let the tick settle with a key of its own when the key was replaced while its link was on its way', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.script('chat.update', LIMITED);
    await w.app.rotateKeys(m.id, m.key);
    w.clock.advance(30);
    let admin = '';
    w.during('chat.update', async () => {
      admin = keyOf((await w.app.rotateKeys(m.id, ADMIN)).url);
    });
    await connect(w, m.id, 'c1');
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ editKeyHash: hashKey(admin), rotatedAt: at(30) });
    expect((await stored(w, m.id)).linkPendingSince).not.toBe('');
    // (The admin's rotation closed the connection; the tick, whose link did not count, closed nothing and said nothing.)
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toHaveLength(2);
    w.clock.advance(30);
    await tick(w, m.id);
    expect([await opens(w, m.id, threadKey(w)), await opens(w, m.id, admin)]).toEqual([true, false]);
  });

  it('does not count a write as done once another writer has begun, even when a clock runs ahead', async () => {
    const w = setup();
    // A tick container whose clock is 40 s ahead takes the link over while the creation of the meeting still posts it.
    const ahead = new FixedClock(at(40));
    const hasty = otherContainer(w, { clock: ahead });
    const ref = w.slackSim.startHuddle();
    w.during('chat.postMessage', async () => {
      w.slackSim.script('chat.postMessage', LIMITED);
      await hasty.tick(await meetingIdOf(w, ref), 0);
    });
    await announce(w, ref);
    const id = await meetingIdOf(w, ref);
    // The reply that was posted is remembered, and the link stays owed: nobody can be sure which write was last.
    expect(await stored(w, id)).toMatchObject({ calloutBlockIds: [w.slackSim.replies[0]?.ts], linkPendingSince: T0, rotatedAt: at(40) });
    w.clock.advance(70);
    await tick(w, id);
    expect(w.slackSim.replies).toHaveLength(1);
    expect(await opens(w, id, threadKey(w))).toBe(true);
  });

  it('settles the Notion callout the same way: no waiting in the rotation, a link with a new key from the tick', async () => {
    const w = setup();
    const m = await notionMeeting(w, '週次定例');
    w.notion.failures.updateBoardLink = new Error('rate limited');
    const rotated = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: T0, rotatedAt: T0 });
    expect(w.notion.boardLinks[0]?.url).toBe(`${BASE}/#/m/${m.id}/${m.key}`);
    delete w.notion.failures.updateBoardLink;
    w.clock.advance(30);
    await tick(w, m.id);
    const settled = keyOf(w.notion.boardLinks[0]?.url ?? '');
    expect([await opens(w, m.id, settled), await opens(w, m.id, rotated)]).toEqual([true, false]);
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: '', calloutBlockIds: ['callout-1'] });
    expect(w.notion.calls.at(-1)).toEqual({ method: 'updateBoardLink', calloutBlockIds: ['callout-1'], url: `${BASE}/#/m/${m.id}/${settled}` });
    expect(w.slackSim.requests).toEqual([]);
  });

  it('can be rotated right after its creation, and a Notion board whose callout could not be posted owes nothing', async () => {
    const w = setup({ summarize: EAGER });
    const m = await notionMeeting(w);
    expect(await stored(w, m.id)).toMatchObject({ linkPendingSince: '', rotatedAt: '' });
    await w.app.rotateKeys(m.id, m.key);

    const unposted = setup({ summarize: EAGER });
    unposted.notion.failures.postBoardLink = new Error('no access');
    const { id } = await notionMeeting(unposted);
    expect(await stored(unposted, id)).toMatchObject({ linkPendingSince: '', rotatedAt: T0, calloutBlockIds: [] });
    // Its board works as before: the tick summarizes, and does not try to write a callout that does not exist.
    unposted.notion.appendTranscript('blk', 'こんにちは。', 'Ann');
    unposted.clock.advance(60);
    await tick(unposted, id);
    expect((await stored(unposted, id)).llmCalls).toBe(1);
    await unposted.app.rotateKeys(id, ADMIN);
    expect(unposted.notion.calls).toEqual([]);
    expect((await stored(unposted, id)).linkPendingSince).toBe('');
  });

  it('remembers a Notion callout that took too long to post, and lets the tick settle it', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly sync' });
    const post = w.notion.postBoardLink.bind(w.notion);
    w.notion.postBoardLink = async (...args) => {
      w.clock.advance(20);
      return post(...args);
    };
    const [created] = await w.app.detectPage(PAGE);
    const id = created?.meetingId ?? '';
    expect(await stored(w, id)).toMatchObject({ calloutBlockIds: ['callout-1'], linkPendingSince: at(20), rotatedAt: T0 });
    w.clock.advance(10);
    await tick(w, id);
    expect(await opens(w, id, keyOf(w.notion.boardLinks[0]?.url ?? ''))).toBe(true);
    expect(await opens(w, id, keyOf(created?.url ?? ''))).toBe(false);
  });
});

describe('S3: an ended meeting has no tick chain, yet its link is settled', () => {
  async function endedHuddle(w: World): Promise<Running> {
    const m = await huddleMeeting(w);
    await w.app.endMeeting(m.id, m.key);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.drain()).toHaveLength(1);
    return m;
  }

  it('starts a tick chain for the owed link, which settles it and stops', async () => {
    const w = setup();
    const m = await endedHuddle(w);
    const { tickSeq } = await stored(w, m.id);
    w.slackSim.script('chat.update', LIMITED);
    const rotated = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: ROTATE_MIN_INTERVAL_SECONDS, seq: tickSeq }]);
    w.clock.advance(30);
    await w.app.tick(m.id, tickSeq);
    expect([await opens(w, m.id, threadKey(w)), await opens(w, m.id, rotated)]).toEqual([true, false]);
    expect(w.scheduler.drain()).toEqual([]);
    // That tick did nothing else: the thread of the huddle was not read, the meeting stays ended.
    expect(w.slackSim.requestsFor('conversations.replies')).toHaveLength(1);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', linkPendingSince: '', tickSeq: tickSeq + 1 });
  });

  it(`goes on, poll after poll, while Slack refuses, for ${LINK_RETRY_SECONDS} s since the link became owed`, async () => {
    const w = setup();
    const m = await endedHuddle(w);
    w.slackSim.script('chat.update', LIMITED, LIMITED, LIMITED);
    w.clock.advance(100);
    await w.app.rotateKeys(m.id, m.key);
    const [first] = w.scheduler.drain();
    w.clock.advance(30);
    await w.app.tick(m.id, first?.seq ?? -1);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(2);
    const [next] = w.scheduler.drain();
    expect(next).toEqual({ meetingId: m.id, delaySeconds: 15, seq: (first?.seq ?? 0) + 1 });
    expect(LINK_RETRY_SECONDS).toBe(3600);
    // One millisecond before the hour is over the chain still runs ...
    w.clock.advanceMs((LINK_RETRY_SECONDS - 30) * 1000 - 1);
    await w.app.tick(m.id, next?.seq ?? -1);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(3);
    const [last] = w.scheduler.drain();
    expect(last?.seq).toBe((next?.seq ?? 0) + 1);
    // ... then it ends: the tick is not even claimed.
    w.clock.advanceMs(1);
    const before = await stored(w, m.id);
    await w.app.tick(m.id, last?.seq ?? -1);
    expect(await stored(w, m.id)).toEqual(before);
    expect(w.scheduler.drain()).toEqual([]);
    expect(w.slackSim.requestsFor('chat.update')).toHaveLength(3);
  });

  it('drops the tick it started when the rotation itself rewrote the link', async () => {
    const w = setup();
    const m = await endedHuddle(w);
    const rotated = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    expect(threadKey(w)).toBe(rotated);
    const [started] = w.scheduler.drain();
    const before = await stored(w, m.id);
    w.clock.advance(30);
    await w.app.tick(m.id, started?.seq ?? -1);
    expect(await stored(w, m.id)).toEqual(before);
    expect(w.scheduler.drain()).toEqual([]);
    expect(threadKey(w)).toBe(rotated);
  });

  it('starts no tick chain for a live meeting (it has one), nor for a board without a posted link', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.script('chat.update', LIMITED);
    await w.app.rotateKeys(m.id, m.key);
    expect(w.scheduler.drain()).toEqual([]);
    const created = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
    w.scheduler.drain();
    await w.app.endMeeting(created.meetingId, keyOf(created.url));
    await tick(w, created.meetingId);
    w.scheduler.drain();
    await w.app.rotateKeys(created.meetingId, keyOf(created.url));
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('keeps the chain of a meeting that ends while its link is owed', async () => {
    const w = setup();
    const m = await huddleMeeting(w);
    w.slackSim.script('chat.update', LIMITED);
    const rotated = keyOf((await w.app.rotateKeys(m.id, m.key)).url);
    await w.app.endMeeting(m.id, rotated);
    w.scheduler.drain();
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    const [next] = w.scheduler.drain();
    expect(next).toEqual({ meetingId: m.id, delaySeconds: 15, seq: 1 });
    w.clock.advance(30);
    await w.app.tick(m.id, 1);
    expect(await opens(w, m.id, threadKey(w))).toBe(true);
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('stops the chain when the board is deleted while the tick settles its link', async () => {
    const w = setup();
    const m = await endedHuddle(w);
    w.slackSim.script('chat.update', LIMITED);
    await w.app.rotateKeys(m.id, m.key);
    const [started] = w.scheduler.drain();
    w.clock.advance(30);
    w.during('chat.update', () => w.app.deleteMeeting(m.id, ADMIN));
    await w.app.tick(m.id, started?.seq ?? -1);
    expect(await w.meetings.getMeeting(m.id)).toBeUndefined();
    expect(w.scheduler.drain()).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([]);
  });
});

describe('S4: a board whose link could not be posted is not left running with nobody able to open it', () => {
  it('starts the tick chain before it posts the link, so that a call to Slack that never returns cannot orphan the board', async () => {
    const w = setup({ summarize: EAGER });
    const ref = w.slackSim.startHuddle();
    // Slack accepts the connection and never answers: the http function is killed at its timeout.
    w.during('chat.postMessage', () => new Promise(() => {}));
    void announce(w, ref);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const id = await meetingIdOf(w, ref);
    expect(w.scheduler.drain()).toEqual([{ meetingId: id, delaySeconds: 0, seq: 0 }]);
    expect(await stored(w, id)).toMatchObject({ calloutBlockIds: [], linkPendingSince: T0, rotatedAt: T0 });
    // Slack's retry of the delivery and later events of the huddle find it bound: it is the tick that posts the link.
    expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(w.slackSim.requestsFor('chat.postMessage')).toEqual([]);
    w.slackSim.say(ref, '最初の発言', '佐藤');
    await tick(w, id);
    // (While the first call may still be on its way, nobody else writes the link; and nobody can open the board: no model call.)
    expect(w.slackSim.requestsFor('chat.postMessage')).toEqual([]);
    expect([(await stored(w, id)).lastSeq, w.summarizer.inputs.length]).toEqual([1, 0]);
    w.clock.advance(30);
    await tick(w, id);
    expect(w.slackSim.replies).toHaveLength(1);
    expect(await opens(w, id, threadKey(w))).toBe(true);
    expect(await stored(w, id)).toMatchObject({ calloutBlockIds: [w.slackSim.replies[0]?.ts], linkPendingSince: '', llmCalls: 1 });
  });

  it('does not wait in the events route when Slack rate-limits the link, and posts it from the tick until it is there', async () => {
    const w = setup({ summarize: EAGER });
    const { ref, id } = await unpostedHuddle(w);
    expect(w.sleeps).toEqual([]);
    expect(w.slackSim.requestsFor('chat.postMessage')).toHaveLength(1);
    expect(await stored(w, id)).toMatchObject({ calloutBlockIds: [], linkPendingSince: T0 });
    w.slackSim.say(ref, '発言', '佐藤');
    w.slackSim.script('chat.postMessage', LIMITED);
    w.clock.advance(30);
    await tick(w, id);
    w.clock.advance(15);
    await tick(w, id);
    // Still nobody can open it: the transcript is kept, the model is not called.
    expect(w.slackSim.requestsFor('chat.postMessage')).toHaveLength(2);
    expect([w.slackSim.replies.length, (await stored(w, id)).lastSeq, (await stored(w, id)).llmCalls]).toEqual([0, 1, 0]);
    w.clock.advance(15);
    await tick(w, id);
    expect(w.slackSim.replies).toEqual([{ ...ref, ts: expect.any(String), text: expect.stringContaining(`${BASE}/#/m/${id}/`) }]);
    expect(await opens(w, id, threadKey(w))).toBe(true);
    expect((await stored(w, id)).llmCalls).toBe(1);
    // The link is a secret: not in the log.
    expect(JSON.stringify(w.log.entries)).not.toContain(threadKey(w));
  });

  it('calls the model for a board whose posted link is merely owed again: people hold it', async () => {
    const w = setup({ summarize: EAGER });
    const m = await huddleMeeting(w);
    w.slackSim.script('chat.update', LIMITED);
    await w.app.rotateKeys(m.id, m.key);
    w.slackSim.say(m.ref, '発言', '佐藤');
    await tick(w, m.id);
    expect((await stored(w, m.id)).llmCalls).toBe(1);
  });

  it('posts the link when the admin rotates the key of a board whose link was never posted', async () => {
    const w = setup();
    const { id } = await unpostedHuddle(w);
    w.clock.advance(30);
    const admin = keyOf((await w.app.rotateKeys(id, ADMIN)).url);
    expect(threadKey(w)).toBe(admin);
    expect(await stored(w, id)).toMatchObject({ calloutBlockIds: [w.slackSim.replies[0]?.ts], linkPendingSince: '', rotatedAt: at(30) });
  });

  it('remembers a reply whose posting took too long instead of posting a second one: the tick rewrites it', async () => {
    const w = setup();
    const ref = w.slackSim.startHuddle();
    w.during('chat.postMessage', () => w.clock.advance(LINK_CONFIRM_SECONDS));
    await announce(w, ref);
    const id = await meetingIdOf(w, ref);
    const reply = { ...w.slackSim.replies[0] };
    expect(await stored(w, id)).toMatchObject({ calloutBlockIds: [reply.ts], linkPendingSince: T0, rotatedAt: T0 });
    w.clock.advance(15);
    await tick(w, id);
    expect(w.slackSim.replies).toEqual([{ ...reply, text: expect.not.stringContaining(keyOf(reply.text ?? '')) }]);
    expect(await opens(w, id, threadKey(w))).toBe(true);
  });

  it('gives up on a link that was never posted when the meeting ends: no tick chain goes on for a board nobody ever had', async () => {
    const w = setup({ summarize: EAGER });
    const { ref, id } = await unpostedHuddle(w);
    w.slackSim.say(ref, '発言', '佐藤');
    w.slackSim.endHuddle(ref);
    w.clock.advance(20);
    await tick(w, id);
    w.clock.advance(60);
    w.slackSim.script('chat.postMessage', LIMITED);
    await tick(w, id);
    expect(await stored(w, id)).toMatchObject({ status: 'ended', llmCalls: 0, calloutBlockIds: [] });
    expect(w.scheduler.drain().map((scheduled) => scheduled.seq)).toEqual([1]);
    const before = await stored(w, id);
    await w.app.tick(id, before.tickSeq);
    expect(await stored(w, id)).toEqual(before);
  });
});

describe('the bookkeeping of the fourth audit is the system\'s own writing', () => {
  it('does not count against the write allowance of the people on the board (N2)', async () => {
    const w = setup();
    // The tick claims an owed link (and Slack refuses once more) ...
    const { ref, id } = await unpostedHuddle(w);
    w.clock.advance(ROTATE_MIN_INTERVAL_SECONDS);
    w.slackSim.script('chat.postMessage', LIMITED);
    await tick(w, id);
    expect(await stored(w, id)).toMatchObject({ rotatedAt: at(30), calloutBlockIds: [], opWindowStart: '', opWindowCount: 0 });
    // ... and remembers the transcript file Slack named.
    w.slackSim.say(ref, '発言', '佐藤');
    w.clock.advance(5);
    await tick(w, id);
    const after = await stored(w, id);
    expect(after.transcriptFileId).not.toBe('');
    expect(after).toMatchObject({ opWindowStart: '', opWindowCount: 0 });
  });
});

describe('S7: live boards of huddles are capped, per channel and in all', () => {
  it('gives the huddles of one channel at most three live boards, and sends nothing to Slack for the others', async () => {
    const w = setup();
    const refs = Array.from({ length: 300 }, () => w.slackSim.startHuddle({ channelId: 'C0GENERAL' }));
    for (const ref of refs) expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(3);
    expect(w.slackSim.requests.map((request) => request.method)).toEqual(['chat.postMessage', 'chat.postMessage', 'chat.postMessage']);
    expect(w.scheduler.drain()).toHaveLength(3);
    const warnings = w.log.entries.filter((entry) => entry.level === 'warn');
    expect(warnings).toHaveLength(297);
    expect(warnings[0]).toEqual({ level: 'warn', message: expect.any(String), data: { channelId: 'C0GENERAL' } });
    // Another channel has its own three.
    for (let i = 0; i < 4; i += 1) await announce(w, w.slackSim.startHuddle({ channelId: 'C0DESIGN' }));
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(6);
  });

  it('gives a huddle that was refused its board once another one of the channel ended', async () => {
    const w = setup({ maxLiveHuddlesPerChannel: 1 });
    const first = await huddleMeeting(w);
    const waiting = w.slackSim.startHuddle();
    await announce(w, waiting);
    expect(await w.meetings.findMeetingIdBySource(sourceKey(waiting))).toBeUndefined();
    await w.app.endMeeting(first.id, first.key);
    await tick(w, first.id);
    // The next edit of the huddle's message is its next event.
    await announce(w, waiting);
    expect(await w.meetings.findMeetingIdBySource(sourceKey(waiting))).toBeDefined();
  });

  it('caps the live boards of huddles in the whole deployment at twenty; boards of other sources do not count', async () => {
    const w = setup();
    for (let n = 0; n < 5; n += 1) await w.app.createMeetingManually(ADMIN, { title: `Standup ${n}` });
    await notionMeeting(w);
    for (let n = 0; n < 25; n += 1) await announce(w, w.slackSim.startHuddle({ channelId: `C0TEAM${n}` }));
    expect(w.slackSim.replies).toHaveLength(20);
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(26);
    expect(w.log.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.data)).toEqual([20, 21, 22, 23, 24].map((n) => ({ channelId: `C0TEAM${n}` })));
  });

  it('takes both caps from the configuration', async () => {
    const w = setup({ maxLiveHuddles: 2, maxLiveHuddlesPerChannel: 2 });
    for (const channelId of ['C0A', 'C0A', 'C0A', 'C0B']) await announce(w, w.slackSim.startHuddle({ channelId }));
    expect(w.slackSim.replies.map((reply) => reply.channelId)).toEqual(['C0A', 'C0A']);
    const roomy = setup({ maxLiveHuddles: 4, maxLiveHuddlesPerChannel: 4 });
    for (const channelId of ['C0A', 'C0A', 'C0A', 'C0A', 'C0A', 'C0B']) await announce(roomy, roomy.slackSim.startHuddle({ channelId }));
    expect(roomy.slackSim.replies.map((reply) => reply.channelId)).toEqual(['C0A', 'C0A', 'C0A', 'C0A']);
  });

  it('is not confused by a meeting that is listed as live but gone', async () => {
    const w = setup();
    const list = w.meetings.listLiveMeetingIds.bind(w.meetings);
    w.meetings.listLiveMeetingIds = async () => ['no-such-meeting', ...(await list())];
    await huddleMeeting(w);
    expect(w.slackSim.replies).toHaveLength(1);
  });
});
