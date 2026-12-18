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

/** The later of two message timestamps ('' and anything else that is not a timestamp is earlier than every timestamp). */
export function laterTs(a: string, b: string): string {
  const parts = (ts: string): number[] => (slackTs(ts) === '' ? [-1, 0] : ts.split('.').map(Number));
  const [aSeconds, aCount] = parts(a) as [number, number];
  const [bSeconds, bCount] = parts(b) as [number, number];
  return aSeconds > bSeconds || (aSeconds === bSeconds && aCount >= bCount) ? a : b;
}

/** `value` when it is a Slack id, else ''. */
export function slackId(value: unknown): string {
  return typeof value === 'string' && SLACK_ID.test(value) ? value : '';
}

/** `value` when it is a message timestamp, else ''. */
export function slackTs(value: unknown): string {
  return typeof value === 'string' && SLACK_TS.test(value) ? value : '';
}

/** A huddle: the huddle thread message `messageTs` in channel `channelId` of workspace `teamId`. */
export interface HuddleIdentity {
  teamId: string;
  channelId: string;
  messageTs: string;
}

/**
 * The source key of a huddle (what its board is bound to). Channel ids and timestamps are unique within
 * a workspace only, so the workspace is part of the key: the same channel and timestamp in two workspaces
 * are two huddles. (None of the three parts contains a `-`; a timestamp's dot is not a character of a
 * source key.)
 */
export function slackSourceKey(huddle: HuddleIdentity): string {
  return `slack:${huddle.teamId}-${channelAndTs(huddle)}`;
}

/**
 * The key a huddle was bound to before the workspace became part of it. Boards and deletion marks stored
 * under it belong to the one workspace the deployment was configured for then, and are still found by it.
 */
export function legacySlackSourceKey(huddle: Pick<HuddleIdentity, 'channelId' | 'messageTs'>): string {
  return `slack:${channelAndTs(huddle)}`;
}

function channelAndTs(huddle: Pick<HuddleIdentity, 'channelId' | 'messageTs'>): string {
  return `${huddle.channelId}-${huddle.messageTs.replace('.', '-')}`;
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
  const messageTs = slackTs(message.ts);
  if (!state || teamId === '' || channelId === '' || eventId === '' || messageTs === '') return IGNORE;
  return { kind: 'huddle', eventId, appId: slackId(b.api_app_id), huddle: { teamId, channelId, messageTs, ...state } };
}

/** Where the transcript of a file object may be: the file itself, or the file it points to ('' = neither). */
export function transcriptFileId(file: unknown): string {
  const f = record(file);
  return f.filetype === 'huddle_transcript' ? slackId(f.id) : slackId(f.huddle_transcript_file_id);
}

/** The user Slack itself writes as (Slackbot). No member and no app can post under this id. */
export const SLACKBOT_USER_ID = 'USLACKBOT';

/** What a stretch of a huddle thread says about where the huddle's transcript is. */
export interface ThreadFiles {
  /** File that is, or points to, the huddle transcript, as far as these messages tell ('' = they do not). */
  transcriptFileId: string;
  /** The other files of these messages (e.g. the notes canvas), at most MAX_THREAD_FILES: they may point to it. */
  otherFileIds: string[];
  /** Timestamp of the last of these messages ('' when it has none): where a later search of the thread carries on. */
  lastTs: string;
}

/**
 * Fourth audit, S1 / S5. Anybody in the channel can reply in the huddle thread, and can share any file
 * there, also the transcript or the notes canvas of ANOTHER huddle. So a file counts only when Slack
 * itself posted it: in a message of Slackbot (`user: SLACKBOT_USER_ID`) or, with `huddleFirst`, in the first
 * message (the huddle message, which only Slack writes). Whatever members post is not looked at, wherever
 * in the thread and however often.
 */
function threadFiles(messages: unknown[], huddleFirst: boolean): ThreadFiles {
  const own = messages.filter((message, index) => (huddleFirst && index === 0) || record(message).user === SLACKBOT_USER_ID);
  const files = own.flatMap((message) => list(record(message).files));
  const pointers = files.map(transcriptFileId).filter((id) => id !== '');
  const others = files.map((file) => slackId(record(file).id)).filter((id) => id !== '');
  return {
    transcriptFileId: pointers[0] ?? '',
    otherFileIds: [...new Set(others)].slice(0, MAX_THREAD_FILES),
    lastTs: slackTs(record(messages.at(-1)).ts),
  };
}

/** What the first messages of a huddle thread (the huddle message first, then replies) say about the huddle. */
export interface HuddleThread extends HuddleState, ThreadFiles {}

/** Undefined when `messages` does not start with a huddle thread message. */
export function parseHuddleThread(messages: unknown): HuddleThread | undefined {
  const all = list(messages);
  const state = parseHuddleMessage(all[0]);
  return state && { ...state, ...threadFiles(all, true) };
}

/** What further messages of a huddle thread (replies only: none of them is taken for the huddle message) say. */
export function parseThreadReplies(messages: unknown): ThreadFiles {
  return threadFiles(list(messages), false);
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

/** The neutral label of a speaker whose name Slack does not tell: the n-th distinct speaker of the transcript. */
export const speakerLabel = (ordinal: number): string => `参加者${ordinal}`;

/** What reads as such a label once compatibility forms are folded (full-width digits ...) and spaces dropped. */
const READS_AS_LABEL = /^参加者\p{Nd}+$/u;
const SPACES = /[\s\p{Z}]/gu;

/**
 * Fourth audit, S8: the name a speaker is shown under. A display name that reads as the neutral label of
 * an unnamed speaker (`speakerLabel`) is put in quotation marks, so that what is shown without them is
 * always the system's own label and never a name somebody chose. (The mark comes first: cutting the name
 * to a maximum length cannot remove it.)
 */
export function speakerName(displayName: string): string {
  const folded = stripInvisible(displayName).normalize('NFKC').replace(SPACES, '');
  return READS_AS_LABEL.test(folded) ? `「${displayName}」` : displayName;
}

/** The text of the thread reply that carries the single board link (whoever has it can read and edit the board). */
export function boardLinkText(url: string): string {
  return `📋 ライブ議事ボード（このリンクを知っている人は閲覧・編集できます）: ${url}`;
}
