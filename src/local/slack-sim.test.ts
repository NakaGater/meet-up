/**
 * The Slack simulator itself: what it delivers as events and what it answers as the Web API. These are the
 * payload shapes the system ASSUMES Slack has (the list at the top of src/adapters/slack-http.ts), written
 * out in full, so that a change of the simulator is a visible change of those assumptions.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SlackHuddleRef } from '../core/ports.js';
import { SlackSimulator } from './slack-sim.js';

const NOW_MS = Date.parse('2026-01-01T00:00:00.000Z');
const NOW = NOW_MS / 1000;

function setup() {
  const clock = { ms: NOW_MS };
  const sim = new SlackSimulator(() => clock.ms);
  /** One call of the Web API with the bot's token: the JSON Slack answers. */
  const api = async (method: string, args: Record<string, string> = {}, token = sim.botToken): Promise<any> => {
    const response = await sim.fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: new URLSearchParams(args).toString(),
    });
    return response.json();
  };
  const thread = (ref: SlackHuddleRef, more: Record<string, string> = {}): Promise<any> =>
    api('conversations.replies', { channel: ref.channelId, ts: ref.messageTs, limit: '100', ...more });
  return { sim, clock, api, thread };
}

const room = (ts: string, over: Record<string, unknown> = {}) => ({
  id: `R${ts.replace('.', '')}`,
  name: '',
  channels: ['C0GENERAL'],
  participants: [],
  date_start: NOW,
  date_end: 0,
  has_ended: false,
  ...over,
});
const huddleMessage = (ts: string, over: Record<string, unknown> = {}) => ({
  type: 'message',
  subtype: 'huddle_thread',
  ts,
  user: 'USLACKBOT',
  text: 'A huddle started',
  room: room(ts, over),
});

describe('Slack simulator: the workspace', () => {
  it('is one workspace and one app, with a signing secret and a bot token of its own unless given others', () => {
    const { sim } = setup();
    expect([sim.teamId, sim.appId, sim.signingSecret, sim.botToken]).toEqual(['T0LOCAL', 'A0LOCAL', 'local-slack-signing-secret-0123456789', 'xoxb-local-bot-token']);
    const other = new SlackSimulator(() => NOW_MS, 'secret-2', 'xoxb-2');
    expect([other.signingSecret, other.botToken]).toEqual(['secret-2', 'xoxb-2']);
    expect([sim.replies, sim.requests, sim.maxPageSize]).toEqual([[], [], 100]);
  });

  it('starts a huddle in #general, or in the channel named, with a timestamp of the clock that no other message has', () => {
    const { sim } = setup();
    expect(sim.startHuddle()).toEqual({ channelId: 'C0GENERAL', messageTs: `${NOW}.000001` });
    expect(sim.startHuddle({ channelId: 'C0DESIGN' })).toEqual({ channelId: 'C0DESIGN', messageTs: `${NOW}.000002` });
  });

  it('knows a user by display name: the same name is the same user', () => {
    const { sim } = setup();
    expect([sim.user('Ann'), sim.user('Bob'), sim.user('Ann')]).toEqual(['U000001', 'U000002', 'U000001']);
  });

  it('does not know a huddle that was never started', () => {
    const { sim } = setup();
    const ref = sim.startHuddle();
    const unknown = { channelId: 'C0OTHER', messageTs: ref.messageTs };
    expect(() => sim.say(unknown, 'x')).toThrow(`unknown huddle C0OTHER/${ref.messageTs}`);
    expect(() => sim.endHuddle(unknown)).toThrow('unknown huddle');
    expect(() => sim.chat(unknown, 'x')).toThrow('unknown huddle');
    expect(() => sim.event(unknown)).toThrow('unknown huddle');
    expect(() => sim.transcriptFileId(unknown)).toThrow('unknown huddle');
  });
});

describe('Slack simulator: the Events API', () => {
  it('delivers the start of a huddle as the huddle thread message itself, in an event_callback of its workspace and app', () => {
    const { sim } = setup();
    const ref = sim.startHuddle({ name: 'Design review' });
    expect(sim.event(ref)).toEqual({
      type: 'event_callback',
      team_id: 'T0LOCAL',
      api_app_id: 'A0LOCAL',
      event_id: 'Ev000002',
      event_time: NOW,
      event: { ...huddleMessage(ref.messageTs, { name: 'Design review' }), channel: 'C0GENERAL' },
    });
  });

  it('delivers everything after that as an edit of the huddle message as it reads now, each time as a new delivery', () => {
    const { sim, clock } = setup();
    const ref = sim.startHuddle();
    sim.event(ref);
    sim.say(ref, 'hello', 'Ann');
    sim.say(ref, 'again', 'Ann');
    sim.say(ref, 'somebody', '');
    clock.ms += 90_000;
    sim.endHuddle(ref);
    const message = huddleMessage(ref.messageTs, { participants: ['U000003'], date_end: NOW + 90, has_ended: true });
    expect(sim.event(ref)).toEqual({
      type: 'event_callback',
      team_id: 'T0LOCAL',
      api_app_id: 'A0LOCAL',
      event_id: 'Ev000005',
      event_time: NOW + 90,
      event: { type: 'message', subtype: 'message_changed', channel: 'C0GENERAL', ts: `${NOW + 90}.000004`, message, hidden: true },
    });
    expect(sim.event(ref)).toMatchObject({ event_id: 'Ev000007', event: { subtype: 'message_changed', ts: `${NOW + 90}.000006` } });
  });

  it('signs a body like Slack: v0=HMAC-SHA256(secret, "v0:<timestamp>:<body>"), with the time of its clock unless told another', () => {
    const { sim } = setup();
    const hmac = (timestamp: number): string => `v0=${createHmac('sha256', sim.signingSecret).update(`v0:${timestamp}:{"a":1}`).digest('hex')}`;
    expect(sim.sign('{"a":1}')).toEqual({ 'x-slack-request-timestamp': String(NOW), 'x-slack-signature': hmac(NOW) });
    expect(sim.sign('{"a":1}', 42)).toEqual({ 'x-slack-request-timestamp': '42', 'x-slack-signature': hmac(42) });
  });
});

describe('Slack simulator: the Web API', () => {
  it('refuses a call without its bot token, and records every call it gets', async () => {
    const { sim, api } = setup();
    const ref = sim.startHuddle();
    expect(await api('conversations.replies', { channel: ref.channelId, ts: ref.messageTs, limit: '5' }, 'xoxb-wrong')).toEqual({ ok: false, error: 'invalid_auth' });
    expect(sim.requests).toEqual([
      {
        method: 'conversations.replies',
        url: 'https://slack.com/api/conversations.replies',
        headers: { Authorization: 'Bearer xoxb-wrong' },
        args: { channel: ref.channelId, ts: ref.messageTs, limit: '5' },
        signal: undefined,
      },
    ]);
    expect(sim.requestsFor('conversations.replies')).toHaveLength(1);
    expect(sim.requestsFor('files.info')).toEqual([]);
  });

  it('does not know a method the system never calls', async () => {
    const { sim, api } = setup();
    const ref = sim.startHuddle();
    expect(await api('chat.postEphemeral', { channel: ref.channelId, ts: ref.messageTs })).toEqual({ ok: false, error: 'unknown_method' });
  });

  it('conversations.replies: the huddle message first, then the chat and the replies of that thread, then the notes', async () => {
    const { sim, api, thread } = setup();
    const other = sim.startHuddle();
    const ref = sim.startHuddle();
    sim.chat(ref, 'joining in a minute');
    sim.chat(other, 'wrong thread');
    const posted = await api('chat.postMessage', { channel: ref.channelId, thread_ts: ref.messageTs, text: 'the link' });
    await api('chat.postMessage', { channel: other.channelId, thread_ts: other.messageTs, text: 'the other link' });
    expect(posted).toEqual({ ok: true, channel: 'C0GENERAL', ts: `${NOW}.000005` });
    expect(await thread(ref)).toEqual({
      ok: true,
      messages: [
        huddleMessage(ref.messageTs),
        { type: 'message', ts: `${NOW}.000003`, user: 'U0MEMBER', text: 'joining in a minute' },
        { type: 'message', ts: `${NOW}.000005`, user: 'U0BOT', text: 'the link' },
        { type: 'message', ts: `${NOW}.999999`, user: 'USLACKBOT', text: 'Huddle notes', files: [{ id: sim.transcriptFileId(ref), filetype: 'huddle_transcript' }] },
      ],
      has_more: false,
      response_metadata: { next_cursor: '' },
    });
    expect(await api('conversations.replies', { channel: 'C0OTHER', ts: ref.messageTs, limit: '100' })).toEqual({ ok: false, error: 'thread_not_found' });
  });

  it('conversations.replies: the replies in the order of their timestamps, whoever wrote them; with `oldest` only those after it, the huddle message still first', async () => {
    const { sim, api, thread, clock } = setup();
    const ref = sim.startHuddle();
    sim.chat(ref, 'early');
    clock.ms += 2000;
    await api('chat.postMessage', { channel: ref.channelId, thread_ts: ref.messageTs, text: 'the link' });
    clock.ms += 9000;
    sim.chat(ref, 'late');
    const texts = (page: { messages: Array<{ text: string }> }): string[] => page.messages.map((message) => message.text);
    // The notes were posted when the huddle began (their timestamp says so): they come before what was written seconds later.
    expect(texts(await thread(ref))).toEqual(['A huddle started', 'early', 'Huddle notes', 'the link', 'late']);
    expect(texts(await thread(ref, { oldest: `${NOW}.000002` }))).toEqual(['A huddle started', 'Huddle notes', 'the link', 'late']);
    expect(texts(await thread(ref, { oldest: `${NOW}.999999` }))).toEqual(['A huddle started', 'the link', 'late']);
    // By the numbers: second 9 lies before second 10, whatever the counters.
    expect(texts(await thread(ref, { oldest: `${NOW + 9}.999999` }))).toEqual(['A huddle started', 'late']);
    expect(texts(await thread(ref, { oldest: `${NOW + 11}.000005` }))).toEqual(['A huddle started']);
    expect(texts(await thread(ref, { oldest: '9.999999' }))).toEqual(['A huddle started', 'early', 'Huddle notes', 'the link', 'late']);
  });

  it('conversations.replies: a member can share files in the thread, also the transcript or the canvas of another huddle', async () => {
    const { sim, thread } = setup();
    const other = sim.startHuddle({ notes: 'canvas' });
    const plain = sim.startHuddle({ notes: 'canvas_info' });
    const ref = sim.startHuddle({ notes: 'off' });
    const transcript = { id: sim.transcriptFileId(other), filetype: 'huddle_transcript' };
    expect(sim.canvasFile(other)).toEqual({ id: `F${other.messageTs.replace('.', '')}C`, filetype: 'quip', huddle_transcript_file_id: transcript.id });
    expect(sim.canvasFile(plain)).toEqual({ id: `F${plain.messageTs.replace('.', '')}C`, filetype: 'quip' });
    sim.chat(ref, 'fyi', [transcript, sim.canvasFile(other)]);
    sim.chat(ref, 'no files');
    expect((await thread(ref)).messages.slice(1)).toEqual([
      { type: 'message', ts: `${NOW}.000004`, user: 'U0MEMBER', text: 'fyi', files: [transcript, sim.canvasFile(other)] },
      { type: 'message', ts: `${NOW}.000005`, user: 'U0MEMBER', text: 'no files' },
    ]);
    expect(() => sim.canvasFile({ channelId: 'C0NONE', messageTs: '1.1' })).toThrow('unknown huddle');
  });

  it('conversations.replies: pages of at most `limit` and at most its own page size, with a cursor while there is more', async () => {
    const { sim, thread } = setup();
    const ref = sim.startHuddle({ notes: 'off' });
    for (const text of ['one', 'two', 'three']) sim.chat(ref, text);
    const texts = (page: { messages: Array<{ text: string }> }): string[] => page.messages.map((message) => message.text);
    const first = await thread(ref, { limit: '2' });
    expect([texts(first), first.has_more, first.response_metadata]).toEqual([['A huddle started', 'one'], true, { next_cursor: '2' }]);
    const second = await thread(ref, { limit: '2', cursor: '2' });
    expect([texts(second), second.has_more, second.response_metadata]).toEqual([['two', 'three'], false, { next_cursor: '' }]);
    sim.maxPageSize = 3;
    const capped = await thread(ref, { limit: '100' });
    expect([texts(capped), capped.has_more, capped.response_metadata]).toEqual([['A huddle started', 'one', 'two'], true, { next_cursor: '3' }]);
    const rest = await thread(ref, { limit: '100', cursor: '3' });
    expect([texts(rest), rest.has_more, rest.response_metadata]).toEqual([['three'], false, { next_cursor: '' }]);
  });

  it('shows the notes where the huddle was told to: the transcript file in the thread, or a canvas that names it, or one that does only when read', async () => {
    const { sim, api, thread } = setup();
    const notesOf = async (ref: SlackHuddleRef): Promise<unknown> => (await thread(ref)).messages.slice(1);
    const transcript = (ref: SlackHuddleRef) => ({ id: `F${ref.messageTs.replace('.', '')}T`, filetype: 'huddle_transcript' });
    const canvasId = (ref: SlackHuddleRef): string => `F${ref.messageTs.replace('.', '')}C`;
    const notes = (files: unknown[]) => [{ type: 'message', ts: `${NOW}.999999`, user: 'USLACKBOT', text: 'Huddle notes', files }];

    const file = sim.startHuddle({ notes: 'file' });
    expect(sim.transcriptFileId(file)).toBe(transcript(file).id);
    expect(await notesOf(file)).toEqual(notes([transcript(file)]));
    expect(await api('files.info', { file: canvasId(file) })).toEqual({ ok: true, file: { id: canvasId(file), filetype: 'quip' } });

    const canvas = sim.startHuddle({ notes: 'canvas' });
    expect(await notesOf(canvas)).toEqual(notes([{ id: canvasId(canvas), filetype: 'quip', huddle_transcript_file_id: transcript(canvas).id }]));
    expect(await api('files.info', { file: canvasId(canvas) })).toEqual({ ok: true, file: { id: canvasId(canvas), filetype: 'quip', huddle_transcript_file_id: transcript(canvas).id } });

    const info = sim.startHuddle({ notes: 'canvas_info' });
    expect(await notesOf(info)).toEqual(notes([{ id: canvasId(info), filetype: 'quip' }]));
    expect(await api('files.info', { file: canvasId(info) })).toEqual({ ok: true, file: { id: canvasId(info), filetype: 'quip', huddle_transcript_file_id: transcript(info).id } });

    const off = sim.startHuddle({ notes: 'off' });
    sim.say(off, 'nobody transcribes this');
    expect(await notesOf(off)).toEqual([]);
    expect(await api('files.info', { file: transcript(off).id, include_transcription: 'true' })).toEqual({ ok: false, error: 'file_not_found' });
    expect(await api('files.info', { file: canvasId(off) })).toEqual({ ok: false, error: 'file_not_found' });
  });

  it('shows the notes of a late huddle only once it has ended, dated at its end', async () => {
    const { sim, clock, api, thread } = setup();
    const ref = sim.startHuddle({ late: true });
    sim.say(ref, 'hello', 'Ann');
    const fileId = sim.transcriptFileId(ref);
    expect((await thread(ref)).messages).toEqual([huddleMessage(ref.messageTs, { participants: ['U000002'] })]);
    expect(await api('files.info', { file: fileId, include_transcription: 'true' })).toEqual({ ok: false, error: 'file_not_found' });
    clock.ms += 60_000;
    sim.endHuddle(ref);
    expect((await thread(ref)).messages.slice(1)).toEqual([
      { type: 'message', ts: `${NOW + 60}.999999`, user: 'USLACKBOT', text: 'Huddle notes', files: [{ id: fileId, filetype: 'huddle_transcript' }] },
    ]);
    expect((await api('files.info', { file: fileId, include_transcription: 'true' })).file.huddle_transcription.lines).toHaveLength(1);
  });

  it('files.info: the transcript lines with text, speaker and time into the huddle, only when the transcription is asked for', async () => {
    const { sim, clock, api } = setup();
    const ref = sim.startHuddle();
    expect(sim.say(ref, 'first', 'Ann')).toBe(0);
    clock.ms += 2500;
    expect(sim.say(ref, 'second')).toBe(1);
    const id = sim.transcriptFileId(ref);
    expect(await api('files.info', { file: id, include_transcription: 'true' })).toEqual({
      ok: true,
      file: {
        id,
        filetype: 'huddle_transcript',
        huddle_transcription: {
          lines: [
            { contents: 'first', start_time_ms: 0, user_id: 'U000002' },
            { contents: 'second', start_time_ms: 2500, user_id: '' },
          ],
        },
      },
    });
    expect(await api('files.info', { file: id })).toEqual({ ok: true, file: { id, filetype: 'huddle_transcript' } });
    expect(await api('files.info', { file: 'F0NOSUCHFILE', include_transcription: 'true' })).toEqual({ ok: false, error: 'file_not_found' });
  });

  it('users.info: handle, real name and display name of a user it knows', async () => {
    const { sim, api } = setup();
    const id = sim.user('Ann');
    expect(await api('users.info', { user: id })).toEqual({ ok: true, user: { id, name: `handle-${id}`, real_name: 'Ann', profile: { display_name: 'Ann' } } });
    expect(await api('users.info', { user: 'U0NOBODY' })).toEqual({ ok: false, error: 'user_not_found' });
  });

  it('chat.postMessage / chat.update / chat.delete: a reply in a huddle thread, rewritten and removed by channel and timestamp', async () => {
    const { sim, api } = setup();
    const ref = sim.startHuddle();
    const second = sim.startHuddle({ channelId: 'C0DESIGN' });
    expect(await api('chat.postMessage', { channel: 'C0OTHER', thread_ts: ref.messageTs, text: 'x' })).toEqual({ ok: false, error: 'channel_not_found' });
    const { ts } = await api('chat.postMessage', { channel: ref.channelId, thread_ts: ref.messageTs, text: 'one' });
    const other = await api('chat.postMessage', { channel: second.channelId, thread_ts: second.messageTs, text: 'two' });
    expect(sim.replies).toEqual([
      { channelId: 'C0GENERAL', messageTs: ref.messageTs, ts, text: 'one' },
      { channelId: 'C0DESIGN', messageTs: second.messageTs, ts: other.ts, text: 'two' },
    ]);
    // The right timestamp in the wrong channel is no message.
    expect(await api('chat.update', { channel: 'C0DESIGN', ts, text: 'hijacked' })).toEqual({ ok: false, error: 'message_not_found' });
    expect(await api('chat.delete', { channel: 'C0DESIGN', ts })).toEqual({ ok: false, error: 'message_not_found' });
    expect(await api('chat.update', { channel: 'C0GENERAL', ts: other.ts, text: 'hijacked' })).toEqual({ ok: false, error: 'message_not_found' });
    expect(await api('chat.update', { channel: 'C0GENERAL', ts, text: 'one, rewritten' })).toEqual({ ok: true, channel: 'C0GENERAL', ts });
    expect(sim.replies.map((reply) => reply.text)).toEqual(['one, rewritten', 'two']);
    expect(await api('chat.delete', { channel: 'C0GENERAL', ts })).toEqual({ ok: true, channel: 'C0GENERAL', ts });
    expect(sim.replies.map((reply) => reply.text)).toEqual(['two']);
    expect(await api('chat.delete', { channel: 'C0GENERAL', ts })).toEqual({ ok: false, error: 'message_not_found' });
  });

  it('can be told how to misbehave, one reply at a time per method, and then answers normally again', async () => {
    const { sim, api } = setup();
    const boom = new Error('connection reset');
    sim.script('users.info', { status: 503, json: { why: 'down' }, headers: { 'retry-after': '7' } }, { throws: boom });
    sim.script('users.info', { json: { ok: true, user: { name: 'scripted' } } }, {});
    const call = () => sim.fetch('https://slack.com/api/users.info', { method: 'POST', headers: { Authorization: 'Bearer none' }, body: 'user=U1' });
    const first = await call();
    expect([first.status, first.headers.get('retry-after'), await first.json()]).toEqual([503, '7', { why: 'down' }]);
    await expect(call()).rejects.toBe(boom);
    const third = await call();
    expect([third.status, await third.json()]).toEqual([200, { ok: true, user: { name: 'scripted' } }]);
    expect(await (await call()).json()).toEqual({});
    // Scripted replies of one method are not used up by another.
    sim.script('files.info', { status: 500 });
    expect(await api('users.info', { user: 'U1' })).toEqual({ ok: false, error: 'user_not_found' });
    expect(sim.requestsFor('users.info')).toHaveLength(5);
  });

  it('redirects like fetch: followed to wherever it points, or an error for a caller that forbids redirects', async () => {
    const { sim } = setup();
    const init = { method: 'POST', headers: { Authorization: `Bearer ${sim.botToken}` }, body: 'user=U1' };
    sim.script('users.info', { status: 302, headers: { location: 'https://elsewhere.example/api/users.info' } });
    expect(await (await sim.fetch('https://slack.com/api/users.info', init)).json()).toEqual({ ok: false, error: 'user_not_found' });
    expect(sim.requests.map((request) => request.url)).toEqual(['https://slack.com/api/users.info', 'https://elsewhere.example/api/users.info']);
    sim.script('users.info', { status: 302, headers: { location: 'https://elsewhere.example/api/users.info' } });
    await expect(sim.fetch('https://slack.com/api/users.info', { ...init, redirect: 'error' })).rejects.toBeInstanceOf(TypeError);
    expect(sim.requests).toHaveLength(3);
  });
});
