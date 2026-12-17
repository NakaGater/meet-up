/**
 * Slack Web API gateway (bot token). Together with the pure parsers of src/core/slack.ts this is the ONLY
 * place that knows what Slack's payloads look like.
 *
 * UNVERIFIED ASSUMPTIONS. Nobody has run this against the real Slack. Each point below is implemented from
 * Slack's public documentation or from third-party reports, parsed defensively (a payload of another
 * shape reads as "not a huddle" / "no transcript", never as a crash), and has to be checked on the
 * first real deployment:
 *
 *  Events API (src/core/slack.ts `parseSlackEvent`, `verifySlackSignature`)
 *   A1  Requests are signed `X-Slack-Signature: v0=<hex HMAC-SHA256(signing secret, "v0:<X-Slack-Request-Timestamp>:<raw body>")>`
 *       and the body reaches the function byte for byte: it is JSON in UTF-8 (`Content-Type: application/json`),
 *       CloudFront and API Gateway do not re-encode it, and API Gateway hands it over as text or, flagged, as
 *       base64 of those bytes (src/handlers/http.ts decodes that). The signature is checked over exactly that
 *       text; a body that is not valid UTF-8 can therefore never verify (it is refused, not guessed at).
 *       The timestamp header is seconds since the epoch; Slack's own rule of 5 minutes of tolerance is applied.
 *   A0  A URL verification (`{type: "url_verification", challenge}`) is signed like every other request,
 *       and is answered with HTTP 200 and the JSON body `{"challenge": <the same string>}`.
 *   A6  A delivery that is not answered with 2xx within 3 seconds is sent again (up to three times, with
 *       `X-Slack-Retry-Num`), with the same `event_id`: the retry is recognised by that id, the headers are not read.
 *   A2  A huddle started in a channel arrives as an `event_callback` whose `event` is a `message` with
 *       `subtype: "huddle_thread"`, `channel`, `ts` and a `room` object; it is delivered through the
 *       `message.channels` / `message.groups` subscriptions to a bot that is a member of the channel.
 *   A3  While the huddle runs `room.has_ended` is not true and `room.date_end` is 0 or absent. When it
 *       ends the message is edited: `room.has_ended: true` and/or `room.date_end` (seconds since the epoch).
 *       The edit arrives as `subtype: "message_changed"` with the message as it reads now in `event.message`
 *       (and the channel still in `event.channel`). The end of a meeting does NOT depend on that event: the
 *       tick reads the huddle message itself (B1) on every poll; the event only matters for a huddle whose
 *       start was missed (it then still gets its board, while it runs or shortly after).
 *   A4  `room.name` is the huddle's name when it has one (optional; used as the meeting title).
 *   A5  The envelope carries `team_id`, `api_app_id` and a unique `event_id` (the same for every retry of a delivery).
 *
 *  Web API (this file)
 *   B1  `conversations.replies` (channel, ts = the huddle message) returns that message first, with the
 *       same `subtype` and `room` as in the event, followed by the replies of the thread, and works for
 *       an internal (not Marketplace-distributed) app at the pace of one call per poll (default 15 s).
 *   B2  When Slack AI huddle notes are on, the transcript is a file with `filetype: "huddle_transcript"`
 *       that shows up in the `files` of a message of the huddle thread; or another file of the thread
 *       (the notes canvas) carries `huddle_transcript_file_id`, either in the thread or when it is read
 *       with `files.info`.
 *   B7  (fourth audit, S1) Those files are posted by SLACK ITSELF: they are in the `files` of the huddle
 *       message, or of a reply whose `user` is `USLACKBOT`. Files in any other message of the thread are
 *       what members shared and are never looked at. IF THIS IS WRONG (the notes reply has another
 *       author), no transcript is found at all: it fails closed, and is the first thing to check when a
 *       real huddle shows no transcript. No member and no app can post as `USLACKBOT`.
 *   B8  (fourth audit, S5) `conversations.replies` returns the replies in the order of their timestamps,
 *       and with `oldest=<ts>` only the replies after that timestamp (the huddle message may or may not
 *       be repeated first: both work). Should Slack ignore `oldest`, a thread is searched from its start
 *       on every poll, MAX_THREAD_PAGES pages deep, as before the audit.
 *   B3  `files.info` with `include_transcription=true` returns `file.huddle_transcription.lines[]`, each
 *       with `contents` (text) and `user_id`. Lines are only ever appended (a line keeps its position),
 *       so `<file id>:<position>` identifies a line. Whether lines appear while the huddle runs or only
 *       after it ended is unknown: both work (the meeting keeps polling after the end, see `lifecycleDecision`).
 *   B4  `users.info` returns `user.profile.display_name`, `user.real_name`, `user.name`.
 *   B5  `chat.postMessage` with `thread_ts` = the huddle message replies in the huddle thread and returns
 *       the reply's `ts`; `chat.update` / `chat.delete` on that `ts` rewrite / remove it, and answer
 *       `message_not_found` when it is gone.
 *   B6  Every method accepts `application/x-www-form-urlencoded` arguments with the token in the
 *       `Authorization: Bearer` header, answers HTTP 200 with `{ok: false, error}` for a refused call,
 *       and HTTP 429 with `Retry-After` (seconds) when rate limited.
 *
 * Bot token scopes: `channels:history` (+ `groups:history` for private channels) for the message events
 * and `conversations.replies`, `files:read` for `files.info`, `users:read` for `users.info`, `chat:write`
 * for the board link. Event subscriptions (bot events): `message.channels` (+ `message.groups`).
 *
 * Rate limits (fourth audit, S3 / S4): reads (`conversations.replies`, `files.info`, `users.info`) wait out a
 * 429 up to twice, as they only ever run in the tick. The calls about the board link (`chat.*`) are made
 * once, with a deadline of LINK_TIMEOUT_MS, and fail on a 429: they also run in the http function.
 *
 * Security: requests go to `https://slack.com/api/<one of the methods named here>` and nowhere else (a
 * redirect is not followed: the call fails). No URL, host or path ever comes from a payload (a file is read by id through `files.info`, never downloaded
 * from its `url_private`), and every id is checked against the form of a Slack id / timestamp before it is
 * sent. Errors carry the method and Slack's error code, never a payload or the token.
 */
import {
  MAX_THREAD_FILES,
  SLACK_ID,
  SLACK_TS,
  boardLinkText,
  laterTs,
  parseHuddleThread,
  parseThreadReplies,
  parseTranscriptLines,
  parseUserName,
  slackId,
  slackTs,
  speakerLabel,
  speakerName,
  transcriptFileId,
} from '../core/slack.js';
import type { ThreadFiles } from '../core/slack.js';
import type { SlackGateway, SlackHuddleRef, SlackHuddleTranscript, SlackThreadProgress } from '../core/ports.js';
import type { SourceTranscript } from '../core/types.js';

export { speakerLabel };

const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 1000;
/** Longest honoured Retry-After: callers (the events route, the tick) have their own deadlines. */
const MAX_RETRY_MS = 5000;
/** Deadline of a single HTTP request. */
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * Fourth audit, S3 / S4: a call about the board link (`chat.*`) is made once, with this deadline, and is
 * never repeated after a 429: it also runs in the http function (the events route, a rotation), which
 * must answer within seconds and must not be held by somebody who provokes a rate limit. What could not be
 * written is settled by the tick.
 */
export const LINK_TIMEOUT_MS = 5000;
/**
 * Messages per page of a thread, and the most pages read of one per poll. Fourth audit, S5: a thread
 * with more replies is searched on, from where the last poll stopped (`SlackThreadProgress.searchedTs`),
 * until the transcript file is known; from then on one page (the huddle message) is all a poll reads.
 */
const THREAD_PAGE_SIZE = 100;
export const MAX_THREAD_PAGES = 3;
/** Speakers whose names are looked up per read of a transcript; further ones get the neutral label. */
export const MAX_SPEAKER_LOOKUPS = 50;
/** Names remembered per gateway (i.e. per process); beyond that everything is forgotten and looked up again. */
export const SPEAKER_CACHE_SIZE = 1000;

type Method = 'conversations.replies' | 'files.info' | 'users.info' | 'chat.postMessage' | 'chat.update' | 'chat.delete';

/** Slack did not answer with HTTP 2xx (after the retries of a 429). */
export class SlackHttpError extends Error {
  constructor(
    readonly status: number,
    method: string,
  ) {
    // Stryker disable next-line StringLiteral: diagnostic text for logs; callers act on `status`
    super(`Slack API ${method} failed with HTTP ${status}`);
    this.name = 'SlackHttpError';
  }
}

const ERROR_CODE = /^[a-z0-9_]{1,60}$/;

/** Slack refused the call: `{ok: false, error: <code>}`. `code` is Slack's error code ('unknown' when it has no usable one). */
export class SlackApiError extends Error {
  readonly code: string;

  constructor(method: string, error: unknown) {
    const code = typeof error === 'string' && ERROR_CODE.test(error) ? error : 'unknown';
    // Stryker disable next-line StringLiteral: diagnostic text for logs; callers act on `code`
    super(`Slack API ${method} answered ${code}`);
    this.name = 'SlackApiError';
    this.code = code;
  }
}

/** A value that is not a Slack id / timestamp and therefore is not sent to Slack. The value is not repeated. */
export class InvalidSlackIdError extends Error {
  constructor() {
    // Stryker disable next-line StringLiteral: diagnostic text for logs; callers match on the class
    super('Not a Slack id or timestamp: refusing to send it');
    this.name = 'InvalidSlackIdError';
  }
}

/** No bot token is configured: Slack is off, nothing is sent. */
export class SlackNotConfiguredError extends Error {
  constructor() {
    // Stryker disable next-line StringLiteral: diagnostic text for logs; callers match on the class
    super('Slack is not configured (no bot token)');
    this.name = 'SlackNotConfiguredError';
  }
}

/** The huddle thread could be read, but its first message is not a huddle thread message. */
export class NotAHuddleError extends Error {
  constructor() {
    // Stryker disable next-line StringLiteral: diagnostic text for logs; callers match on the class
    super('The Slack thread is not a huddle thread');
    this.name = 'NotAHuddleError';
  }
}

export interface HttpSlackGatewayOptions {
  /** Bot token (`xoxb-…`). '' = Slack is off: every call rejects without a request. */
  token: string;
  fetch: typeof fetch;
  /** Waits the given number of milliseconds (rate-limit backoff). */
  sleep: (ms: number) => Promise<void>;
  /** Default `https://slack.com`; tests and the local simulator may name another one. Never taken from a payload. */
  baseUrl?: string;
  /** Makes the signal that aborts a request after `ms` milliseconds. Default: `AbortSignal.timeout`. */
  abortAfter?: (ms: number) => AbortSignal;
}

function requireMatch(pattern: RegExp, value: unknown): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new InvalidSlackIdError();
  return value;
}

/** Slack refused the call (as opposed to: it could not be reached, or was rate limited to the end). */
const isRefusal = (error: unknown): error is SlackApiError => error instanceof SlackApiError;

export class HttpSlackGateway implements SlackGateway {
  private readonly baseUrl: string;
  /** user id -> display name ('' = Slack does not tell). */
  private readonly names = new Map<string, string>();

  constructor(private readonly options: HttpSlackGatewayOptions) {
    this.baseUrl = options.baseUrl ?? 'https://slack.com';
  }

  /**
   * State and name come from the huddle message; the transcript from the transcript file Slack itself
   * names in the thread (directly, or through another file it posted there), or from the file
   * `progress` names: once found it is the only one read (fourth audit, S1). A transcript file that Slack
   * refuses to hand out (deleted, no access, missing scope) reads as no transcript: the state of the
   * huddle is still reported. Failing to reach Slack at all rejects.
   */
  async fetchHuddle(huddle: SlackHuddleRef, progress?: SlackThreadProgress): Promise<SlackHuddleTranscript> {
    const where = { channel: requireMatch(SLACK_ID, huddle.channelId), ts: requireMatch(SLACK_TS, huddle.messageTs) };
    const first = await this.page(where);
    const thread = parseHuddleThread(first.messages);
    if (!thread) throw new NotAHuddleError();
    // (What is not an id or a timestamp, or is not given at all, is nothing that was found before.)
    const known = slackId(progress?.transcriptFileId);
    const searchedTs = slackTs(progress?.searchedTs);
    const found = known === '' ? await this.search(where, thread, first.next, searchedTs) : { transcriptFileId: known, searchedTs };
    const fileId = found.transcriptFileId;
    const lines = fileId === '' ? [] : parseTranscriptLines(await this.file(fileId));
    const speakers = [...new Set(lines.map((line) => line.userId).filter((userId) => userId !== ''))];
    const segments: SourceTranscript['segments'] = [];
    for (const line of lines) {
      const ordinal = speakers.indexOf(line.userId) + 1;
      segments.push({ sourceId: `${fileId}:${line.index}`, speaker: ordinal === 0 ? '' : await this.speaker(line.userId, ordinal), text: line.text });
    }
    return { state: thread.state, title: thread.title, segments, ...found };
  }

  /**
   * Looks for the transcript file: in the first page of the thread (`first`), then in at most
   * MAX_THREAD_PAGES - 1 further pages, which carry on after `searchedTs` (where the last search stopped)
   * or, on the first search, after the first page. Files that may point to the transcript (the notes
   * canvas) are asked with `files.info`, at most MAX_THREAD_FILES of them. The search has come as far as
   * the last message it saw, unless it saw such a file beyond the first page that did not name the
   * transcript yet: then the next search looks at the same stretch again.
   */
  private async search(where: { channel: string; ts: string }, first: ThreadFiles, next: string, searchedTs: string): Promise<SlackThreadProgress> {
    const resuming = searchedTs !== '';
    const resume: Record<string, string> = resuming ? { oldest: searchedTs } : {};
    let fileId = first.transcriptFileId;
    let lastTs = laterTs(searchedTs, first.lastTs);
    let more = next !== '';
    let cursor = resuming ? '' : next;
    const beyond: string[] = [];
    for (let page = 1; page < MAX_THREAD_PAGES && fileId === '' && more; page += 1) {
      const out = await this.page({ ...where, ...resume, ...(cursor === '' ? {} : { cursor }) });
      const files = parseThreadReplies(out.messages);
      fileId = files.transcriptFileId;
      beyond.push(...files.otherFileIds);
      lastTs = laterTs(lastTs, files.lastTs);
      cursor = out.next;
      more = cursor !== '';
    }
    for (const other of [...new Set([...first.otherFileIds, ...beyond])].slice(0, MAX_THREAD_FILES)) {
      if (fileId !== '') break;
      fileId = transcriptFileId(await this.file(other));
    }
    return { transcriptFileId: fileId, searchedTs: beyond.length > 0 ? searchedTs : lastTs };
  }

  async postBoardLink(huddle: SlackHuddleRef, url: string): Promise<string> {
    const args = {
      channel: requireMatch(SLACK_ID, huddle.channelId),
      thread_ts: requireMatch(SLACK_TS, huddle.messageTs),
      text: boardLinkText(url),
      // The link is a capability: Slack is not asked to fetch a preview of it.
      unfurl_links: 'false',
      unfurl_media: 'false',
    };
    const posted = (await this.call('chat.postMessage', args, true)) as { ts?: unknown };
    return requireMatch(SLACK_TS, posted.ts);
  }

  async updateBoardLink(channelId: string, replyTs: string, url: string): Promise<void> {
    await this.unlessGone('chat.update', { channel: requireMatch(SLACK_ID, channelId), ts: requireMatch(SLACK_TS, replyTs), text: boardLinkText(url) });
  }

  async removeBoardLink(channelId: string, replyTs: string): Promise<void> {
    await this.unlessGone('chat.delete', { channel: requireMatch(SLACK_ID, channelId), ts: requireMatch(SLACK_TS, replyTs) });
  }

  /** Runs a call, treating "the message is gone" as done. */
  private async unlessGone(method: Method, args: Record<string, string>): Promise<void> {
    try {
      await this.call(method, args, true);
    } catch (error) {
      if (!isRefusal(error) || error.code !== 'message_not_found') throw error;
    }
  }

  /** One page of the thread (`args` say which): its messages and the cursor of the next page ('' = this was the last). */
  private async page(args: Record<string, string>): Promise<{ messages: unknown; next: string }> {
    const out = (await this.call('conversations.replies', { ...args, limit: String(THREAD_PAGE_SIZE) })) as {
      messages?: unknown;
      response_metadata?: { next_cursor?: unknown } | null;
    };
    const next = out.response_metadata?.next_cursor;
    return { messages: out.messages, next: typeof next === 'string' ? next : '' };
  }

  /** The file object of `files.info`, with its transcription; undefined when Slack refuses to hand it out. */
  private async file(fileId: string): Promise<unknown> {
    try {
      return ((await this.call('files.info', { file: fileId, include_transcription: 'true' })) as { file?: unknown }).file;
    } catch (error) {
      if (!isRefusal(error)) throw error;
      return undefined;
    }
  }

  /**
   * The display name of a speaker, looked up once per process. What Slack refuses to tell (no scope, no
   * such user) is remembered as unknown and shown as a neutral label; so is every speaker beyond
   * MAX_SPEAKER_LOOKUPS of one transcript. Failing to reach Slack rejects: a name must not flip between
   * a label and the real one from poll to poll (every flip would read as a changed transcript line).
   */
  private async speaker(userId: string, ordinal: number): Promise<string> {
    let name = this.names.get(userId);
    if (name === undefined && ordinal <= MAX_SPEAKER_LOOKUPS) {
      try {
        name = parseUserName(((await this.call('users.info', { user: userId })) as { user?: unknown }).user);
      } catch (error) {
        if (!isRefusal(error)) throw error;
        name = '';
      }
      if (this.names.size >= SPEAKER_CACHE_SIZE) this.names.clear();
      this.names.set(userId, name);
    }
    // Fourth audit, S8: a name somebody chose never reads as the label of an unnamed speaker.
    return name ? speakerName(name) : speakerLabel(ordinal);
  }

  /** `link`: a call about the board link, made once and with the short deadline (see LINK_TIMEOUT_MS). */
  private async call(method: Method, args: Record<string, string>, link = false): Promise<unknown> {
    if (this.options.token === '') throw new SlackNotConfiguredError();
    const attempts = link ? 1 : MAX_ATTEMPTS;
    for (let attempt = 1; ; attempt++) {
      const response = await this.options.fetch(`${this.baseUrl}/api/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: new URLSearchParams(args).toString(),
        // The token goes to slack.com and nowhere else: a redirect is an error, not a place to go.
        redirect: 'error',
        signal: (this.options.abortAfter ?? AbortSignal.timeout)(link ? LINK_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
      });
      if (response.status === 429 && attempt < attempts) {
        const seconds = Number(response.headers.get('retry-after'));
        await this.options.sleep(seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_MS) : DEFAULT_RETRY_MS);
        continue;
      }
      if (!response.ok) throw new SlackHttpError(response.status, method);
      const body = (await response.json()) as { ok?: unknown; error?: unknown } | null;
      if (body?.ok !== true) throw new SlackApiError(method, body?.error);
      return body;
    }
  }
}
