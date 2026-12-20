/**
 * The server of the landing page's demo, inside the page: one meeting kept in memory, answered through the same
 * `fetch` and WebSocket shapes the board uses against the real server, so the demo runs the real store and the real
 * components. Nothing leaves the page. The board changes only through the domain rules of the real server
 * (`applyAiResult`, `applyHumanOp` in src/core/board.ts): what the AI may not overwrite here, it may not overwrite there.
 */
import { applyAiResult, applyHumanOp, type BoardState } from '../../../src/core/board.js';
import type { AiResult, BoardEvent, BoardItem, BoardPatch, BoardSnapshot, HumanOp, PresenceMessage, TranscriptSegment } from '../../../src/core/types.js';
import type { FetchLike, FetchResponse, OpOutcome } from '../api.js';
import type { SocketCtor, SocketLike } from '../realtime.js';

/** The meeting id and the key of the demo's link (`#/m/demo/demo`): they open nothing but the meeting in the page. */
export const DEMO_ID = 'demo';

export interface DemoBackend {
  fetch: FetchLike;
  WebSocket: SocketCtor;
  /** A line is added to the meeting's transcript. */
  say(speaker: string, text: string): void;
  /** The AI's result for what was said: applied with the server's rules (locked fields are left alone, a decision stays tentative). */
  ai(result: AiResult): void;
  /** An edit by a participant, with the version of the card as it is now. */
  human(editor: string, op: HumanOp): OpOutcome;
  /** Another participant shows up on the board, with a card selected ('' = none). */
  presence(name: string, selection: string): void;
  /** The version of a card now (0 = no such card). */
  version(id: string): number;
}

type Meeting = BoardSnapshot['meeting'];
type Listener = (event: { data?: unknown }) => void;

const answer = (status: number, body: unknown): FetchResponse => ({ status, json: async () => body });

export function createDemoBackend(title: string, now: () => number): DemoBackend {
  const iso = (): string => new Date(now()).toISOString();
  let meeting: Meeting = { id: DEMO_ID, title, status: 'live', summary: '', summaryLocked: false, nextUp: '', aiPaused: '', revision: 1, createdAt: iso(), endedAt: '', historyTruncated: false, historyClearedAt: '' };
  let board: BoardState = { items: [], itemCounter: 0, summary: meeting.summary, summaryLocked: meeting.summaryLocked, nextUp: meeting.nextUp };
  const transcript: TranscriptSegment[] = [];
  /** Every commit, in order: the first one made revision 2. */
  const events: BoardEvent[] = [];
  const sockets = new Set<(message: BoardPatch | PresenceMessage) => void>();

  const push = (message: BoardPatch | PresenceMessage): void => sockets.forEach((deliver) => deliver(message));
  /** One commit: the next revision, an event for the replay, a patch to everybody connected. */
  const commit = (by: string, actor: 'ai' | 'human', items: BoardItem[], changes: Partial<Meeting>, purged: string[]): void => {
    const revision = meeting.revision + 1;
    meeting = { ...meeting, ...changes, revision };
    const change = { items, ...(Object.keys(changes).length > 0 ? { meeting: changes } : {}), ...(purged.length > 0 ? { removed: purged } : {}) };
    events.push({ revision, at: iso(), by, actor, ...change });
    push({ type: 'patch', meetingId: DEMO_ID, revision, ...change });
  };
  const human = (editor: string, op: HumanOp): OpOutcome => {
    const result = applyHumanOp(board, op, { now: iso(), editor });
    board = result.state;
    if (result.changed.length > 0 || result.summaryChanged) {
      commit(editor, 'human', result.changed, result.summaryChanged ? { summary: board.summary, summaryLocked: board.summaryLocked } : {}, result.purged);
    }
    return result.outcome;
  };

  class Socket implements SocketLike {
    private readonly listeners = new Map<string, Listener[]>();
    private closed = false;
    private readonly deliver = (message: BoardPatch | PresenceMessage): void => this.emit('message', message);
    constructor(_url: string) {
      // A connection opens a moment after it is made, unless it was closed first.
      queueMicrotask(() => this.closed || this.emit('open'));
    }
    addEventListener(type: string, listener: Listener): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    send(data: string): void {
      // The only thing a client says that is answered: the handshake. (Its presence and pings have nobody to go to.)
      if ((JSON.parse(data) as { type: string }).type !== 'auth') return;
      sockets.add(this.deliver);
      this.emit('message', { type: 'auth_ok', peer: 'you' });
    }
    close(): void {
      this.closed = true;
      sockets.delete(this.deliver);
    }
    private emit(type: string, message?: unknown): void {
      this.listeners.get(type)?.forEach((listener) => listener({ data: JSON.stringify(message) }));
    }
  }

  return {
    WebSocket: Socket,
    async fetch(url, init) {
      const [path, query] = url.split('?') as [string, string | undefined];
      const after = Number(new URLSearchParams(query).get('after'));
      switch (`${init.method} ${path}`) {
        case `GET /api/meetings/${DEMO_ID}`:
          return answer(200, { meeting, items: board.items } satisfies BoardSnapshot);
        case `GET /api/meetings/${DEMO_ID}/transcript`:
          return answer(200, { segments: transcript.filter((segment) => segment.seq > after), more: false });
        case `GET /api/meetings/${DEMO_ID}/events`:
          return answer(200, { events: events.slice(Math.max(after - 1, 0)), more: false });
        case `POST /api/meetings/${DEMO_ID}/ops`: {
          const { editor, op } = JSON.parse(init.body as string) as { editor: string; op: HumanOp };
          const outcome = human(editor, op);
          return answer(!outcome.ok && outcome.reason === 'conflict' ? 409 : 200, { outcome });
        }
        case `POST /api/meetings/${DEMO_ID}/end`:
          if (meeting.status === 'live') commit('', 'human', [], { status: 'ended', endedAt: iso() }, []);
          return answer(200, { ok: true });
        default:
          // The link is not re-issued and nothing is erased in the demo: there is no server behind it.
          return answer(400, {});
      }
    },
    say(speaker, text) {
      const seq = transcript.length + 1;
      transcript.push({ seq, sourceId: `s${seq}`, speaker, text });
    },
    ai(result) {
      const applied = applyAiResult(board, result, { now: iso() });
      board = applied.state;
      const changes: Partial<Meeting> = { ...(applied.summaryChanged ? { summary: board.summary } : {}), ...(applied.nextUpChanged ? { nextUp: board.nextUp } : {}) };
      if (applied.changed.length > 0 || applied.summaryChanged || applied.nextUpChanged) commit('AI', 'ai', applied.changed, changes, applied.purged);
    },
    human,
    presence: (name, selection) => push({ type: 'presence', peer: `peer-${name}`, name, cursor: null, selection }),
    version: (id) => board.items.find((item) => item.id === id)?.version ?? 0,
  };
}
