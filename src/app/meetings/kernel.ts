/**
 * The kernel of the application layer: how a meeting is read, authorised and written, and how its clients
 * are told. Every use case of a meeting (the modules next to this one) is built on it; it knows no source
 * and no account.
 *
 * Second audit (docs/security.html, 第2回監査), the parts that live here:
 *  - N2 writers. Every write to a meeting is an optimistic commit (`tryTransact`). There are two kinds of
 *    writer. Everything done on behalf of a key holder (`'human'`: ops, ingest, end, clearing the
 *    history) gets 5 attempts and is rate limited per meeting: at most `maxOpsPerSecond` such
 *    commits per 1-second window (`Meeting.opWindowStart` / `opWindowCount`, written in the very commit
 *    they count, so the limit cannot be raced), beyond that `rate_limited` (429, `Retry-After`). It also
 *    respects the AI apply lease: while `Meeting.aiLockUntil` lies in the future it waits (up to
 *    LEASE_WAIT_MS) and then gives up with `busy` (503, `Retry-After`).
 *    The system itself (`'ai'`: the tick, the board link stored at detection, and the rotation of the
 *    key, which is how access is revoked and must always get through) is not rate limited,
 *    ignores the lease and retries a lost commit up to `3 * maxOpsPerSecond + 5` times, pausing at most
 *    `250 / (maxOpsPerSecond + 5)` ms (jittered) in between. Each lost attempt costs the key holders one
 *    of their rate-limited commits, and at most three windows touch a span of 2 s: as long as one attempt
 *    (read, write, pause) takes under about 30 ms, they cannot make the tick lose them all. Should it
 *    lose anyway, nothing breaks: the tick fails, its successor tries again, calls stay counted.
 *    The tick takes the lease right before it stores an AI result or the end of the meeting, so that
 *    this one expensive commit (it re-reads the board and applies the result) runs uncontended, and
 *    clears it in that very commit; a lease left behind by a crashed tick expires after AI_LOCK_MS.
 *  - N2 budget. An LLM call is counted BEFORE it is made (`reserveCall`); a reservation that cannot be
 *    stored means no call. Nothing after the call touches the counter, so a lost commit can neither hide a
 *    call nor count one twice. (A crash between reservation and call counts a call that was not made: the
 *    budget errs on the side of the owner's money.)
 *  - N6 history. A commit that only moves a card or toggles a stamp stores no replay event; nor does any
 *    commit once `maxEventsPerMeeting` events are stored, or whose event would exceed MAX_EVENT_BYTES (which
 *    marks the history as truncated for good, until it is cleared).
 */
import { accessFor, safeEqual } from '../../core/auth.js';
import type { BoardState } from '../../core/board.js';
import { DEFAULT_ORG_ID } from '../../core/org.js';
import type { ConfigStore, Connection } from '../../core/ports.js';
import type { BoardEvent, BoardItem, BoardPatch, BoardSnapshot, Meeting, ServerMessage } from '../../core/types.js';
import { toEvent, toPatch } from '../../core/wire.js';
import type { ViewFlags } from '../../core/wire.js';
import type { Deps } from '../app.js';
import { ID_FORMAT, LEASE_POLL_MS, LEASE_WAIT_MS, MAX_COMMIT_ATTEMPTS, MAX_EVENT_BYTES, MIN_ADMIN_KEY_LENGTH, OP_WINDOW_MS } from '../config.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';

/** What one optimistic write wants to store. */
export interface Change {
  set: Partial<Meeting>;
  items: BoardItem[];
  /** Whether client-visible meeting-level fields change. */
  meetingChanged: boolean;
  /** Who caused it (stored with the replay event): 'AI' or the editor's display name. */
  by: string;
  /** Ids of items to delete for real (purged tombstones). */
  removed?: string[];
  /** False for a change that is not part of the replay (layout, stamps, clearing the history). Default true. */
  replay?: boolean;
  /** True for a key holder's change (third audit, R3: the replay event says `actor: 'human'`). Default: the system's. */
  human?: boolean;
}

/** Who writes: the tick (`'ai'`) or anything done on behalf of a person. See the file header (N2). */
export type Writer = 'human' | 'ai';

/** `Meeting.connectionUserId` of a meeting that is read with no user's connection (the default org's, and push meetings). */
export const NO_USER = '';

/** Author of everything that no human did (see `displayName`: no human can carry this name). */
export const AI = 'AI';

/** Only the kind of failure is logged: messages may quote keys, tokens or meeting content. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

export interface Step<T> {
  value: T;
  /** Absent = nothing to store. */
  change?: Change;
}

export function boardOf(meeting: Meeting, items: BoardItem[]): BoardState {
  return {
    items,
    itemCounter: meeting.itemCounter,
    summary: meeting.summary,
    summaryLocked: meeting.summaryLocked,
    nextUp: meeting.nextUp,
  };
}

export function createKernel(deps: Deps, config: AppConfig) {
  const { meetings, connections, broadcaster, scheduler, summarizer, clock, ids, log } = deps;
  /** The tick's commit attempts and the longest pause between two of them (see the file header, N2). */
  const aiAttempts = 3 * config.maxOpsPerSecond + 5;
  const aiBackoffMs = 250 / (config.maxOpsPerSecond + 5);
  if (config.adminKey !== '' && config.adminKey.length < MIN_ADMIN_KEY_LENGTH) {
    // Stryker disable next-line StringLiteral: prose
    throw new Error(`the admin key must have at least ${MIN_ADMIN_KEY_LENGTH} characters`);
  }

  /** What a log line says of a meeting: its id and its org, nothing of its content. */
  const ref = (meeting: Pick<Meeting, 'id' | 'orgId'>): { meetingId: string; orgId: string } => ({ meetingId: meeting.id, orgId: meeting.orgId });
  /**
   * What is kept per customer (push tokens and their counters, deliveries seen, marks of deleted sources)
   * is kept in the org's own key space; `deps.config` itself is for what belongs to the deployment.
   * Until organisations sign in, there is one: the admin key, the push tokens and the configured Slack
   * workspace all act for `DEFAULT_ORG_ID`.
   */
  const orgConfig = (orgId: string): ConfigStore => deps.config.forOrg(orgId);
  const defaultOrgConfig = orgConfig(DEFAULT_ORG_ID);

  const boardUrl = (meetingId: string, key: string): string => `${config.publicBaseUrl}/#/m/${meetingId}/${key}`;
  const nowMs = (): number => Date.parse(clock.now());

  /** (The account's limit first: it is the one somebody can do something about.) */
  const aiPausedOf = (meeting: Meeting): BoardSnapshot['meeting']['aiPaused'] => {
    if (meeting.usageLimited) return 'plan';
    return meeting.llmCalls >= config.maxLlmCallsPerMeeting ? 'budget' : '';
  };
  const isTruncated = (meeting: Meeting): boolean => meeting.eventCount >= config.maxEventsPerMeeting;
  const flagsOf = (meeting: Meeting): ViewFlags => ({ aiPaused: aiPausedOf(meeting), historyTruncated: isTruncated(meeting) });
  /** What the board says of the AI and of the account's limits: a change of any of it is one the clients must learn about. */
  const noticeOf = (meeting: Meeting): string => [aiPausedOf(meeting), meeting.usageStop, meeting.usageWarning].join();
  /** Whether a tick holds the board right now (an unset or unreadable lease never does). */
  const leaseActive = (meeting: Meeting): boolean => Date.parse(meeting.aiLockUntil) > nowMs();
  /** Seconds since ISO time `iso` (NaN, which is neither smaller nor larger than anything, for '' and whatever is not a time). */
  const secondsSince = (iso: string): number => (nowMs() - Date.parse(iso)) / 1000;

  /** Sends to each connection; one that is gone is forgotten, a failing send is logged and skipped. */
  async function deliver(targets: Connection[], message: ServerMessage): Promise<void> {
    await Promise.all(
      targets.map(async ({ connectionId }) => {
        try {
          if (!(await broadcaster.send(connectionId, message))) await connections.removeConnection(connectionId);
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('send failed', { connectionId, error: errorName(error) });
        }
      }),
    );
  }

  /** Force-closes a connection; a failure is logged and otherwise ignored. */
  async function close(connectionId: string): Promise<void> {
    try {
      await broadcaster.close(connectionId);
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('closing a connection failed', { connectionId, error: errorName(error) });
    }
  }

  /** Forgets and closes the given connections. */
  async function drop(targets: Connection[]): Promise<void> {
    for (const { connectionId } of targets) {
      await connections.removeConnection(connectionId);
      await close(connectionId);
    }
  }

  /**
   * What a commit of `change` on top of `current` stores and tells the clients. A client-visible
   * change bumps `revision`; whether it also stores a replay event is decided here (N6).
   */
  function prepare(current: Meeting, change: Change, now: string): { next: Meeting; patch: BoardPatch; event?: BoardEvent; visible: boolean } {
    const merged: Meeting = { ...current, ...change.set, writeCount: current.writeCount + 1, updatedAt: now };
    const removed = change.removed ?? [];
    // Running out of LLM budget is something the clients must learn about.
    const pausedChanged = noticeOf(merged) !== noticeOf(current);
    const visible = change.meetingChanged || pausedChanged || change.items.length > 0 || removed.length > 0;
    const build = (eventCount: number): { next: Meeting; patch: BoardPatch } => {
      const next: Meeting = { ...merged, eventCount, revision: current.revision + (visible ? 1 : 0) };
      // So is a history that stops (or starts again) being complete.
      const meetingChanged = change.meetingChanged || pausedChanged || isTruncated(next) !== isTruncated(current);
      return { next, patch: toPatch(next, change.items, meetingChanged, flagsOf(next), removed) };
    };
    if (!visible || change.replay === false || isTruncated(merged)) return { ...build(merged.eventCount), visible };
    const recorded = build(merged.eventCount + 1);
    const event: BoardEvent = { ...toEvent(recorded.patch, change.by, now), actor: change.human ? 'human' : 'ai' };
    if (Buffer.byteLength(JSON.stringify(event)) <= MAX_EVENT_BYTES) return { ...recorded, event, visible };
    // Stryker disable next-line StringLiteral: log text
    log.warn('replay event too large, history truncated', { ...ref(current), revision: recorded.next.revision });
    return { ...build(config.maxEventsPerMeeting), visible };
  }

  /**
   * The rate limit of key holders' writes (N2): the window fields after one more write at `now`.
   * Throws `rate_limited` when the meeting's current 1-second window is used up.
   */
  function countWrite(current: Meeting, now: string): Pick<Meeting, 'opWindowStart' | 'opWindowCount'> {
    // An unset (or unreadable) window start is never current.
    const open = Date.parse(now) - Date.parse(current.opWindowStart) < OP_WINDOW_MS;
    const count = open ? current.opWindowCount : 0;
    if (count >= config.maxOpsPerSecond) throw new AppError('rate_limited');
    return { opWindowStart: open ? current.opWindowStart : now, opWindowCount: count + 1 };
  }

  /**
   * Optimistic read-modify-write of a meeting: `step` sees the fresh meeting and
   * says what to store; on a lost race it is replayed on the newer state.
   * Only for client-visible changes it bumps `revision`, stores a replay event (see `prepare`) and
   * broadcasts a patch to the meeting's (authenticated) connections.
   * Resolves undefined when the meeting does not exist. `writer`: see the file header (N2).
   */
  async function tryTransact<T>(
    meetingId: string,
    step: (meeting: Meeting) => Promise<Step<T>>,
    writer?: Writer,
  ): Promise<{ value: T; meeting: Meeting } | undefined> {
    // (Whoever is not the AI is treated as a person: limited and made to wait.)
    const ai = writer === 'ai';
    const attempts = ai ? aiAttempts : MAX_COMMIT_ATTEMPTS;
    let waitedMs = 0;
    let attempt = 0;
    while (attempt < attempts) {
      const current = await meetings.getMeeting(meetingId);
      if (!current) return undefined;
      if (!ai && leaseActive(current)) {
        // The AI is about to store its result: stand back for a moment instead of racing it.
        if (waitedMs >= LEASE_WAIT_MS) break;
        await deps.sleep(LEASE_POLL_MS);
        waitedMs += LEASE_POLL_MS;
        continue;
      }
      const { value, change: wanted } = await step(current);
      if (!wanted) return { value, meeting: current };
      const now = clock.now();
      const change = ai ? wanted : { ...wanted, set: { ...wanted.set, ...countWrite(current, now) } };
      const { next, patch, event, visible } = prepare(current, change, now);
      if (await meetings.commit(next, current.writeCount, change.items, event, change.removed)) {
        if (visible) await deliver(await connections.listConnections(meetingId), patch);
        return { value, meeting: next };
      }
      attempt += 1;
      if (ai) await deps.sleep(Math.ceil(aiBackoffMs * (0.5 + deps.random() / 2)));
    }
    throw new AppError('busy');
  }

  /** `tryTransact` for callers that need the meeting to exist. */
  async function transact<T>(
    meetingId: string,
    step: (meeting: Meeting) => Promise<Step<T>>,
    writer?: Writer,
  ): Promise<{ value: T; meeting: Meeting }> {
    const done = await tryTransact(meetingId, step, writer);
    if (!done) throw new AppError('not_found');
    return done;
  }

  /** A step that stores nothing and has nothing to say (reads as "no" where a boolean is expected). */
  // Stryker disable next-line ObjectLiteral: equivalent, an absent `value` is undefined just the same
  const UNCHANGED: Step<undefined> = { value: undefined };

  /** A bookkeeping-only change (nothing a client sees). */
  const quietly = (set: Partial<Meeting>): Change => ({ set, items: [], meetingChanged: false, by: AI });

  /** The stored meeting; ids that we never hand out are not even looked up. */
  async function findMeeting(meetingId: string): Promise<Meeting | undefined> {
    return ID_FORMAT.test(meetingId) ? meetings.getMeeting(meetingId) : undefined;
  }

  /** Unknown meeting and wrong key are indistinguishable on purpose. */
  async function authorize(meetingId: string, key: string | undefined): Promise<Meeting> {
    const meeting = await findMeeting(meetingId);
    if (!meeting || accessFor(meeting, key) === 'none') throw new AppError('not_found');
    return meeting;
  }

  function isAdmin(credential: string | undefined): boolean {
    return config.adminKey !== '' && credential !== undefined && safeEqual(credential, config.adminKey);
  }

  function requireAdmin(adminKey: string | undefined): void {
    if (!isAdmin(adminKey)) throw new AppError('unauthorized');
  }

  /**
   * For revocation / erasure: the meeting when `credential` is its key or the admin key. For the
   * admin an unknown meeting is undefined; for anyone else it is `not_found`, like a wrong key.
   */
  async function authorizeOwner(meetingId: string, credential: string | undefined): Promise<Meeting | undefined> {
    const meeting = await findMeeting(meetingId);
    const allowed = isAdmin(credential) || (meeting !== undefined && accessFor(meeting, credential) === 'edit');
    if (!allowed) throw new AppError('not_found');
    return meeting;
  }

  return {
    deps,
    config,
    meetings,
    connections,
    scheduler,
    summarizer,
    clock,
    ids,
    log,
    ref,
    orgConfig,
    defaultOrgConfig,
    boardUrl,
    nowMs,
    flagsOf,
    secondsSince,
    deliver,
    close,
    drop,
    tryTransact,
    transact,
    UNCHANGED,
    quietly,
    authorize,
    isAdmin,
    requireAdmin,
    authorizeOwner,
  };
}

/** What every module of the application layer is built on (see `createKernel`). */
export type Kernel = ReturnType<typeof createKernel>;
