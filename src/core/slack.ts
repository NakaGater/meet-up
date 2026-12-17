/**
 * Pure parsing of Slack payloads (Events API bodies, huddle thread messages, transcript files) and the
 * verification of Slack's request signature. Every parser takes `unknown` (untrusted JSON) and never
 * throws: whatever is missing or has another shape than expected reads as "not a huddle" / "no transcript".
 *
 * Nobody has run this against the real Slack: the shapes it expects are listed, one by one, in the
 * comment at the top of src/adapters/slack-http.ts (UNVERIFIED ASSUMPTIONS). This module and that adapter
 * are the only places that know them.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { stripInvisible } from './text.js';
import type { DetectedHuddle } from './types.js';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value as an object, or an empty object when it is not one. */
function record(value: unknown): Json {
  return isRecord(value) ? value : {};
}

function list(value: unknown): unknown[] {
  // Stryker disable next-line ArrayDeclaration: equivalent - the mutant's placeholder string is neither a message, a file nor a line, and every parser skips what is not
  return Array.isArray(value) ? value : [];
}

/** Slack ids (team T…, app A…, channel C…/G…/D…, user U…/W…, file F…): the only form that is ever used. */
export const SLACK_ID = /^[A-Z0-9]{1,20}$/;
/** A message timestamp, which is also the id of the message in its channel. */
export const SLACK_TS = /^\d{1,12}\.\d{1,6}$/;
const EVENT_ID = /^[A-Za-z0-9]{1,40}$/;
const UNIX_SECONDS = /^\d{1,12}$/;

/** A request whose timestamp is further than this from our clock is refused (replay protection, Slack's own rule). */
export const SLACK_MAX_SKEW_SECONDS = 300;
/** Longest `challenge` of a URL verification that is echoed. */
export const MAX_SLACK_CHALLENGE = 512;
/** Other files of a huddle thread that are looked at for a pointer to the transcript. */
export const MAX_THREAD_FILES = 3;
/** Most transcript lines taken from one transcript file (as many as a meeting stores at all). */
export const MAX_TRANSCRIPT_LINES = 20_000;

/** `value` when it is a Slack id, else ''. */
export function slackId(value: unknown): string {
  return typeof value === 'string' && SLACK_ID.test(value) ? value : '';
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Verifies a request of the Events API:
 * `X-Slack-Signature: v0=<hex HMAC-SHA256(signing secret, "v0:" + X-Slack-Request-Timestamp + ":" + raw body)>`.
 * Fails closed: an empty secret, a missing header, a timestamp that is not a plain number of seconds or
 * lies more than SLACK_MAX_SKEW_SECONDS before or after `nowMs` never verifies. The comparison is
 * constant-time (both sides are hashed to a fixed length first).
 */
export function verifySlackSignature(
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  signingSecret: string,
  nowMs: number,
): boolean {
  const timestamp = String(timestampHeader);
  const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  if (signingSecret === '' || signatureHeader === undefined || !UNIX_SECONDS.test(timestamp)) return false;
  if (!(Math.abs(nowMs / 1000 - Number(timestamp)) <= SLACK_MAX_SKEW_SECONDS)) return false;
  return timingSafeEqual(sha256(signatureHeader), sha256(expected));
}

/** What a huddle thread message says about its huddle; undefined when the message is not one. */
export interface HuddleState {
  state: DetectedHuddle['state'];
  /** The name the huddle was given ('' when none). */
  title: string;
  /** ISO time the huddle ended ('' while it runs, or when Slack does not say). */
  lastActivityAt: string;
}

/** Latest instant (seconds) taken for a date: keeps `Date` within its range whatever number arrives. */
const MAX_UNIX_SECONDS = 99_999_999_999;

/**
 * A message with `subtype: 'huddle_thread'` and a `room` object. The huddle is over when
 * `room.has_ended === true` or `room.date_end` is a positive number (seconds since the epoch).
 */
export function parseHuddleMessage(message: unknown): HuddleState | undefined {
  const m = record(message);
  const { room } = m;
  if (m.subtype !== 'huddle_thread' || !isRecord(room)) return undefined;
  // (Not a number, NaN and anything too large for a date read as 0; whether it is positive is asked below.)
  const dateEnd = typeof room.date_end === 'number' && room.date_end <= MAX_UNIX_SECONDS ? room.date_end : 0;
  return {
    state: room.has_ended === true || dateEnd > 0 ? 'ended' : 'in_progress',
    title: typeof room.name === 'string' ? stripInvisible(room.name).trim() : '',
    lastActivityAt: dateEnd > 0 ? new Date(dateEnd * 1000).toISOString() : '',
  };
}

export type SlackEventAction =
  | { kind: 'challenge'; challenge: string }
  | { kind: 'huddle'; eventId: string; appId: string; huddle: DetectedHuddle }
  | { kind: 'ignore' };

const IGNORE: SlackEventAction = { kind: 'ignore' };

/**
 * Classifies a parsed Events API body. Every id is hostile input and is used only when it has the form of
 * a Slack id / timestamp, so nothing else can ever reach a storage key or a request to Slack.
 *  - `{type: 'url_verification', challenge: <non-empty string of at most MAX_SLACK_CHALLENGE chars>}` -> challenge
 *  - `{type: 'event_callback', team_id, event_id, event}` where `event` is a `message` that is a huddle
 *    thread message (see `parseHuddleMessage`), either new or edited (`subtype: 'message_changed'`, the
 *    message as it reads now in `event.message`) -> huddle. `event.channel` and the message's `ts`
 *    identify the huddle. `appId` is `api_app_id` ('' when it is not an id).
 *  - anything else -> ignore
 */
export function parseSlackEvent(body: unknown): SlackEventAction {
  const b = record(body);
  if (b.type === 'url_verification') {
    const { challenge } = b;
    return typeof challenge === 'string' && challenge !== '' && challenge.length <= MAX_SLACK_CHALLENGE ? { kind: 'challenge', challenge } : IGNORE;
  }
  const event = record(b.event);
  if (b.type !== 'event_callback' || event.type !== 'message') return IGNORE;
  const message = event.subtype === 'message_changed' ? record(event.message) : event;
  const state = parseHuddleMessage(message);
  const teamId = slackId(b.team_id);
  const channelId = slackId(event.channel);
  const eventId = typeof b.event_id === 'string' && EVENT_ID.test(b.event_id) ? b.event_id : '';
  const messageTs = typeof message.ts === 'string' && SLACK_TS.test(message.ts) ? message.ts : '';
  if (!state || teamId === '' || channelId === '' || eventId === '' || messageTs === '') return IGNORE;
  return { kind: 'huddle', eventId, appId: slackId(b.api_app_id), huddle: { teamId, channelId, messageTs, ...state } };
}

/** Where the transcript of a file object may be: the file itself, or the file it points to ('' = neither). */
export function transcriptFileId(file: unknown): string {
  const f = record(file);
  return f.filetype === 'huddle_transcript' ? slackId(f.id) : slackId(f.huddle_transcript_file_id);
}

/** What the messages of a huddle thread (the huddle message first, then its replies) say about the huddle. */
export interface HuddleThread extends HuddleState {
  /** File that is, or points to, the huddle transcript, as far as the thread itself tells ('' = it does not). */
  transcriptFileId: string;
  /** The other files posted in the thread (e.g. the notes canvas), at most MAX_THREAD_FILES: they may point to it. */
  otherFileIds: string[];
}

/** Undefined when `messages` does not start with a huddle thread message. */
export function parseHuddleThread(messages: unknown): HuddleThread | undefined {
  const all = list(messages);
  const state = parseHuddleMessage(all[0]);
  if (!state) return undefined;
  const files = all.flatMap((message) => list(record(message).files));
  const pointers = files.map(transcriptFileId).filter((id) => id !== '');
  const others = files.map((file) => slackId(record(file).id)).filter((id) => id !== '');
  return { ...state, transcriptFileId: pointers[0] ?? '', otherFileIds: [...new Set(others)].slice(0, MAX_THREAD_FILES) };
}

export interface TranscriptLine {
  /** Stable within the file: the position of the line. */
  index: number;
  /** Who spoke ('' when the line does not name a user). */
  userId: string;
  text: string;
}

/**
 * The lines of a transcript file as `files.info` returns it with `include_transcription=true`:
 * `file.huddle_transcription.lines[]`, each with `contents` (the text) and `user_id`. Lines without text are
 * left out (their position still counts, so the indices of the others do not depend on them); at most
 * MAX_TRANSCRIPT_LINES lines are read.
 */
export function parseTranscriptLines(file: unknown): TranscriptLine[] {
  const lines = list(record(record(file).huddle_transcription).lines).slice(0, MAX_TRANSCRIPT_LINES);
  return lines.flatMap((line, index) => {
    const { contents, user_id: userId } = record(line);
    return typeof contents === 'string' && contents.trim() !== '' ? [{ index, userId: slackId(userId), text: contents.trim() }] : [];
  });
}

/** The display name of a user object (`users.info`): profile display name, else real name, else handle, else ''. */
export function parseUserName(user: unknown): string {
  const u = record(user);
  const candidates = [record(u.profile).display_name, u.real_name, u.name];
  for (const candidate of candidates) {
    const name = typeof candidate === 'string' ? stripInvisible(candidate).trim() : '';
    if (name !== '') return name;
  }
  return '';
}

/** The text of the thread reply that carries the single board link (whoever has it can read and edit the board). */
export function boardLinkText(url: string): string {
  return `📋 ライブ議事ボード（このリンクを知っている人は閲覧・編集できます）: ${url}`;
}
