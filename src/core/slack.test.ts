import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  boardLinkText,
  laterTs,
  legacySlackSourceKey,
  MAX_SLACK_CHALLENGE,
  MAX_THREAD_FILES,
  MAX_TRANSCRIPT_LINES,
  parseHuddleMessage,
  parseHuddleThread,
  parseSlackEvent,
  parseThreadReplies,
  parseTranscriptLines,
  parseUserName,
  SLACK_ID,
  SLACKBOT_USER_ID,
  SLACK_MAX_SKEW_SECONDS,
  SLACK_TS,
  slackId,
  slackSourceKey,
  slackTs,
  speakerLabel,
  speakerName,
  transcriptFileId,
  verifySlackSignature,
} from './slack.js';

const MALFORMED: unknown[] = [undefined, null, 0, 42, true, 'text', [], [1], {}, () => 1];

describe('Slack ids and timestamps', () => {
  it.each(['T012ABCDEF', 'C1', 'U0000000000000000001', '0', 'F06ABC'])('takes %s for an id', (id) => {
    expect(SLACK_ID.test(id)).toBe(true);
    expect(slackId(id)).toBe(id);
  });

  it.each(['', 'c012', 'C012-1', 'C012/../x', 'C012 ', ' C012', 'C012\n', 'U00000000000000000012', 'Ｃ012', 'C012?a=1'])('refuses %j as an id', (id) => {
    expect(SLACK_ID.test(id)).toBe(false);
    expect(slackId(id)).toBe('');
  });

  it.each(MALFORMED)('reads %j as no id', (value) => {
    expect(slackId(value)).toBe('');
  });

  it.each(['1767225600.000100', '1.0', '123456789012.123456'])('takes %s for a timestamp', (ts) => {
    expect(SLACK_TS.test(ts)).toBe(true);
  });

  it.each(['', '1767225600', '1767225600.', '.000100', '1767225600.0001000', '1234567890123.1', '1767225600.0001 ', 'a.b', '1767225600.000100\n', '-1.5', '1767225600.000100&x=1'])(
    'refuses %j as a timestamp',
    (ts) => {
      expect(SLACK_TS.test(ts)).toBe(false);
    },
  );
});

describe('verifySlackSignature', () => {
  const SECRET = 'signing-secret-0123456789abcdef';
  const NOW_S = 1_767_225_600;
  const NOW = NOW_S * 1000;
  const BODY = '{"type":"event_callback"}';
  const signed = (body: string, timestamp: number | string, secret = SECRET): string =>
    `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;

  it('accepts the signature Slack makes: HMAC-SHA256 of "v0:<timestamp>:<raw body>" with the signing secret, in hex after "v0="', () => {
    expect(verifySlackSignature(BODY, String(NOW_S), signed(BODY, NOW_S), SECRET, NOW)).toBe(true);
    // A fixed vector (computed independently), so that the scheme cannot drift together with the helper above.
    expect(verifySlackSignature('{"a":1}', '1767225600', 'v0=88fc15d1b79959a3602e8cb03e590f4a948ebf2fe0183de06a46c7549941d163', 'secret', NOW)).toBe(true);
  });

  it('refuses a body that differs by one byte, another timestamp than the signed one, and another secret', () => {
    expect(verifySlackSignature(`${BODY} `, String(NOW_S), signed(BODY, NOW_S), SECRET, NOW)).toBe(false);
    expect(verifySlackSignature(BODY, String(NOW_S + 1), signed(BODY, NOW_S), SECRET, NOW)).toBe(false);
    expect(verifySlackSignature(BODY, String(NOW_S), signed(BODY, NOW_S, 'another-secret'), SECRET, NOW)).toBe(false);
  });

  it('refuses a signature in another spelling: without the version prefix, in upper case, or cut short', () => {
    const good = signed(BODY, NOW_S);
    expect(verifySlackSignature(BODY, String(NOW_S), good.slice(3), SECRET, NOW)).toBe(false);
    expect(verifySlackSignature(BODY, String(NOW_S), good.toUpperCase(), SECRET, NOW)).toBe(false);
    expect(verifySlackSignature(BODY, String(NOW_S), good.slice(0, -1), SECRET, NOW)).toBe(false);
    expect(verifySlackSignature(BODY, String(NOW_S), '', SECRET, NOW)).toBe(false);
  });

  it('refuses everything without a header, and everything while no secret is configured (fail closed)', () => {
    expect(verifySlackSignature(BODY, String(NOW_S), undefined, SECRET, NOW)).toBe(false);
    expect(verifySlackSignature(BODY, undefined, signed(BODY, 'undefined'), SECRET, NOW)).toBe(false);
    // Even the signature that an empty secret would make.
    expect(verifySlackSignature(BODY, String(NOW_S), signed(BODY, NOW_S, ''), '', NOW)).toBe(false);
  });

  it(`accepts a request up to ${SLACK_MAX_SKEW_SECONDS} s old or ahead, and none beyond (replay protection)`, () => {
    const at = (offset: number): boolean => verifySlackSignature(BODY, String(NOW_S + offset), signed(BODY, NOW_S + offset), SECRET, NOW);
    expect(SLACK_MAX_SKEW_SECONDS).toBe(300);
    expect(at(-300)).toBe(true);
    expect(at(-301)).toBe(false);
    expect(at(300)).toBe(true);
    expect(at(301)).toBe(false);
    // The clock counts in milliseconds: half a second more is beyond.
    expect(verifySlackSignature(BODY, String(NOW_S - 300), signed(BODY, NOW_S - 300), SECRET, NOW + 500)).toBe(false);
  });

  it.each(['', 'now', '1767225600.5', '-1767225600', ' 1767225600', '1767225600 ', '0x69559b00', '1e9', '17672256001234', 'NaN'])(
    'refuses the timestamp %j although the signature over it is right',
    (timestamp) => {
      expect(verifySlackSignature(BODY, timestamp, signed(BODY, timestamp), SECRET, NOW)).toBe(false);
    },
  );

  it('refuses a correctly signed request when our own clock is unreadable', () => {
    expect(verifySlackSignature(BODY, String(NOW_S), signed(BODY, NOW_S), SECRET, Number.NaN)).toBe(false);
  });
});

const ROOM = { id: 'R012', name: '', channels: ['C0GENERAL'], participants: ['U1'], date_start: 1_767_225_600, date_end: 0, has_ended: false };
const HUDDLE = { type: 'message', subtype: 'huddle_thread', ts: '1767225600.000100', user: 'USLACKBOT', text: 'A huddle started', room: ROOM };

describe('parseHuddleMessage', () => {
  it('reads a running huddle', () => {
    expect(parseHuddleMessage(HUDDLE)).toEqual({ state: 'in_progress', title: '', lastActivityAt: '' });
  });

  it('reads a huddle as ended once the room says so, by flag or by end time, and takes the end time from the room', () => {
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, has_ended: true, date_end: 1_767_229_200 } })).toEqual({
      state: 'ended',
      title: '',
      lastActivityAt: '2026-01-01T01:00:00.000Z',
    });
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, has_ended: true } })).toEqual({ state: 'ended', title: '', lastActivityAt: '' });
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, date_end: 1 } })).toEqual({ state: 'ended', title: '', lastActivityAt: '1970-01-01T00:00:01.000Z' });
  });

  it.each([0, -5, '1767229200', null, Number.NaN, Number.POSITIVE_INFINITY, 100_000_000_000, 1e300])('does not take %j for an end time', (dateEnd) => {
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, date_end: dateEnd } })).toEqual({ state: 'in_progress', title: '', lastActivityAt: '' });
  });

  it('takes the latest end time a date can hold', () => {
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, date_end: 99_999_999_999 } })?.lastActivityAt).toBe('5138-11-16T09:46:39.000Z');
  });

  it.each(['true', 1, 'yes', {}])('does not take has_ended: %j for the end', (flag) => {
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, has_ended: flag } })?.state).toBe('in_progress');
  });

  it('takes the name of the room as the title, trimmed and without invisible characters', () => {
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, name: ' 週次\u200B定例\u202E ' } })?.title).toBe('週次定例');
    expect(parseHuddleMessage({ ...HUDDLE, room: { ...ROOM, name: 42 } })?.title).toBe('');
    expect(parseHuddleMessage({ ...HUDDLE, room: {} })).toEqual({ state: 'in_progress', title: '', lastActivityAt: '' });
  });

  it.each(MALFORMED)('is undefined for %j', (value) => {
    expect(parseHuddleMessage(value)).toBeUndefined();
  });

  it('is undefined for any other message, and for a huddle message without a room object', () => {
    expect(parseHuddleMessage({ ...HUDDLE, subtype: undefined })).toBeUndefined();
    expect(parseHuddleMessage({ ...HUDDLE, subtype: 'bot_message' })).toBeUndefined();
    expect(parseHuddleMessage({ ...HUDDLE, subtype: 'message_changed' })).toBeUndefined();
    for (const room of [undefined, null, 'R012', 7, [ROOM]]) expect(parseHuddleMessage({ ...HUDDLE, room })).toBeUndefined();
  });
});

describe('parseSlackEvent', () => {
  const envelope = (event: unknown, more: Record<string, unknown> = {}) => ({
    token: 'legacy',
    team_id: 'T0TEAM',
    api_app_id: 'A0APP',
    type: 'event_callback',
    event_id: 'Ev0123ABC',
    event_time: 1_767_225_600,
    event,
    ...more,
  });
  const started = { ...HUDDLE, channel: 'C0GENERAL' };
  const huddle = { teamId: 'T0TEAM', channelId: 'C0GENERAL', messageTs: '1767225600.000100', title: '', state: 'in_progress', lastActivityAt: '' };

  it('answers a URL verification with its challenge', () => {
    expect(parseSlackEvent({ type: 'url_verification', token: 'legacy', challenge: 'abc123' })).toEqual({ kind: 'challenge', challenge: 'abc123' });
    expect(parseSlackEvent({ type: 'url_verification', challenge: 'x'.repeat(MAX_SLACK_CHALLENGE) })).toEqual({ kind: 'challenge', challenge: 'x'.repeat(512) });
  });

  it.each([undefined, '', 7, { a: 1 }, 'x'.repeat(513)])('ignores a URL verification whose challenge is %j', (challenge) => {
    expect(parseSlackEvent({ type: 'url_verification', challenge })).toEqual({ kind: 'ignore' });
  });

  it('ignores a challenge that comes without the verification type, and a huddle inside a URL verification', () => {
    expect(parseSlackEvent({ challenge: 'abc123' })).toEqual({ kind: 'ignore' });
    expect(parseSlackEvent({ ...envelope(started), type: 'url_verification' })).toEqual({ kind: 'ignore' });
  });

  it('reports a huddle that started: workspace, channel and the timestamp of the huddle message', () => {
    expect(parseSlackEvent(envelope(started))).toEqual({ kind: 'huddle', eventId: 'Ev0123ABC', appId: 'A0APP', huddle });
  });

  it('reports the huddle of an edited huddle message as it reads now: the message inside the edit, the channel of the event', () => {
    const ended = { ...HUDDLE, room: { ...ROOM, name: '設計レビュー', has_ended: true, date_end: 1_767_229_200 } };
    const edit = { type: 'message', subtype: 'message_changed', channel: 'C0GENERAL', ts: '1767229200.000900', hidden: true, message: ended, previous_message: HUDDLE };
    expect(parseSlackEvent(envelope(edit))).toEqual({
      kind: 'huddle',
      eventId: 'Ev0123ABC',
      appId: 'A0APP',
      huddle: { ...huddle, title: '設計レビュー', state: 'ended', lastActivityAt: '2026-01-01T01:00:00.000Z' },
    });
  });

  it('ignores the edit of a message that is not a huddle message, and an edit without a message', () => {
    const edit = { type: 'message', subtype: 'message_changed', channel: 'C0GENERAL', ts: '1767229200.000900' };
    expect(parseSlackEvent(envelope({ ...edit, message: { type: 'message', ts: '1767225600.000100', text: 'hello', room: ROOM } }))).toEqual({ kind: 'ignore' });
    expect(parseSlackEvent(envelope(edit))).toEqual({ kind: 'ignore' });
    // The huddle message is looked for inside the edit, never next to it.
    expect(parseSlackEvent(envelope({ ...edit, room: ROOM, message: 'huddle_thread' }))).toEqual({ kind: 'ignore' });
  });

  it('ignores every other message and every other event', () => {
    expect(parseSlackEvent(envelope({ type: 'message', channel: 'C0GENERAL', ts: '1767225600.000100', text: 'hello' }))).toEqual({ kind: 'ignore' });
    expect(parseSlackEvent(envelope({ ...started, type: 'reaction_added' }))).toEqual({ kind: 'ignore' });
    expect(parseSlackEvent(envelope({ ...started, type: undefined }))).toEqual({ kind: 'ignore' });
    expect(parseSlackEvent({ ...envelope(started), type: 'app_rate_limited' })).toEqual({ kind: 'ignore' });
    expect(parseSlackEvent({ ...envelope(started), type: undefined })).toEqual({ kind: 'ignore' });
  });

  it.each([
    ['team_id', undefined],
    ['team_id', 't0team'],
    ['team_id', 'T0TEAM/../x'],
    ['team_id', 7],
    ['event_id', undefined],
    ['event_id', ''],
    ['event_id', 'Ev:1'],
    ['event_id', 'E'.repeat(41)],
    ['event_id', 12345],
  ])('ignores a huddle whose envelope has %s %j', (name, value) => {
    expect(parseSlackEvent(envelope(started, { [name]: value }))).toEqual({ kind: 'ignore' });
  });

  it('takes an event id of 40 letters and digits in either case', () => {
    const eventId = 'Ev0123abcXYZ'.padEnd(40, '9');
    expect(parseSlackEvent(envelope(started, { event_id: eventId }))).toMatchObject({ kind: 'huddle', eventId });
  });

  it.each([undefined, '', 'c0general', 'C0GENERAL#x', ['C0GENERAL'], 'C'.repeat(21)])('ignores a huddle in the channel %j', (channel) => {
    expect(parseSlackEvent(envelope({ ...started, channel }))).toEqual({ kind: 'ignore' });
  });

  it.each([undefined, '', '1767225600', 1767225600.0001, '1767225600.000100;x', '../1767225600.000100'])('ignores a huddle whose message has the timestamp %j', (ts) => {
    expect(parseSlackEvent(envelope({ ...started, ts }))).toEqual({ kind: 'ignore' });
  });

  it('reports no app id when the envelope names none that is an id (the caller decides whether that matters)', () => {
    expect(parseSlackEvent(envelope(started, { api_app_id: undefined }))).toMatchObject({ kind: 'huddle', appId: '' });
    expect(parseSlackEvent(envelope(started, { api_app_id: 'a0app' }))).toMatchObject({ kind: 'huddle', appId: '' });
  });

  it.each(MALFORMED)('ignores the body %j', (body) => {
    expect(parseSlackEvent(body)).toEqual({ kind: 'ignore' });
  });

  it.each(MALFORMED)('ignores an event that is %j', (event) => {
    expect(parseSlackEvent(envelope(event))).toEqual({ kind: 'ignore' });
  });
});

describe('transcriptFileId', () => {
  it('is the id of a transcript file itself', () => {
    expect(transcriptFileId({ id: 'F0TRANSCRIPT', filetype: 'huddle_transcript' })).toBe('F0TRANSCRIPT');
  });

  it('is the id another file points to', () => {
    expect(transcriptFileId({ id: 'F0CANVAS', filetype: 'quip', huddle_transcript_file_id: 'F0TRANSCRIPT' })).toBe('F0TRANSCRIPT');
    expect(transcriptFileId({ huddle_transcript_file_id: 'F0TRANSCRIPT' })).toBe('F0TRANSCRIPT');
  });

  it('is empty for a file that neither is nor names a transcript, and for ids that are not ids', () => {
    expect(transcriptFileId({ id: 'F0CANVAS', filetype: 'quip' })).toBe('');
    expect(transcriptFileId({ id: 'F0/../x', filetype: 'huddle_transcript' })).toBe('');
    expect(transcriptFileId({ id: 'F0CANVAS', huddle_transcript_file_id: 'f0-nope' })).toBe('');
    // A transcript file is its own transcript: what it may point to is not followed.
    expect(transcriptFileId({ id: 'bad id', filetype: 'huddle_transcript', huddle_transcript_file_id: 'F0OTHER' })).toBe('');
  });

  it.each(MALFORMED)('is empty for %j', (file) => {
    expect(transcriptFileId(file)).toBe('');
  });
});

describe('parseHuddleThread', () => {
  /** A reply Slack itself posted (the notes of the huddle). */
  const reply = (files?: unknown, ts = '1767225700.000200') => ({ type: 'message', user: SLACKBOT_USER_ID, ts, text: 'Huddle notes', files });
  /** A reply of a member of the channel. */
  const member = (files?: unknown) => ({ type: 'message', user: 'U0MALLORY', ts: '1767225650.000100', text: 'fyi', files });
  const transcript = { id: 'F0TRANSCRIPT', filetype: 'huddle_transcript' };
  const canvas = { id: 'F0CANVAS', filetype: 'quip', huddle_transcript_file_id: 'F0TRANSCRIPT' };

  it('reads the state of the huddle from the first message, and no transcript from a thread without files', () => {
    expect(SLACKBOT_USER_ID).toBe('USLACKBOT');
    expect(parseHuddleThread([HUDDLE, reply(), reply([])])).toEqual({
      state: 'in_progress',
      title: '',
      lastActivityAt: '',
      transcriptFileId: '',
      otherFileIds: [],
      lastTs: '1767225700.000200',
    });
  });

  it('finds the transcript file wherever in the thread Slack posted it, on the huddle message included', () => {
    expect(parseHuddleThread([HUDDLE, reply(), reply([{ id: 'F0PHOTO', filetype: 'png' }, transcript])])).toMatchObject({ transcriptFileId: 'F0TRANSCRIPT' });
    // The huddle message is Slack's whoever it names as its user (the person who started the huddle).
    expect(parseHuddleThread([{ ...HUDDLE, user: 'U0STARTER', files: [transcript] }])).toMatchObject({ transcriptFileId: 'F0TRANSCRIPT' });
  });

  it('follows the pointer of another file Slack posted, and prefers the first that is found', () => {
    expect(parseHuddleThread([HUDDLE, reply([canvas])])).toMatchObject({ transcriptFileId: 'F0TRANSCRIPT' });
    expect(parseHuddleThread([HUDDLE, reply([canvas]), reply([{ id: 'F0LATER', filetype: 'huddle_transcript' }])])).toMatchObject({ transcriptFileId: 'F0TRANSCRIPT' });
  });

  it('S1: does not look at what a member of the channel shares in the thread: neither a transcript file nor a canvas that names one', () => {
    const other = { id: 'F0OTHERHUDDLE', filetype: 'huddle_transcript' };
    const otherCanvas = { id: 'F0OTHERCANVAS', filetype: 'quip', huddle_transcript_file_id: 'F0OTHERHUDDLE' };
    expect(parseHuddleThread([HUDDLE, member([other]), member([otherCanvas])])).toMatchObject({ transcriptFileId: '', otherFileIds: [] });
    // Posted before Slack's own notes: Slack's file is the one.
    expect(parseHuddleThread([HUDDLE, member([other]), reply([transcript])])).toMatchObject({ transcriptFileId: 'F0TRANSCRIPT', otherFileIds: ['F0TRANSCRIPT'] });
    // Nor does a message count that names no author, another bot, or something that is not a user id.
    for (const user of [undefined, 'U0BOT', 'uslackbot', ['USLACKBOT'], 'USLACKBOT2']) {
      expect(parseHuddleThread([HUDDLE, { ...member([other]), user }])).toMatchObject({ transcriptFileId: '', otherFileIds: [] });
    }
  });

  it(`lists the files Slack posted, each once and at most ${MAX_THREAD_FILES}, for whoever wants to ask them where the transcript is`, () => {
    const files = ['F1', 'F2', 'F1', 'not an id', 'F3', 'F4'].map((id) => ({ id, filetype: 'quip' }));
    expect(MAX_THREAD_FILES).toBe(3);
    expect(parseHuddleThread([HUDDLE, reply(files.slice(0, 2)), reply(files.slice(2))])).toMatchObject({ transcriptFileId: '', otherFileIds: ['F1', 'F2', 'F3'] });
  });

  it(`S5: files members post do not use up those ${MAX_THREAD_FILES}`, () => {
    const spam = ['F1', 'F2', 'F3'].map((id) => ({ id, filetype: 'png' }));
    const notes = { id: 'F0CANVAS', filetype: 'quip' };
    expect(parseHuddleThread([HUDDLE, member(spam), reply([notes])])).toMatchObject({ otherFileIds: ['F0CANVAS'] });
  });

  it('skips messages and files of any other shape', () => {
    const thread = [HUDDLE, null, 'message', { user: SLACKBOT_USER_ID, files: 'F0' }, { user: SLACKBOT_USER_ID, files: [null, 'F0', 7, { id: 5 }, { id: 'F0OK' }] }];
    expect(parseHuddleThread(thread)).toMatchObject({ transcriptFileId: '', otherFileIds: ['F0OK'] });
  });

  it('says where the stretch ends: the timestamp of its last message, when that has one', () => {
    expect(parseHuddleThread([HUDDLE])).toMatchObject({ lastTs: HUDDLE.ts });
    expect(parseHuddleThread([HUDDLE, reply([], '1767225800.000300'), member()])).toMatchObject({ lastTs: '1767225650.000100' });
    for (const ts of [undefined, 1767225800.0003, 'soon', '1767225800']) {
      expect(parseHuddleThread([HUDDLE, { ...member(), ts }])).toMatchObject({ lastTs: '' });
    }
  });

  it('is undefined when the thread does not start with a huddle message', () => {
    expect(parseHuddleThread([reply(), HUDDLE])).toBeUndefined();
    expect(parseHuddleThread([])).toBeUndefined();
  });

  it.each(MALFORMED)('is undefined for %j', (messages) => {
    expect(parseHuddleThread(messages)).toBeUndefined();
  });

  describe('parseThreadReplies (a further stretch of the thread)', () => {
    it('finds what Slack posted there, and where the stretch ends', () => {
      expect(parseThreadReplies([member(), reply([canvas], '1767225900.000400')])).toEqual({ transcriptFileId: 'F0TRANSCRIPT', otherFileIds: ['F0CANVAS'], lastTs: '1767225900.000400' });
    });

    it('S1: takes no message for the huddle message: the first one counts only when Slack posted it', () => {
      expect(parseThreadReplies([member([transcript]), member([canvas])])).toEqual({ transcriptFileId: '', otherFileIds: [], lastTs: '1767225650.000100' });
      // Not even a message that looks like a huddle message (when the huddle message is repeated in a later page, its files were seen in the first).
      expect(parseThreadReplies([{ ...HUDDLE, user: 'U0STARTER', files: [transcript] }])).toMatchObject({ transcriptFileId: '' });
    });

    it.each([...MALFORMED, [[]]])('finds nothing in %j', (messages) => {
      expect(parseThreadReplies(messages)).toEqual({ transcriptFileId: '', otherFileIds: [], lastTs: '' });
    });
  });
});

describe('slackTs', () => {
  it('is the value when it is a message timestamp, else empty', () => {
    expect(slackTs('1767225600.000100')).toBe('1767225600.000100');
    for (const value of ['', '1767225600', 'now', 1767225600.0001, undefined, null, ['1.1'], '1.1\n', ' 1.1']) expect(slackTs(value)).toBe('');
  });
});

describe('laterTs', () => {
  it('is the later of two message timestamps: by the seconds, then by the counter, as numbers', () => {
    expect(laterTs('1767225600.000100', '1767225601.000001')).toBe('1767225601.000001');
    expect(laterTs('1767225601.000001', '1767225600.000100')).toBe('1767225601.000001');
    expect(laterTs('1767225600.000100', '1767225600.000200')).toBe('1767225600.000200');
    expect(laterTs('1767225600.000200', '1767225600.000100')).toBe('1767225600.000200');
    // Not as text: 9 seconds are earlier than 10, and counter 9 earlier than counter 10.
    expect(laterTs('9.000001', '10.000001')).toBe('10.000001');
    expect(laterTs('10.000001', '9.000001')).toBe('10.000001');
    expect(laterTs('5.9', '5.10')).toBe('5.10');
    expect(laterTs('5.10', '5.9')).toBe('5.10');
    // A later counter does not make up for earlier seconds.
    expect(laterTs('6.000001', '5.999999')).toBe('6.000001');
    expect(laterTs('5.999999', '6.000001')).toBe('6.000001');
  });

  it('is the first of two equal ones', () => {
    expect(laterTs('5.000001', '5.000001')).toBe('5.000001');
    expect(laterTs('5.1', '5.01')).toBe('5.1');
    expect(laterTs('5.01', '5.1')).toBe('5.01');
  });

  it('takes anything that is not a timestamp for earlier than every timestamp', () => {
    expect(laterTs('', '0.0')).toBe('0.0');
    expect(laterTs('0.0', '')).toBe('0.0');
    expect(laterTs('soon', '0.1')).toBe('0.1');
    expect(laterTs('0.1', '99999999999999.5')).toBe('0.1');
    expect(laterTs('', '')).toBe('');
    expect(laterTs('x', '')).toBe('x');
  });
});

describe('speakerLabel / speakerName (S8)', () => {
  it('labels the n-th speaker Slack does not name', () => {
    expect(speakerLabel(1)).toBe('参加者1');
    expect(speakerLabel(12)).toBe('参加者12');
  });

  it('shows an ordinary display name as it is', () => {
    for (const name of ['佐藤', 'Alice', '参加者', '参加者A', '第1参加者', '参加者1号', '1参加者', '元参加者1', '']) expect(speakerName(name)).toBe(name);
  });

  it('puts a display name that reads as the label of an unnamed speaker in quotation marks: no name is shown as that label', () => {
    expect(speakerName('参加者1')).toBe('「参加者1」');
    expect(speakerName('参加者12')).toBe('「参加者12」');
    for (const n of [1, 2, 50]) expect(speakerName(speakerLabel(n))).not.toBe(speakerLabel(n));
  });

  it('is not fooled by full-width or other digits, spaces or invisible characters', () => {
    for (const name of ['参加者１', '参加者 1', ' 参加者1 ', '参加者　1', '参加者\u200b1', '参加\u202e者1', '参加者١', '参加者\n1', '参加者\u00a01']) {
      expect(speakerName(name)).toBe(`「${name}」`);
    }
  });
});

describe('parseTranscriptLines', () => {
  const file = (lines: unknown) => ({ id: 'F0TRANSCRIPT', filetype: 'huddle_transcript', huddle_transcription: { lines } });

  it('reads the lines in order: position, speaker and text', () => {
    const lines = [
      { contents: 'リリース時期を決めましょう。', start_time_ms: 1200, user_id: 'U0SATO' },
      { contents: '  11月24日はどうでしょう。 ', start_time_ms: 5400, user_id: 'U0SUZUKI' },
    ];
    expect(parseTranscriptLines(file(lines))).toEqual([
      { index: 0, userId: 'U0SATO', text: 'リリース時期を決めましょう。' },
      { index: 1, userId: 'U0SUZUKI', text: '11月24日はどうでしょう。' },
    ]);
  });

  it('leaves out lines without text, keeping the positions of the others', () => {
    const lines = [{ contents: '' }, null, { contents: ' \n ' }, { contents: 7 }, 'text', { contents: 'はい。', user_id: 'U1' }];
    expect(parseTranscriptLines(file(lines))).toEqual([{ index: 5, userId: 'U1', text: 'はい。' }]);
  });

  it('names no speaker when the line names none that is a user id', () => {
    const lines = [{ contents: 'a' }, { contents: 'b', user_id: 'u-lower' }, { contents: 'c', user_id: 5 }, { contents: 'd', user_id: '../U1' }];
    expect(parseTranscriptLines(file(lines)).map((line) => line.userId)).toEqual(['', '', '', '']);
  });

  it(`reads at most ${MAX_TRANSCRIPT_LINES} lines`, () => {
    const lines = Array.from({ length: MAX_TRANSCRIPT_LINES + 1 }, (_, index) => ({ contents: `line ${index}` }));
    const parsed = parseTranscriptLines(file(lines));
    expect(MAX_TRANSCRIPT_LINES).toBe(20_000);
    expect(parsed).toHaveLength(20_000);
    expect(parsed.at(-1)).toEqual({ index: 19_999, userId: '', text: 'line 19999' });
  });

  it('reads no lines from a file without a transcription', () => {
    expect(parseTranscriptLines({ id: 'F0TRANSCRIPT', filetype: 'huddle_transcript' })).toEqual([]);
    expect(parseTranscriptLines({ huddle_transcription: 'later' })).toEqual([]);
    expect(parseTranscriptLines(file('none'))).toEqual([]);
    expect(parseTranscriptLines(file({ 0: { contents: 'not a list' } }))).toEqual([]);
  });

  it.each(MALFORMED)('reads no lines from %j', (value) => {
    expect(parseTranscriptLines(value)).toEqual([]);
  });
});

describe('parseUserName', () => {
  it('prefers the display name, then the real name, then the handle', () => {
    expect(parseUserName({ name: 'sato', real_name: '佐藤 花子', profile: { display_name: 'はなこ' } })).toBe('はなこ');
    expect(parseUserName({ name: 'sato', real_name: '佐藤 花子', profile: { display_name: '' } })).toBe('佐藤 花子');
    expect(parseUserName({ name: 'sato', real_name: '佐藤 花子' })).toBe('佐藤 花子');
    expect(parseUserName({ name: 'sato', profile: null })).toBe('sato');
  });

  it('trims, removes invisible characters, and skips a name that is nothing but those', () => {
    expect(parseUserName({ real_name: '佐藤', profile: { display_name: ' \u200B\u202E ' } })).toBe('佐藤');
    expect(parseUserName({ profile: { display_name: ' は\u200Bな ' } })).toBe('はな');
    expect(parseUserName({ name: 7, real_name: ['x'], profile: { display_name: {} } })).toBe('');
  });

  it.each(MALFORMED)('is empty for %j', (user) => {
    expect(parseUserName(user)).toBe('');
  });
});

describe('boardLinkText', () => {
  it('carries the single board link and says what it grants', () => {
    const url = 'https://board.example/#/m/abc/key';
    expect(boardLinkText(url)).toBe(`📋 ライブ議事ボード（このリンクを知っている人は閲覧・編集できます）: ${url}`);
  });
});

describe('the source key of a huddle', () => {
  const huddle = { teamId: 'T0AAA', channelId: 'C0123', messageTs: '1767225600.000100' };

  it('names the workspace, the channel and the thread message', () => {
    expect(slackSourceKey(huddle)).toBe('slack:T0AAA-C0123-1767225600-000100');
  });

  it('is a source key of the stored form at the longest ids and timestamp', () => {
    const key = slackSourceKey({ teamId: 'T'.repeat(20), channelId: 'C'.repeat(20), messageTs: '123456789012.123456' });
    expect(key).toMatch(/^[a-z]+:[A-Za-z0-9_-]+$/);
    expect(key.length).toBeLessThanOrEqual(80);
  });

  it('tells the same channel and timestamp in two workspaces apart', () => {
    const other = slackSourceKey({ ...huddle, teamId: 'T0BBB' });
    expect(other).toBe('slack:T0BBB-C0123-1767225600-000100');
    expect(other).not.toBe(slackSourceKey(huddle));
  });

  it('tells two channels and two messages of one workspace apart', () => {
    const keys = [huddle, { ...huddle, channelId: 'C0124' }, { ...huddle, messageTs: '1767225600.000101' }, { ...huddle, messageTs: '1767225601.000100' }].map(slackSourceKey);
    expect(new Set(keys).size).toBe(4);
  });

  it('cannot be made the key of another huddle by moving characters between workspace and channel', () => {
    // No part of a huddle's identity contains the separator, so the parts can be read back in one way only.
    expect(slackSourceKey({ ...huddle, teamId: 'T0AAAC', channelId: '0123' })).not.toBe(slackSourceKey({ ...huddle, teamId: 'T0AAA', channelId: 'C0123' }));
  });

  it('is not the key huddles had before the workspace was part of it, which is still known', () => {
    expect(legacySlackSourceKey(huddle)).toBe('slack:C0123-1767225600-000100');
    expect(legacySlackSourceKey({ channelId: 'C9', messageTs: '5.1' })).toBe('slack:C9-5-1');
    expect(legacySlackSourceKey(huddle)).not.toBe(slackSourceKey(huddle));
  });
});
