import { describe, expect, it } from 'vitest';
import { boardLinkText } from '../core/slack.js';
import { SlackSimulator } from '../local/slack-sim.js';
import type { HuddleOptions } from '../local/slack-sim.js';
import {
  HttpSlackGateway,
  InvalidSlackIdError,
  LINK_TIMEOUT_MS,
  MAX_SPEAKER_LOOKUPS,
  MAX_THREAD_PAGES,
  NotAHuddleError,
  SPEAKER_CACHE_SIZE,
  SlackApiError,
  SlackHttpError,
  SlackNotConfiguredError,
  speakerLabel,
} from './slack-http.js';
import type { HttpSlackGatewayOptions } from './slack-http.js';

/*
 * The gateway is tested against the Slack simulator (src/local/slack-sim.ts): a workspace with huddles that
 * answers the Web API the way the gateway ASSUMES Slack does, and can be told to misbehave (refusals, HTTP
 * errors, 429, dropped connections, payloads of another shape). The tests state what the gateway returns and
 * what the workspace looks like afterwards. The few facts about the requests themselves that ARE requirements
 * (where they go, credentials, deadline, retry limits, what is looked up how often) have their own tests.
 */

const LINK = 'https://board.example/#/m/meeting-1/key-1';

function setup(options: Partial<HttpSlackGatewayOptions> = {}) {
  const clock = { ms: Date.parse('2026-01-01T00:00:00.000Z') };
  const sim = new SlackSimulator(() => clock.ms);
  const sleeps: number[] = [];
  const gateway = new HttpSlackGateway({ token: sim.botToken, fetch: sim.fetch, sleep: async (ms) => void sleeps.push(ms), ...options });
  return { sim, gateway, sleeps, clock };
}

/** A running huddle in which three lines were said. */
function huddleWithTalk(sim: SlackSimulator, options: HuddleOptions = {}) {
  const huddle = sim.startHuddle(options);
  sim.say(huddle, 'リリース時期を決めましょう。', '佐藤');
  sim.say(huddle, '11月24日はどうでしょう。', '鈴木');
  sim.say(huddle, 'では、それで。', '佐藤');
  return huddle;
}

/** The timestamp of the notes reply Slack posts in the thread of a huddle that began at the simulator's start time. */
const NOTES_TS = '1767225600.999999';

/** Pages of a thread written out by hand: the huddle message, a reply of Slack itself, a reply of a member. */
const huddleMessage = (ts: string, files?: unknown[]) => ({ type: 'message', subtype: 'huddle_thread', ts, room: {}, files });
const slackReply = (ts: string, files: unknown[]) => ({ type: 'message', user: 'USLACKBOT', ts, text: 'Huddle notes', files });
const memberReply = (ts: string, files?: unknown[]) => ({ type: 'message', user: 'U0MALLORY', ts, text: 'fyi', files });
const page = (messages: unknown[], next = '') => ({ json: { ok: true, messages, response_metadata: { next_cursor: next } } });

const TALK = [
  { speaker: '佐藤', text: 'リリース時期を決めましょう。' },
  { speaker: '鈴木', text: '11月24日はどうでしょう。' },
  { speaker: '佐藤', text: 'では、それで。' },
];

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

describe('HttpSlackGateway.fetchHuddle', () => {
  it('reports a running huddle with its name and the transcript so far: speakers by display name, one segment per line', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim, { name: '設計レビュー' });
    const fileId = sim.transcriptFileId(huddle);
    expect(await gateway.fetchHuddle(huddle)).toEqual({
      state: 'in_progress',
      title: '設計レビュー',
      segments: TALK.map((line, index) => ({ sourceId: `${fileId}:${index}`, ...line })),
      transcriptFileId: fileId,
      searchedTs: NOTES_TS,
    });
  });

  it('keeps the ids of the lines it reported when more is said', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    const before = (await gateway.fetchHuddle(huddle)).segments;
    sim.say(huddle, '次の議題です。', '鈴木');
    const after = (await gateway.fetchHuddle(huddle)).segments;
    expect(after.slice(0, 3)).toEqual(before);
    expect(after[3]).toEqual({ sourceId: `${sim.transcriptFileId(huddle)}:3`, speaker: '鈴木', text: '次の議題です。' });
  });

  it('reports the huddle as ended once Slack says so', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    sim.endHuddle(huddle);
    expect(await gateway.fetchHuddle(huddle)).toMatchObject({ state: 'ended', segments: TALK });
  });

  it.each(['canvas', 'canvas_info'] as const)('finds the transcript through the notes canvas of the thread (%s)', async (notes) => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim, { notes });
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
  });

  it('reports a huddle without AI notes with its state and no transcript', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim, { notes: 'off' });
    const nothing = { title: '', segments: [], transcriptFileId: '', searchedTs: huddle.messageTs };
    expect(await gateway.fetchHuddle(huddle)).toEqual({ state: 'in_progress', ...nothing });
    sim.endHuddle(huddle);
    expect(await gateway.fetchHuddle(huddle)).toEqual({ state: 'ended', ...nothing });
    // With no file to ask for, no file is asked for.
    expect(sim.requestsFor('files.info')).toEqual([]);
  });

  it('works when the transcript only shows up after the huddle ended', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim, { late: true });
    expect((await gateway.fetchHuddle(huddle)).segments).toEqual([]);
    sim.endHuddle(huddle);
    expect(await gateway.fetchHuddle(huddle)).toMatchObject({ state: 'ended', segments: TALK });
  });

  it('finds the transcript behind a long chat in the thread, however many pages Slack needs', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    for (let i = 0; i < 250; i += 1) sim.chat(huddle, `message ${i}`);
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
  });

  it(`reads at most ${MAX_THREAD_PAGES} pages of a thread per read: what lies beyond is not found yet, and it says how far it came`, async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    // The huddle message, 299 chat messages and then the notes: the 301st message of the thread.
    for (let i = 0; i < 299; i += 1) sim.chat(huddle, `message ${i}`);
    expect(MAX_THREAD_PAGES).toBe(3);
    // (The huddle message is 000001, the three users of the talk 000002-000003, the chat messages 000004-000302.)
    expect(await gateway.fetchHuddle(huddle)).toEqual({ state: 'in_progress', title: '', segments: [], transcriptFileId: '', searchedTs: '1767225600.000302' });
    expect(sim.requestsFor('conversations.replies')).toHaveLength(3);
  });

  it('S5: carries on where the last read stopped, so that no amount of chat in the thread hides the notes for good', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    for (let i = 0; i < 500; i += 1) sim.chat(huddle, `message ${i}`);
    const first = await gateway.fetchHuddle(huddle);
    expect(first).toMatchObject({ segments: [], transcriptFileId: '', searchedTs: '1767225600.000302' });
    const second = await gateway.fetchHuddle(huddle, first);
    expect(second).toMatchObject({ segments: [], transcriptFileId: '', searchedTs: '1767225600.000501' });
    const third = await gateway.fetchHuddle(huddle, second);
    expect(third).toMatchObject({ segments: TALK, transcriptFileId: sim.transcriptFileId(huddle) });
    // Each read: the first page (the huddle message), then the pages after the reply the last read ended with.
    expect(sim.requestsFor('conversations.replies').map(({ args }) => [args.oldest, args.cursor])).toEqual([
      [undefined, undefined],
      [undefined, '100'],
      [undefined, '200'],
      [undefined, undefined],
      ['1767225600.000302', undefined],
      ['1767225600.000302', '100'],
      [undefined, undefined],
      ['1767225600.000501', undefined],
    ]);
  });

  it('S5: carries on after the first page when what it is told about the last read is not a timestamp', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    for (let i = 0; i < 150; i += 1) sim.chat(huddle, `message ${i}`);
    expect(await gateway.fetchHuddle(huddle, { transcriptFileId: '', searchedTs: 'somewhere' })).toMatchObject({ segments: TALK });
    expect(sim.requestsFor('conversations.replies').map(({ args }) => [args.oldest, args.cursor])).toEqual([[undefined, undefined], [undefined, '100']]);
  });

  it('S5: reads no further page once the transcript file is found, and none when the first page is the whole thread', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    const found = slackReply('1767225600.000500', [{ id: sim.transcriptFileId(huddle), filetype: 'huddle_transcript' }]);
    sim.script('conversations.replies', page([huddleMessage(huddle.messageTs), found], 'more'));
    expect(await gateway.fetchHuddle(huddle)).toMatchObject({ segments: TALK });
    sim.script('conversations.replies', page([huddleMessage(huddle.messageTs)], 'more'), page([found], 'even-more'));
    expect(await gateway.fetchHuddle(huddle)).toMatchObject({ segments: TALK });
    sim.script('conversations.replies', page([huddleMessage(huddle.messageTs)]));
    expect(await gateway.fetchHuddle(huddle, { transcriptFileId: '', searchedTs: '1767225600.000400' })).toMatchObject({ segments: [], searchedTs: '1767225600.000400' });
    expect(sim.requestsFor('conversations.replies')).toHaveLength(4);
  });

  it('S5: never moves back: a later page that ends earlier than the search had come leaves it where it was', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle({ notes: 'off' });
    // Slack repeats the huddle message in a page asked for with `oldest`, and has nothing new.
    sim.script('conversations.replies', page([huddleMessage(huddle.messageTs), memberReply('1767225600.000100')], 'more'), page([huddleMessage(huddle.messageTs)]));
    expect(await gateway.fetchHuddle(huddle, { transcriptFileId: '', searchedTs: '1767225600.000700' })).toMatchObject({ searchedTs: '1767225600.000700' });
    // And moves on to the end of the last page it saw.
    sim.script(
      'conversations.replies',
      page([huddleMessage(huddle.messageTs), memberReply('1767225600.000100')], 'more'),
      page([memberReply('1767225600.000800')], 'more'),
      page([memberReply('1767225600.000900')], 'more'),
    );
    expect(await gateway.fetchHuddle(huddle, { transcriptFileId: '', searchedTs: '1767225600.000700' })).toMatchObject({ searchedTs: '1767225600.000900' });
  });

  it('S5: looks at the same stretch again while a file Slack posted beyond the first page does not name the transcript yet', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim, { notes: 'canvas_info' });
    const canvas = sim.canvasFile(huddle);
    const pages = () => [page([huddleMessage(huddle.messageTs), memberReply('1767225600.000100')], 'more'), page([slackReply('1767225600.000800', [canvas]), memberReply('1767225600.000900')])];
    sim.script('conversations.replies', ...pages());
    sim.script('files.info', { json: { ok: true, file: canvas } });
    const before = await gateway.fetchHuddle(huddle, { transcriptFileId: '', searchedTs: '1767225600.000700' });
    expect(before).toMatchObject({ segments: [], transcriptFileId: '', searchedTs: '1767225600.000700' });
    sim.script('conversations.replies', ...pages());
    expect(await gateway.fetchHuddle(huddle, before)).toMatchObject({ segments: TALK, transcriptFileId: sim.transcriptFileId(huddle) });
  });

  it('S1: does not take the transcript of ANOTHER huddle that a member shares in the thread, as a file or through its canvas', async () => {
    const { sim, gateway } = setup();
    const other = sim.startHuddle({ channelId: 'C0BOARD', notes: 'canvas' });
    sim.say(other, '（別のハドルでの発言）人員整理の件です。', '社長');
    const huddle = sim.startHuddle({ late: true });
    sim.say(huddle, 'このハドルの発言です。', '佐藤');
    // Shared before Slack's own notes exist, and again by canvas.
    sim.chat(huddle, 'fyi', [{ id: sim.transcriptFileId(other), filetype: 'huddle_transcript' }]);
    sim.chat(huddle, 'notes', [sim.canvasFile(other)]);
    expect(await gateway.fetchHuddle(huddle)).toMatchObject({ segments: [], transcriptFileId: '' });
    // Not even asked for: nothing of the other huddle is read.
    expect(sim.requestsFor('files.info')).toEqual([]);
    sim.endHuddle(huddle);
    expect(await gateway.fetchHuddle(huddle)).toMatchObject({
      segments: [{ sourceId: `${sim.transcriptFileId(huddle)}:0`, speaker: '佐藤', text: 'このハドルの発言です。' }],
      transcriptFileId: sim.transcriptFileId(huddle),
    });
  });

  it('S1: reads the transcript from the file it is told was found before, and from no other, whatever the thread says now', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    const other = sim.startHuddle();
    sim.say(other, '別のハドル', '社長');
    const mine = sim.transcriptFileId(huddle);
    const swapped = slackReply('1767225600.000500', [{ id: sim.transcriptFileId(other), filetype: 'huddle_transcript' }]);
    sim.script('conversations.replies', page([huddleMessage(huddle.messageTs), swapped], 'more'));
    expect(await gateway.fetchHuddle(huddle, { transcriptFileId: mine, searchedTs: '1767225600.000300' })).toMatchObject({
      segments: TALK,
      transcriptFileId: mine,
      searchedTs: '1767225600.000300',
    });
    // Knowing the file, it reads the first page (the state of the huddle) and that file: no search.
    expect(sim.requestsFor('conversations.replies')).toHaveLength(1);
    expect(sim.requestsFor('files.info').map((request) => request.args.file)).toEqual([mine]);
    // What is not an id is not a file that was found: the thread is searched.
    sim.script('conversations.replies', page([huddleMessage(huddle.messageTs), swapped]));
    expect(await gateway.fetchHuddle(huddle, { transcriptFileId: '../F0', searchedTs: '' })).toMatchObject({ transcriptFileId: sim.transcriptFileId(other) });
  });

  it('finds the transcript at the very end of the third page', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    for (let i = 0; i < 298; i += 1) sim.chat(huddle, `message ${i}`);
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
  });

  it('follows the pages in order, each from where the last one ended', async () => {
    const { sim, gateway } = setup();
    sim.maxPageSize = 2;
    const huddle = huddleWithTalk(sim);
    sim.chat(huddle, 'a');
    sim.chat(huddle, 'b');
    sim.chat(huddle, 'c');
    // Five messages, two per page: the notes are the fifth.
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
    expect(sim.requestsFor('conversations.replies').map((request) => request.args.cursor)).toEqual([undefined, '2', '4']);
  });

  it.each([{ next_cursor: '' }, { next_cursor: 7 }, {}, null, undefined])('stops reading the thread when Slack names no next page (%j)', async (metadata) => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    const message = { type: 'message', subtype: 'huddle_thread', ts: huddle.messageTs, room: { has_ended: false } };
    sim.script('conversations.replies', { json: { ok: true, messages: [message], response_metadata: metadata } });
    expect(await gateway.fetchHuddle(huddle)).toEqual({ state: 'in_progress', title: '', segments: [], transcriptFileId: '', searchedTs: huddle.messageTs });
    expect(sim.requestsFor('conversations.replies')).toHaveLength(1);
  });

  it.each([{ ok: true }, { ok: true, messages: 'none' }, { ok: true, messages: [] }, { ok: true, messages: [{ type: 'message', text: 'hello' }] }])(
    'fails clearly when the thread is not a huddle thread (%j)',
    async (json) => {
      const { sim, gateway } = setup();
      const huddle = sim.startHuddle();
      sim.script('conversations.replies', { json });
      const error = await failure(gateway.fetchHuddle(huddle));
      expect(error).toBeInstanceOf(NotAHuddleError);
      expect(error).toMatchObject({ name: 'NotAHuddleError' });
    },
  );

  it('fails with the code Slack gives when the thread cannot be read', async () => {
    const { gateway } = setup();
    const error = await failure(gateway.fetchHuddle({ channelId: 'C0NOWHERE', messageTs: '1767225600.000001' }));
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error).toMatchObject({ name: 'SlackApiError', code: 'thread_not_found' });
  });

  it('still reports the state of the huddle when Slack refuses to hand out the transcript file: no transcript', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    sim.endHuddle(huddle);
    sim.script('files.info', { json: { ok: false, error: 'file_not_found' } });
    expect(await gateway.fetchHuddle(huddle)).toEqual({ state: 'ended', title: '', segments: [], transcriptFileId: sim.transcriptFileId(huddle), searchedTs: NOTES_TS });
    // Next time it is there again.
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
  });

  it('carries on with the next file of the thread when Slack refuses to hand one out', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim, { notes: 'canvas_info' });
    const ok = { type: 'message', subtype: 'huddle_thread', ts: huddle.messageTs, room: {} };
    const files = slackReply('1767225600.000900', [{ id: 'F0GONE', filetype: 'png' }, { id: 'F0CANVAS', filetype: 'quip' }, { id: 'F0NEVER', filetype: 'quip' }]);
    sim.script('conversations.replies', { json: { ok: true, messages: [ok, files] } });
    sim.script(
      'files.info',
      { json: { ok: false, error: 'file_deleted' } },
      { json: { ok: true, file: { id: 'F0CANVAS', filetype: 'quip', huddle_transcript_file_id: sim.transcriptFileId(huddle) } } },
    );
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
    // Once the transcript is known, the remaining files are not asked.
    expect(sim.requestsFor('files.info').map((request) => request.args.file)).toEqual(['F0GONE', 'F0CANVAS', sim.transcriptFileId(huddle)]);
  });

  it('asks at most three files where the transcript is, each once, counting those of the first page and of the pages after it together', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const quip = (id: string) => ({ id, filetype: 'quip' });
    sim.script(
      'conversations.replies',
      page([huddleMessage(huddle.messageTs, [quip('F0A')]), slackReply('1767225600.000100', [quip('F0B')])], 'more'),
      page([slackReply('1767225600.000200', [quip('F0A'), quip('F0C'), quip('F0D')])]),
    );
    expect(await gateway.fetchHuddle(huddle)).toMatchObject({ segments: [], transcriptFileId: '' });
    expect(sim.requestsFor('files.info').map((request) => request.args.file)).toEqual(['F0A', 'F0B', 'F0C']);
  });

  it('does not ask the other files of the thread when the thread itself names the transcript', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    await gateway.fetchHuddle(huddle);
    expect(sim.requestsFor('files.info').map((request) => request.args)).toEqual([{ file: sim.transcriptFileId(huddle), include_transcription: 'true' }]);
  });

  it('fails when Slack cannot be reached for the transcript, rather than reporting an empty one', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    sim.script('files.info', { throws: new Error('connection reset') });
    await expect(gateway.fetchHuddle(huddle)).rejects.toThrow('connection reset');
    sim.script('files.info', { status: 500 });
    await expect(gateway.fetchHuddle(huddle)).rejects.toBeInstanceOf(SlackHttpError);
  });

  it('names no speaker for a line without one, and gives speakers Slack does not know a neutral, numbered label', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    sim.say(huddle, '誰かの声');
    sim.say(huddle, 'はじめまして。', '佐藤');
    sim.say(huddle, 'こんにちは。', '退職者');
    sim.say(huddle, 'よろしく。', '佐藤');
    sim.script('users.info', { json: { ok: true, user: { id: 'U1', profile: { display_name: '佐藤' } } } }, { json: { ok: false, error: 'user_not_found' } });
    expect((await gateway.fetchHuddle(huddle)).segments.map((segment) => segment.speaker)).toEqual(['', '佐藤', '参加者2', '佐藤']);
    expect(speakerLabel(2)).toBe('参加者2');
  });

  it('S8: shows a display name that reads as the label of an unnamed speaker in quotation marks, so that it cannot pass for one', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    sim.say(huddle, '本物です。', '参加者2');
    sim.say(huddle, 'こんにちは。', '退職者');
    sim.say(huddle, 'やあ。', '参加者１');
    sim.script('users.info', { json: { ok: true, user: { real_name: '参加者2' } } }, { json: { ok: false, error: 'user_not_found' } });
    expect((await gateway.fetchHuddle(huddle)).segments.map((segment) => segment.speaker)).toEqual(['「参加者2」', '参加者2', '「参加者１」']);
  });

  it('labels a speaker whose profile holds no name at all', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    sim.say(huddle, 'もしもし。', '名無し');
    sim.script('users.info', { json: { ok: true, user: {} } });
    expect((await gateway.fetchHuddle(huddle)).segments[0]?.speaker).toBe('参加者1');
  });

  it('looks a speaker up once per process, whether Slack knew the name or refused to tell', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    sim.say(huddle, 'こんにちは。', '退職者');
    sim.script('users.info', { json: { ok: true, user: { real_name: '佐藤' } } }, { json: { ok: true, user: { real_name: '鈴木' } } }, { json: { ok: false, error: 'missing_scope' } });
    const first = await gateway.fetchHuddle(huddle);
    const second = await gateway.fetchHuddle(huddle);
    expect(first.segments.map((segment) => segment.speaker)).toEqual(['佐藤', '鈴木', '佐藤', '参加者3']);
    expect(second).toEqual(first);
    expect(sim.requestsFor('users.info').map((request) => request.args.user)).toEqual([sim.user('佐藤'), sim.user('鈴木'), sim.user('退職者')]);
  });

  it('fails when Slack cannot be reached for a name (a label now and the name later would read as a changed line), and asks again next time', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    sim.script('users.info', { throws: new Error('connection reset') });
    await expect(gateway.fetchHuddle(huddle)).rejects.toThrow('connection reset');
    sim.script('users.info', { status: 502 });
    await expect(gateway.fetchHuddle(huddle)).rejects.toMatchObject({ name: 'SlackHttpError', status: 502 });
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
  });

  it(`looks up the first ${MAX_SPEAKER_LOOKUPS} speakers of a transcript; the others get their label without a request`, async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    for (let n = 1; n <= MAX_SPEAKER_LOOKUPS + 2; n += 1) sim.say(huddle, `発言 ${n}`, `話者${n}`);
    const speakers = (await gateway.fetchHuddle(huddle)).segments.map((segment) => segment.speaker);
    expect(MAX_SPEAKER_LOOKUPS).toBe(50);
    expect(speakers.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, index) => `話者${index + 1}`));
    expect(speakers.slice(50)).toEqual(['参加者51', '参加者52']);
    expect(sim.requestsFor('users.info')).toHaveLength(50);
    // Not remembered as unknown: in a transcript where that person is among the first, the name is looked up.
    const other = sim.startHuddle();
    sim.say(other, 'やあ。', '話者52');
    expect((await gateway.fetchHuddle(other)).segments[0]?.speaker).toBe('話者52');
  });

  it(`remembers ${SPEAKER_CACHE_SIZE} names; one more and it starts over instead of growing`, async () => {
    const { sim, gateway } = setup();
    const huddles = Array.from({ length: SPEAKER_CACHE_SIZE / MAX_SPEAKER_LOOKUPS }, (_, h) => {
      const huddle = sim.startHuddle();
      for (let n = 0; n < MAX_SPEAKER_LOOKUPS; n += 1) sim.say(huddle, 'はい。', `話者${h}-${n}`);
      return huddle;
    });
    for (const huddle of huddles) await gateway.fetchHuddle(huddle);
    expect(SPEAKER_CACHE_SIZE).toBe(1000);
    expect(sim.requestsFor('users.info')).toHaveLength(1000);
    // Exactly full: everybody is still remembered.
    await gateway.fetchHuddle(huddles[0]!);
    expect(sim.requestsFor('users.info')).toHaveLength(1000);
    const extra = sim.startHuddle();
    sim.say(extra, 'はい。', 'もう一人');
    await gateway.fetchHuddle(extra);
    expect(sim.requestsFor('users.info')).toHaveLength(1001);
    await gateway.fetchHuddle(huddles[0]!);
    expect(sim.requestsFor('users.info')).toHaveLength(1051);
    // The one that made it overflow is remembered in the new round.
    await gateway.fetchHuddle(extra);
    expect(sim.requestsFor('users.info')).toHaveLength(1051);
  });
});

describe('HttpSlackGateway.postBoardLink', () => {
  it('replies in the huddle thread with the board link and returns the timestamp of the reply', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const ts = await gateway.postBoardLink(huddle, LINK);
    expect(sim.replies).toEqual([{ ...huddle, ts, text: boardLinkText(LINK) }]);
    expect(ts).toMatch(/^\d+\.\d{6}$/);
  });

  it('asks Slack not to fetch a preview of the link', async () => {
    const { sim, gateway } = setup();
    await gateway.postBoardLink(sim.startHuddle(), LINK);
    expect(sim.requestsFor('chat.postMessage')[0]?.args).toMatchObject({ unfurl_links: 'false', unfurl_media: 'false' });
  });

  it('fails with the code Slack gives when the bot may not post there', async () => {
    const { gateway } = setup();
    await expect(gateway.postBoardLink({ channelId: 'C0NOWHERE', messageTs: '1767225600.000001' }, LINK)).rejects.toMatchObject({ code: 'channel_not_found' });
  });

  it.each([{ ok: true }, { ok: true, ts: 1767225600.0002 }, { ok: true, ts: 'yesterday' }])('fails when Slack does not say which message it posted (%j)', async (json) => {
    const { sim, gateway } = setup();
    sim.script('chat.postMessage', { json });
    await expect(gateway.postBoardLink(sim.startHuddle(), LINK)).rejects.toBeInstanceOf(InvalidSlackIdError);
  });
});

describe('HttpSlackGateway.updateBoardLink', () => {
  it('rewrites the posted reply in place with the new link: same message, same thread', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const other = await gateway.postBoardLink(sim.startHuddle(), 'https://board.example/#/m/other/k');
    const ts = await gateway.postBoardLink(huddle, LINK);
    await gateway.updateBoardLink(huddle.channelId, ts, 'https://board.example/#/m/meeting-1/key-2');
    expect(sim.replies.find((reply) => reply.ts === ts)).toEqual({ ...huddle, ts, text: boardLinkText('https://board.example/#/m/meeting-1/key-2') });
    expect(sim.replies.find((reply) => reply.ts === other)?.text).toBe(boardLinkText('https://board.example/#/m/other/k'));
  });

  it('carries on when the reply is gone', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    await expect(gateway.updateBoardLink(huddle.channelId, '1767225600.999000', LINK)).resolves.toBeUndefined();
    expect(sim.replies).toEqual([]);
  });

  it('fails for every other refusal, and when Slack cannot be reached', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const ts = await gateway.postBoardLink(huddle, LINK);
    sim.script('chat.update', { json: { ok: false, error: 'cant_update_message' } }, { throws: new Error('message_not_found') }, { status: 500 });
    await expect(gateway.updateBoardLink(huddle.channelId, ts, LINK)).rejects.toMatchObject({ name: 'SlackApiError', code: 'cant_update_message' });
    // Only Slack's own answer counts as "gone", not an error that merely reads like it.
    await expect(gateway.updateBoardLink(huddle.channelId, ts, LINK)).rejects.toThrow('message_not_found');
    await expect(gateway.updateBoardLink(huddle.channelId, ts, LINK)).rejects.toMatchObject({ status: 500 });
  });
});

describe('HttpSlackGateway.removeBoardLink', () => {
  it('deletes the posted reply and leaves the rest of the workspace alone', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const other = await gateway.postBoardLink(sim.startHuddle(), LINK);
    const ts = await gateway.postBoardLink(huddle, LINK);
    await gateway.removeBoardLink(huddle.channelId, ts);
    expect(sim.replies.map((reply) => reply.ts)).toEqual([other]);
  });

  it('ignores a reply that is already gone', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const ts = await gateway.postBoardLink(huddle, LINK);
    await gateway.removeBoardLink(huddle.channelId, ts);
    await expect(gateway.removeBoardLink(huddle.channelId, ts)).resolves.toBeUndefined();
  });

  it('fails for every other refusal, and when Slack cannot be reached', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const ts = await gateway.postBoardLink(huddle, LINK);
    sim.script('chat.delete', { json: { ok: false, error: 'cant_delete_message' } }, { throws: new Error('connection reset') });
    await expect(gateway.removeBoardLink(huddle.channelId, ts)).rejects.toMatchObject({ code: 'cant_delete_message' });
    await expect(gateway.removeBoardLink(huddle.channelId, ts)).rejects.toThrow('connection reset');
    expect(sim.replies).toHaveLength(1);
  });
});

describe('where requests go and what they carry', () => {
  it('posts form-encoded arguments to https://slack.com/api/<method>, with the bot token in the Authorization header', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    const ts = await gateway.postBoardLink(huddle, LINK);
    await gateway.fetchHuddle(huddle);
    await gateway.updateBoardLink(huddle.channelId, ts, LINK);
    await gateway.removeBoardLink(huddle.channelId, ts);
    expect([...new Set(sim.requests.map((request) => request.url))]).toEqual([
      'https://slack.com/api/chat.postMessage',
      'https://slack.com/api/conversations.replies',
      'https://slack.com/api/files.info',
      'https://slack.com/api/users.info',
      'https://slack.com/api/chat.update',
      'https://slack.com/api/chat.delete',
    ]);
    for (const request of sim.requests) {
      expect(request.headers).toEqual({ Authorization: `Bearer ${sim.botToken}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' });
    }
    expect(sim.requestsFor('conversations.replies')[0]?.args).toEqual({ channel: huddle.channelId, ts: huddle.messageTs, limit: '100' });
    expect(sim.requestsFor('chat.update')[0]?.args).toEqual({ channel: huddle.channelId, ts, text: boardLinkText(LINK) });
    expect(sim.requestsFor('chat.delete')[0]?.args).toEqual({ channel: huddle.channelId, ts });
  });

  it('sends the request as a POST whose body is the encoded arguments', async () => {
    const seen: RequestInit[] = [];
    const fetchOnce = (async (_url: unknown, init?: RequestInit) => {
      seen.push(init as RequestInit);
      return new Response(JSON.stringify({ ok: true, ts: '1767225600.000002' }));
    }) as typeof fetch;
    const gateway = new HttpSlackGateway({ token: 'xoxb-t', fetch: fetchOnce, sleep: async () => {} });
    await gateway.postBoardLink({ channelId: 'C0GENERAL', messageTs: '1767225600.000001' }, 'https://b.example/#/m/a/b?x=1&y=2');
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.body).toBe(
      new URLSearchParams({
        channel: 'C0GENERAL',
        thread_ts: '1767225600.000001',
        text: boardLinkText('https://b.example/#/m/a/b?x=1&y=2'),
        unfurl_links: 'false',
        unfurl_media: 'false',
      }).toString(),
    );
  });

  it('talks to the base URL it is configured with', async () => {
    const { sim, gateway } = setup({ baseUrl: 'http://127.0.0.1:9' });
    await gateway.postBoardLink(sim.startHuddle(), LINK);
    expect(sim.requests[0]?.url).toBe('http://127.0.0.1:9/api/chat.postMessage');
  });

  it('never takes a URL from a payload: a file is read by its id, whatever addresses its object carries', async () => {
    const { sim, gateway } = setup();
    const huddle = huddleWithTalk(sim);
    const message = { type: 'message', subtype: 'huddle_thread', ts: huddle.messageTs, room: {} };
    const file = { id: sim.transcriptFileId(huddle), filetype: 'huddle_transcript', url_private: 'https://evil.example/steal', url_private_download: 'http://169.254.169.254/' };
    sim.script('conversations.replies', { json: { ok: true, messages: [{ ...message, files: [file] }] } });
    await gateway.fetchHuddle(huddle);
    expect(sim.requests.every((request) => request.url.startsWith('https://slack.com/api/'))).toBe(true);
  });
});

describe('ids sent to Slack', () => {
  const BAD_IDS = ['', 'c0general', 'C0GENERAL&token=x', 'C0/../admin', 'C0 GENERAL', 'C'.repeat(21)];
  const BAD_TS = ['', '1767225600', '1767225600.000001&x=1', 'now', '1767225600.0000001'];
  const TS = '1767225600.000001';

  it.each(BAD_IDS)('refuses the channel %j before any request, for every operation', async (channelId) => {
    const { sim, gateway } = setup();
    for (const attempt of [
      gateway.fetchHuddle({ channelId, messageTs: TS }),
      gateway.postBoardLink({ channelId, messageTs: TS }, LINK),
      gateway.updateBoardLink(channelId, TS, LINK),
      gateway.removeBoardLink(channelId, TS),
    ]) {
      const error = await failure(attempt);
      expect(error).toBeInstanceOf(InvalidSlackIdError);
      expect(error).toMatchObject({ name: 'InvalidSlackIdError' });
      expect((error as Error).message).not.toContain('token=x');
    }
    expect(sim.requests).toEqual([]);
  });

  it.each(BAD_TS)('refuses the timestamp %j before any request, for every operation', async (ts) => {
    const { sim, gateway } = setup();
    for (const attempt of [
      gateway.fetchHuddle({ channelId: 'C0GENERAL', messageTs: ts }),
      gateway.postBoardLink({ channelId: 'C0GENERAL', messageTs: ts }, LINK),
      gateway.updateBoardLink('C0GENERAL', ts, LINK),
      gateway.removeBoardLink('C0GENERAL', ts),
    ]) {
      await expect(attempt).rejects.toBeInstanceOf(InvalidSlackIdError);
    }
    expect(sim.requests).toEqual([]);
  });

  it.each([undefined, null, 7, ['C0GENERAL']])('refuses %j for an id', async (value) => {
    const { sim, gateway } = setup();
    await expect(gateway.fetchHuddle({ channelId: value as unknown as string, messageTs: TS })).rejects.toBeInstanceOf(InvalidSlackIdError);
    await expect(gateway.fetchHuddle({ channelId: 'C0GENERAL', messageTs: value as unknown as string })).rejects.toBeInstanceOf(InvalidSlackIdError);
    expect(sim.requests).toEqual([]);
  });
});

describe('Slack is off without a bot token', () => {
  it('refuses every operation without sending anything', async () => {
    const { sim, gateway } = setup({ token: '' });
    const huddle = huddleWithTalk(sim);
    for (const attempt of [
      gateway.fetchHuddle(huddle),
      gateway.postBoardLink(huddle, LINK),
      gateway.updateBoardLink(huddle.channelId, '1767225600.000001', LINK),
      gateway.removeBoardLink(huddle.channelId, '1767225600.000001'),
    ]) {
      const error = await failure(attempt);
      expect(error).toBeInstanceOf(SlackNotConfiguredError);
      expect(error).toMatchObject({ name: 'SlackNotConfiguredError' });
    }
    expect(sim.requests).toEqual([]);
    expect(sim.replies).toEqual([]);
  });
});

describe('HttpSlackGateway error handling', () => {
  it('waits for Retry-After and retries when Slack answers 429 to a read', async () => {
    const { sim, gateway, sleeps } = setup();
    const huddle = huddleWithTalk(sim);
    sim.script('conversations.replies', { status: 429, headers: { 'Retry-After': '2' } }, { status: 429, headers: { 'Retry-After': '0.5' } });
    expect((await gateway.fetchHuddle(huddle)).segments).toMatchObject(TALK);
    expect(sleeps).toEqual([2000, 500]);
  });

  it('waits one second when Retry-After is missing or unusable', async () => {
    const { sim, gateway, sleeps } = setup();
    sim.script('files.info', { status: 429 }, { status: 429, headers: { 'Retry-After': 'soon' } });
    expect((await gateway.fetchHuddle(huddleWithTalk(sim))).segments).toMatchObject(TALK);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('never waits longer than five seconds, whatever Retry-After says', async () => {
    const { sim, gateway, sleeps } = setup();
    sim.script('users.info', { status: 429, headers: { 'Retry-After': '5' } }, { status: 429, headers: { 'Retry-After': '3600' } });
    expect((await gateway.fetchHuddle(huddleWithTalk(sim))).segments).toMatchObject(TALK);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it('gives up after three attempts and reports the status', async () => {
    const { sim, gateway, sleeps } = setup();
    sim.script('conversations.replies', { status: 429 }, { status: 429 }, { status: 429 });
    const error = await failure(gateway.fetchHuddle(sim.startHuddle()));
    expect(error).toBeInstanceOf(SlackHttpError);
    expect(error).toMatchObject({ name: 'SlackHttpError', status: 429 });
    expect(sim.requests).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it('S3 / S4: never waits out a rate limit for the board link: one attempt, then it fails with the status, for posting, rewriting and removing alike', async () => {
    const { sim, gateway, sleeps } = setup();
    const huddle = sim.startHuddle();
    const ts = await gateway.postBoardLink(huddle, LINK);
    const limited = { status: 429, headers: { 'Retry-After': '1' } };
    sim.script('chat.postMessage', limited);
    sim.script('chat.update', limited);
    sim.script('chat.delete', limited);
    const before = sim.requests.length;
    for (const attempt of [gateway.postBoardLink(huddle, LINK), gateway.updateBoardLink(huddle.channelId, ts, 'https://board.example/#/m/meeting-1/key-2'), gateway.removeBoardLink(huddle.channelId, ts)]) {
      const error = await failure(attempt);
      expect(error).toBeInstanceOf(SlackHttpError);
      expect(error).toMatchObject({ status: 429 });
    }
    expect(sim.requests).toHaveLength(before + 3);
    expect(sleeps).toEqual([]);
    // Nothing was written: the one reply still carries the first link.
    expect(sim.replies).toEqual([{ ...huddle, ts, text: boardLinkText(LINK) }]);
  });

  it.each([400, 401, 404, 500, 503])('fails immediately with the status on HTTP %d, without retrying', async (status) => {
    const { sim, gateway, sleeps } = setup();
    sim.script('chat.postMessage', { status, json: { ok: true, ts: '1767225600.000001' } });
    await expect(gateway.postBoardLink(sim.startHuddle(), LINK)).rejects.toMatchObject({ status });
    expect(sim.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('takes an answer for a refusal unless it says ok: true, and reports the code Slack gave', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const codes: unknown[] = [];
    for (const json of [{ ok: false, error: 'not_in_channel' }, { ok: 'true', ts: '1767225600.000001' }, { ts: '1767225600.000001' }, null, { ok: false, error: 'Not a code!' }, { ok: false, error: 7 }, { ok: false, error: 'x'.repeat(61) }]) {
      sim.script('chat.postMessage', { json });
      const error = await failure(gateway.postBoardLink(huddle, LINK));
      expect(error).toBeInstanceOf(SlackApiError);
      codes.push((error as SlackApiError).code);
    }
    expect(codes).toEqual(['not_in_channel', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
  });

  it('takes a code of 60 lower-case letters, digits and underscores', async () => {
    const { sim, gateway } = setup();
    const code = 'token_revoked_2'.padEnd(60, 'x');
    sim.script('chat.postMessage', { json: { ok: false, error: code } });
    await expect(gateway.postBoardLink(sim.startHuddle(), LINK)).rejects.toMatchObject({ code });
  });

  it('never repeats the token or what Slack sent in an error', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    sim.script('chat.postMessage', { json: { ok: false, error: `leak ${sim.botToken}` } }, { status: 500, json: { secret: 'transcript text' } });
    for (let i = 0; i < 2; i += 1) {
      const error = (await failure(gateway.postBoardLink(huddle, LINK))) as Error;
      expect(String(error)).not.toContain(sim.botToken);
      expect(String(error)).not.toContain('transcript text');
      expect(String(error)).not.toContain(LINK);
    }
  });

  it('gives every read, retries included, its own 10 second deadline, and every call about the board link 5 seconds', async () => {
    const asked: number[] = [];
    const signals: AbortSignal[] = [];
    const abortAfter = (ms: number): AbortSignal => {
      asked.push(ms);
      const signal = new AbortController().signal;
      signals.push(signal);
      return signal;
    };
    const { sim, gateway } = setup({ abortAfter });
    const huddle = sim.startHuddle({ notes: 'off' });
    sim.script('conversations.replies', { status: 429 });
    await gateway.fetchHuddle(huddle);
    expect(asked).toEqual([10_000, 10_000]);
    expect(sim.requests.map((request) => request.signal)).toEqual(signals);
    expect(signals[0]).not.toBe(signals[1]);
    const ts = await gateway.postBoardLink(huddle, LINK);
    await gateway.updateBoardLink(huddle.channelId, ts, LINK);
    await gateway.removeBoardLink(huddle.channelId, ts);
    expect(LINK_TIMEOUT_MS).toBe(5000);
    expect(asked.slice(2)).toEqual([5000, 5000, 5000]);
  });

  it('follows no redirect: the call fails, and neither the request nor the token goes anywhere but slack.com', async () => {
    const { sim, gateway } = setup();
    const huddle = sim.startHuddle();
    const elsewhere = { status: 302, headers: { location: 'https://slack.example/api/elsewhere' } };
    sim.script('chat.postMessage', elsewhere);
    sim.script('conversations.replies', elsewhere);
    expect(await failure(gateway.postBoardLink(huddle, LINK))).toBeInstanceOf(TypeError);
    expect(await failure(gateway.fetchHuddle(huddle))).toBeInstanceOf(TypeError);
    expect(sim.requests.map((request) => request.url)).toEqual(['https://slack.com/api/chat.postMessage', 'https://slack.com/api/conversations.replies']);
    expect(sim.replies).toEqual([]);
  });

  it('uses a real timeout signal unless told otherwise', async () => {
    const { sim, gateway } = setup();
    await gateway.postBoardLink(sim.startHuddle(), LINK);
    expect(sim.requests[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(sim.requests[0]?.signal?.aborted).toBe(false);
  });

  it('fails with the abort reason when a request runs into its deadline', async () => {
    const abortable = (async (_url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return new Response('{}');
    }) as typeof fetch;
    const gateway = new HttpSlackGateway({ token: 't', fetch: abortable, sleep: async () => {}, abortAfter: () => AbortSignal.abort(new Error('deadline')) });
    await expect(gateway.removeBoardLink('C0GENERAL', '1767225600.000001')).rejects.toThrow('deadline');
  });
});
