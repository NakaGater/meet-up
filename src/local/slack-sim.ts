/**
 * Slack simulator: a workspace with huddles, behind the two faces the system talks to.
 *
 *  - `fetch` plays the Web API (`https://slack.com/api/<method>`), so the REAL gateway
 *    (src/adapters/slack-http.ts) runs against it: there is no second, in-memory implementation of the
 *    `SlackGateway` port that could drift away from the real one.
 *  - `event` / `sign` make what the Events API would deliver for a huddle, signed with the signing secret.
 *
 * It behaves the way src/adapters/slack-http.ts ASSUMES Slack behaves (see the list at the top of that
 * file): it proves that the system is consistent with those assumptions, not that they are true.
 * Used by the unit tests (`createMemoryWorld`), the local dev server (`/dev/slack/*`) and the demo.
 */
import { createHmac } from 'node:crypto';
import type { SlackHuddleRef } from '../core/ports.js';

/** How the huddle's transcript can be found from its thread ('off' = no AI notes: there is no transcript). */
export type NotesMode = 'file' | 'canvas' | 'canvas_info' | 'off';

export interface HuddleOptions {
  channelId?: string;
  /** The huddle's name ('' = none). */
  name?: string;
  /** Default 'file': the transcript file is posted in the thread. */
  notes?: NotesMode;
  /** True: the notes (and with them the transcript) only show up once the huddle has ended. */
  late?: boolean;
}

/** A reply the bot posted in a huddle thread. */
export interface ThreadReply {
  channelId: string;
  /** The huddle message it replies to. */
  messageTs: string;
  ts: string;
  text: string;
}

export interface SlackRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  args: Record<string, string>;
  signal: AbortSignal | null | undefined;
}

export interface ScriptedReply {
  status?: number;
  json?: unknown;
  /** With `location`: the reply is a redirect to that URL. */
  headers?: Record<string, string>;
  /** The connection fails: `fetch` rejects with this. */
  throws?: Error;
}

type Json = Record<string, unknown>;

interface Huddle {
  channelId: string;
  messageTs: string;
  name: string;
  notes: NotesMode;
  late: boolean;
  startedAt: number;
  /** Seconds since the epoch; 0 while it runs. */
  endedAt: number;
  lines: Array<{ userId: string; text: string; startMs: number }>;
  /** Other people's chat in the huddle thread (the gateway has to look past it). */
  chat: Array<{ ts: string; text: string; files: Json[] }>;
  /** Whether its start has been delivered as an event already (later events are edits). */
  announced: boolean;
}

/** Who writes in a thread besides Slack itself: the members of the channel, and the bot (our app). */
const MEMBER_USER_ID = 'U0MEMBER';
const BOT_USER_ID = 'U0BOT';
const key = (ref: SlackHuddleRef): string => `${ref.channelId}/${ref.messageTs}`;
const refused = (error: string): Json => ({ ok: false, error });
/** A message timestamp as a number pair (seconds, counter): timestamps are ordered by it. */
const tsParts = (ts: string): [number, number] => ts.split('.').map(Number) as [number, number];
/** Whether message timestamp `a` lies before `b`. */
const tsBefore = (a: string, b: string): boolean => {
  const [aSeconds, aCount] = tsParts(a);
  const [bSeconds, bCount] = tsParts(b);
  return aSeconds < bSeconds || (aSeconds === bSeconds && aCount < bCount);
};

export class SlackSimulator {
  readonly teamId = 'T0LOCAL';
  readonly appId = 'A0LOCAL';
  private readonly huddles = new Map<string, Huddle>();
  private readonly users = new Map<string, string>();
  private readonly scripted = new Map<string, ScriptedReply[]>();
  private counter = 0;
  /** The replies the bot posted and has not deleted, in order. */
  replies: ThreadReply[] = [];
  /** Every request that reached the Web API, in order. */
  readonly requests: SlackRequest[] = [];
  /** The most messages one page of a thread holds, whatever the client asks for. */
  maxPageSize = 100;

  constructor(
    /** Milliseconds since the epoch. */
    private readonly nowMs: () => number,
    readonly signingSecret = 'local-slack-signing-secret-0123456789',
    readonly botToken = 'xoxb-local-bot-token',
  ) {}

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}${String(this.counter).padStart(6, '0')}`;
  }

  private nextTs(): string {
    this.counter += 1;
    return `${Math.floor(this.nowMs() / 1000)}.${String(this.counter).padStart(6, '0')}`;
  }

  /** The id of the user of that display name; a new user when nobody has it yet. */
  user(name: string): string {
    for (const [id, known] of this.users) if (known === name) return id;
    const id = this.nextId('U');
    this.users.set(id, name);
    return id;
  }

  /** Somebody starts a huddle in a channel the bot is a member of. */
  startHuddle(options: HuddleOptions = {}): SlackHuddleRef {
    const huddle: Huddle = {
      channelId: options.channelId ?? 'C0GENERAL',
      messageTs: this.nextTs(),
      name: options.name ?? '',
      notes: options.notes ?? 'file',
      late: options.late ?? false,
      startedAt: Math.floor(this.nowMs() / 1000),
      endedAt: 0,
      lines: [],
      chat: [],
      announced: false,
    };
    this.huddles.set(key(huddle), huddle);
    return { channelId: huddle.channelId, messageTs: huddle.messageTs };
  }

  /** One more line of the huddle's transcript (it exists even while the notes do not show yet). Returns its position. */
  say(ref: SlackHuddleRef, text: string, speaker = ''): number {
    const huddle = this.mustGet(ref);
    huddle.lines.push({ userId: speaker === '' ? '' : this.user(speaker), text, startMs: this.nowMs() - huddle.startedAt * 1000 });
    return huddle.lines.length - 1;
  }

  /**
   * A member of the channel (not the bot, not Slack) writes in the huddle thread, and may share files there:
   * any file object, also the transcript or the notes canvas of another huddle.
   */
  chat(ref: SlackHuddleRef, text: string, files: Json[] = []): void {
    this.mustGet(ref).chat.push({ ts: this.nextTs(), text, files });
  }

  /** The file object of a huddle's notes canvas as it shows in a thread (it names the transcript when the huddle's notes are of that kind). */
  canvasFile(ref: SlackHuddleRef): Json {
    const huddle = this.mustGet(ref);
    return this.canvas(huddle);
  }

  endHuddle(ref: SlackHuddleRef): void {
    this.mustGet(ref).endedAt = Math.floor(this.nowMs() / 1000);
  }

  /** The huddles' ids of file: the transcript, and the notes canvas. */
  transcriptFileId(ref: SlackHuddleRef): string {
    return `F${this.mustGet(ref).messageTs.replace('.', '')}T`;
  }

  private canvasFileId(huddle: Huddle): string {
    return `F${huddle.messageTs.replace('.', '')}C`;
  }

  private mustGet(ref: SlackHuddleRef): Huddle {
    const huddle = this.huddles.get(key(ref));
    if (!huddle) throw new Error(`unknown huddle ${key(ref)}`);
    return huddle;
  }

  private notesVisible(huddle: Huddle): boolean {
    return huddle.notes !== 'off' && (!huddle.late || huddle.endedAt > 0);
  }

  /** The huddle thread message, as it reads now. */
  private message(huddle: Huddle): Json {
    return {
      type: 'message',
      subtype: 'huddle_thread',
      ts: huddle.messageTs,
      user: 'USLACKBOT',
      text: 'A huddle started',
      room: {
        id: `R${huddle.messageTs.replace('.', '')}`,
        name: huddle.name,
        channels: [huddle.channelId],
        participants: [...new Set(huddle.lines.map((line) => line.userId).filter((id) => id !== ''))],
        date_start: huddle.startedAt,
        date_end: huddle.endedAt,
        has_ended: huddle.endedAt > 0,
      },
    };
  }

  private canvas(huddle: Huddle): Json {
    const canvas: Json = { id: this.canvasFileId(huddle), filetype: 'quip' };
    if (huddle.notes === 'canvas') canvas.huddle_transcript_file_id = this.transcriptFileId(huddle);
    return canvas;
  }

  /** The notes reply of the thread: the transcript file itself, or the canvas (which may or may not say where the transcript is). */
  private notesMessage(huddle: Huddle): Json[] {
    if (!this.notesVisible(huddle)) return [];
    const transcript = { id: this.transcriptFileId(huddle), filetype: 'huddle_transcript' };
    return [{ type: 'message', ts: `${huddle.endedAt || huddle.startedAt}.999999`, user: 'USLACKBOT', text: 'Huddle notes', files: [huddle.notes === 'file' ? transcript : this.canvas(huddle)] }];
  }

  /**
   * The body the Events API delivers for the huddle now: its start the first time, an edit of the huddle
   * message (`message_changed`) from then on. Every call is a new delivery with its own `event_id`.
   */
  event(ref: SlackHuddleRef): Json {
    const huddle = this.mustGet(ref);
    const message = this.message(huddle);
    const event: Json = huddle.announced
      ? { type: 'message', subtype: 'message_changed', channel: huddle.channelId, ts: this.nextTs(), message, hidden: true }
      : { ...message, channel: huddle.channelId };
    huddle.announced = true;
    return { type: 'event_callback', team_id: this.teamId, api_app_id: this.appId, event_id: this.nextId('Ev'), event_time: Math.floor(this.nowMs() / 1000), event };
  }

  /** The headers Slack signs a request with (`timestampSeconds`: when it claims to have sent it; default now). */
  sign(rawBody: string, timestampSeconds = Math.floor(this.nowMs() / 1000)): Record<string, string> {
    const signature = createHmac('sha256', this.signingSecret).update(`v0:${timestampSeconds}:${rawBody}`).digest('hex');
    return { 'x-slack-request-timestamp': String(timestampSeconds), 'x-slack-signature': `v0=${signature}` };
  }

  /** The next requests for `method` get these replies, one each; after that the simulator answers normally. */
  script(method: string, ...replies: ScriptedReply[]): void {
    this.scripted.set(method, [...(this.scripted.get(method) ?? []), ...replies]);
  }

  /** The requests that reached the Web API for `method`. */
  requestsFor(method: string): SlackRequest[] {
    return this.requests.filter((request) => request.method === method);
  }

  readonly fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = new URL(String(url)).pathname.replace('/api/', '');
    const headers = init?.headers as Record<string, string>;
    const args = Object.fromEntries(new URLSearchParams(String(init?.body)));
    this.requests.push({ method, url: String(url), headers, args, signal: init?.signal });
    const reply = this.scripted.get(method)?.shift();
    if (reply?.throws) throw reply.throws;
    const location = reply?.headers?.location;
    if (location !== undefined) {
      // A redirect, as `fetch` treats it: followed (the request goes out again, to wherever it points) unless the caller forbids it.
      if (init?.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
      return this.fetch(location, init);
    }
    if (reply) return new Response(JSON.stringify(reply.json === undefined ? {} : reply.json), { status: reply.status ?? 200, headers: reply.headers });
    const authorized = headers.Authorization === `Bearer ${this.botToken}`;
    return new Response(JSON.stringify(authorized ? this.handle(method, args) : refused('invalid_auth')));
  }) as typeof fetch;

  private handle(method: string, args: Record<string, string>): Json {
    const huddle = this.huddles.get(`${args.channel}/${args.thread_ts ?? args.ts}`);
    if (method === 'conversations.replies') {
      if (!huddle) return refused('thread_not_found');
      const posted = this.replies.filter((reply) => key(reply) === key(huddle)).map(({ ts, text }) => ({ type: 'message', ts, user: BOT_USER_ID, text }));
      const chat = huddle.chat.map(({ ts, text, files }) => ({ type: 'message', ts, user: MEMBER_USER_ID, text, ...(files.length > 0 ? { files } : {}) }));
      // The huddle message first, then the replies in the order of their timestamps; with `oldest`, only the replies after it.
      const replies = [...chat, ...posted, ...(this.notesMessage(huddle) as Array<{ ts: string }>)]
        .sort((a, b) => Number(tsBefore(b.ts, a.ts)) - Number(tsBefore(a.ts, b.ts)))
        .filter((reply) => args.oldest === undefined || tsBefore(args.oldest, reply.ts));
      const all = [this.message(huddle), ...replies];
      const start = Number(args.cursor ?? 0);
      const end = start + Math.min(Number(args.limit), this.maxPageSize);
      return { ok: true, messages: all.slice(start, end), has_more: end < all.length, response_metadata: { next_cursor: end < all.length ? String(end) : '' } };
    }
    if (method === 'files.info') {
      for (const candidate of this.huddles.values()) {
        if (!this.notesVisible(candidate)) continue;
        const transcriptId = this.transcriptFileId(candidate);
        if (args.file === transcriptId) {
          const lines = candidate.lines.map((line) => ({ contents: line.text, start_time_ms: line.startMs, user_id: line.userId }));
          return { ok: true, file: { id: transcriptId, filetype: 'huddle_transcript', ...(args.include_transcription === 'true' ? { huddle_transcription: { lines } } : {}) } };
        }
        if (args.file === this.canvasFileId(candidate)) {
          return { ok: true, file: { id: args.file, filetype: 'quip', ...(candidate.notes === 'file' ? {} : { huddle_transcript_file_id: transcriptId }) } };
        }
      }
      return refused('file_not_found');
    }
    if (method === 'users.info') {
      const name = this.users.get(String(args.user));
      return name === undefined ? refused('user_not_found') : { ok: true, user: { id: args.user, name: `handle-${args.user}`, real_name: name, profile: { display_name: name } } };
    }
    if (method === 'chat.postMessage') {
      if (!huddle) return refused('channel_not_found');
      const reply: ThreadReply = { channelId: huddle.channelId, messageTs: huddle.messageTs, ts: this.nextTs(), text: String(args.text) };
      this.replies.push(reply);
      return { ok: true, channel: reply.channelId, ts: reply.ts };
    }
    if (method !== 'chat.update' && method !== 'chat.delete') return refused('unknown_method');
    const posted = this.replies.find((reply) => `${reply.channelId}/${reply.ts}` === `${args.channel}/${args.ts}`);
    if (!posted) return refused('message_not_found');
    if (method === 'chat.update') posted.text = String(args.text);
    else this.replies = this.replies.filter((reply) => reply !== posted);
    return { ok: true, channel: posted.channelId, ts: posted.ts };
  }
}
