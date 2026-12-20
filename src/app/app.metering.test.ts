/**
 * Usage metering and plan limits, through the app's public surface: what is counted, when the AI stops,
 * what people see then, and that none of it is counted twice, lost, or charged to somebody else.
 *
 * The clock of the fixture starts at 2026-01-01T00:00:00Z, which is 09:00 on 1 January in Tokyo: the
 * usage period is `2026-01` until 2026-01-31T15:00:00Z.
 */
import { describe, expect, it } from 'vitest';
import { RESULTS_STOPPED } from '../core/results.js';
import type { ConfigStore } from '../core/ports.js';
import type { Meeting } from '../core/types.js';
import type { AppConfig } from './config.js';
import { ADMIN, BLOCK, PAGE, SITE, TOKEN_A, TOKEN_B, USER_A, USER_B, connectionWebhook, deleteForGood, deliver, endLive, expectAppError, justBefore, pageId, record, register, setup, signIn, twoPeople } from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';

const HOUR = 3600;
const TTL = 400 * 24 * 3600;
const JAN = '2026-01';
const FEB = '2026-02';
/** Enough transcript for a summarizer call at once (`summarize.minChars`). */
const SPEECH = 'あ'.repeat(600);
const blockId = (n: number): string => `99999999-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface Board {
  id: string;
  key: string;
}

/** A meeting note starts recording in a page the person registered (registering it first, once): the sweep gives it a board. */
async function begin(w: World, person: Person, block = BLOCK, page = PAGE): Promise<Board> {
  if (!(await w.app.listWatchedPages(person.read)).pages.some((entry) => entry.pageId === page)) await register(w, person, page);
  record(person.notion, page, block);
  const created = await w.app.sweep();
  expect(created).toHaveLength(1);
  const { meetingId, url } = created[0] as { meetingId: string; url: string };
  return { id: meetingId, key: url.slice(url.lastIndexOf('/') + 1) };
}

/**
 * The meetings on blocks `from`..`to` begin one after the other. Those between the first and the last are
 * over at once, as far as the store goes: the free plan has 2 live boards at a time.
 */
async function beginEach(w: World, person: Person, from: number, to: number): Promise<Board[]> {
  const boards: Board[] = [];
  for (let n = from; n <= to; n += 1) {
    const board = await begin(w, person, blockId(n));
    boards.push(board);
    const meeting = await stored(w, board.id);
    if (n > from && n < to) await w.meetings.commit({ ...meeting, status: 'ended', writeCount: meeting.writeCount + 1 }, meeting.writeCount, []);
  }
  return boards;
}

/** Plays the tick queue once: every tick that is waiting runs, one after the other. */
async function pump(w: World): Promise<void> {
  for (const tick of w.scheduler.drain()) await w.app.tick(tick.meetingId, tick.seq);
}

/**
 * A live meeting whose AI the plan stopped has no chain of ticks of its own: the sweep sends it a tick
 * about every 5 minutes (see "keeps no chain of ticks going"). Here that tick is queued without the wait.
 */
async function nudge(w: World): Promise<void> {
  for (const id of await w.meetings.listLiveMeetingIds()) {
    const meeting = await w.meetings.getMeeting(id);
    if (meeting?.status === 'live' && meeting.usageLimited && !w.scheduler.ticks.some((tick) => tick.meetingId === id)) await w.scheduler.scheduleTick(id, 0, meeting.tickSeq);
  }
}

/** Somebody speaks in the meeting of `block` for `seconds`, and the next tick runs (also that of a meeting without a chain: `nudge`). */
async function say(w: World, person: Person, seconds: number, block = BLOCK): Promise<void> {
  person.notion.appendTranscript(block, SPEECH, 'Ann');
  w.clock.advance(seconds);
  await nudge(w);
  await pump(w);
}

const stored = async (w: World, id: string): Promise<Meeting> => (await w.meetings.getMeeting(id)) as Meeting;
const usageOf = async (w: World, person: Person) => (await w.app.me(person.read)).account.usage;
const spaceOf = (w: World, person: Person): ConfigStore => w.config.forOrg(person.orgId);
/** The metered seconds of an account / of all accounts in a period, as the counters say. */
const accountSeconds = (w: World, person: Person, period = JAN): Promise<number> => spaceOf(w, person).counter(`usage:${period}:seconds`);
const systemSeconds = (w: World, period = JAN): Promise<number> => w.config.counter(`usage:${period}:seconds`);
/** The account has used `seconds` this period already (as if by a meeting long over). */
const used = (w: World, person: Person, seconds: number, period = JAN): Promise<boolean> =>
  spaceOf(w, person).advance(`usage:${period}:m:earlier`, 0, seconds, `usage:${period}:seconds`, TTL);
const paused = async (w: World, board: Board): Promise<string> => (await w.app.getSnapshot(board.id, board.key)).meeting.aiPaused;
const calls = (w: World): number => w.summarizer.inputs.length;
const plan = (w: World, person: Person, name: string, extraHours?: number) => w.app.setAccountPlan(ADMIN, person.orgId, extraHours === undefined ? { plan: name } : { plan: name, extraHours });
/** Moves the clock to ISO time `iso` (never backwards). */
function at(w: World, iso: string): void {
  const seconds = (Date.parse(iso) - Date.parse(w.clock.now())) / 1000;
  expect(seconds).toBeGreaterThanOrEqual(0);
  w.clock.advance(seconds);
}
const errors = (w: World) => w.log.entries.filter((entry) => entry.level === 'error');

async function one(overrides: Partial<AppConfig> = {}) {
  const w = setup(overrides);
  const a = await signIn(w, USER_A, TOKEN_A);
  return { ...w, a };
}

describe('what is metered', () => {
  it('counts the time between the stored results of the summarizer: on the meeting, for its account and for the whole system', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    await say(w, w.a, 60);
    await say(w, w.a, 45);
    await say(w, w.a, 75);
    expect(calls(w)).toBe(3);
    // The first call counts from the creation of the board, every later one from the call before.
    expect(await stored(w, board.id)).toMatchObject({ usage: { [JAN]: 180 }, meteredAt: w.clock.now(), planOrdinal: 1, usageLimited: false });
    expect(await usageOf(w, w.a)).toEqual({ usedSeconds: 180, meetingsUsed: 1, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' });
    expect(await accountSeconds(w, w.a)).toBe(180);
    expect(await systemSeconds(w)).toBe(180);
    // Per meeting too: how much of the meeting is in each total.
    expect(await spaceOf(w, w.a).counter(`usage:${JAN}:m:${board.id}`)).toBe(180);
    expect(await w.config.counter(`usage:${JAN}:m:${board.id}`)).toBe(180);
  });

  it('keeps the counters of a month for 400 days, and no longer', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    const counted = () => Promise.all([accountSeconds(w, w.a), systemSeconds(w), spaceOf(w, w.a).counter(`usage:${JAN}:m:${board.id}`), w.config.counter(`usage:${JAN}:m:${board.id}`)]);
    const meetings = () => spaceOf(w, w.a).counter(`usage:${JAN}:meetings`);
    // The meeting was counted when it was created, its time 60 seconds later.
    await say(w, w.a, 60);
    w.clock.advance(TTL - 61);
    expect([await meetings(), await counted()]).toEqual([1, [60, 60, 60, 60]]);
    w.clock.advance(1);
    expect([await meetings(), await counted()]).toEqual([0, [60, 60, 60, 60]]);
    w.clock.advance(59);
    expect(await counted()).toEqual([60, 60, 60, 60]);
    w.clock.advance(1);
    expect(await counted()).toEqual([0, 0, 0, 0]);
  });

  it('counts nothing for a meeting nobody speaks in, however long it stays open, and at most one gap for the first words after a silence', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    for (let minute = 0; minute < 25; minute += 1) {
      w.clock.advance(60);
      await pump(w);
    }
    expect(calls(w)).toBe(0);
    expect(await stored(w, board.id)).toMatchObject({ usage: {}, meteredAt: '', status: 'live' });
    expect(await accountSeconds(w, w.a)).toBe(0);
    // 25 minutes of silence, then somebody speaks: 5 minutes are counted, not 25.
    await say(w, w.a, 10);
    expect(await stored(w, board.id)).toMatchObject({ usage: { [JAN]: 300 } });
    // ... and from then on the time between the calls, up to exactly the gap.
    await say(w, w.a, 299);
    await say(w, w.a, 300);
    await say(w, w.a, 301);
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 300 + 299 + 300 + 300 });
    expect(await accountSeconds(w, w.a)).toBe(1199);
  });

  it('counts up to one poll interval plus one wait where a deployment is tuned to call the model less often than every five minutes', async () => {
    const w = await one({ pollIntervalSeconds: 600, summarize: { minChars: 600, maxWaitSeconds: 61 } });
    const board = await begin(w, w.a);
    await say(w, w.a, 660);
    await say(w, w.a, 662);
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 660 + 661 });
  });

  it('counts a call of the summarizer that failed like one that was stored (a failure that somebody induces is not free), and the next one from there', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    w.summarizer.enqueue(new Error('model down'));
    await say(w, w.a, 60);
    expect(calls(w)).toBe(1);
    expect(await stored(w, board.id)).toMatchObject({ usage: { [JAN]: 60 }, meteredAt: w.clock.now(), summarizeFailures: 1 });
    // (The retry waits out its backoff of two minutes; the tick that makes it adds the failed call's time to the totals first.)
    w.clock.advance(120);
    await pump(w);
    expect(calls(w)).toBe(2);
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 180 });
    expect(await accountSeconds(w, w.a)).toBe(180);
  });

  it('counts a failed call at most one gap, like any call, and nothing for a failure whose transcript somebody else digested meanwhile', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    w.clock.advance(3600);
    w.summarizer.enqueue(new Error('model down'));
    await say(w, w.a, 60);
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 300 });
    // The default org is not metered, whatever fails.
    const d = setup();
    d.notion.addMeetingBlock({ pageId: PAGE, blockId: BLOCK });
    const [own] = await d.app.sweep();
    d.summarizer.enqueue(new Error('model down'));
    d.notion.appendTranscript(BLOCK, SPEECH, 'Ann');
    d.clock.advance(60);
    await pump(d);
    expect(await d.meetings.getMeeting((own as { meetingId: string }).meetingId)).toMatchObject({ usage: {}, meteredAt: '', summarizeFailures: 1 });
  });

  it('meters every account by itself: what A uses is never in what B used', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    const PAGE_B = pageId(7);
    await begin(w, a);
    const ofB = await begin(w, b, blockId(2), PAGE_B);
    await say(w, a, 60);
    await say(w, a, 60);
    expect(await usageOf(w, a)).toMatchObject({ usedSeconds: 120, meetingsUsed: 1 });
    expect(await usageOf(w, b)).toMatchObject({ usedSeconds: 0, meetingsUsed: 1 });
    expect((await stored(w, ofB.id)).usage).toEqual({});
    await say(w, b, 30, blockId(2));
    expect(await usageOf(w, a)).toMatchObject({ usedSeconds: 120 });
    // (B's first words came 150 seconds after its board was made.)
    expect(await usageOf(w, b)).toMatchObject({ usedSeconds: 150 });
    expect(await systemSeconds(w)).toBe(270);
  });

  it('does not meter the default org at all: no count, no usage, no limit, whatever the counters say', async () => {
    const w = setup({ monthlyAiHoursCap: 1 });
    // The operator's cap is long reached (by accounts).
    await w.config.advance(`usage:${JAN}:m:accounts`, 0, 500 * HOUR, `usage:${JAN}:seconds`, TTL);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: BLOCK, title: 'Weekly sync' });
    const [created] = await w.app.sweep();
    const id = (created as { meetingId: string }).meetingId;
    for (let n = 0; n < 3; n += 1) {
      w.notion.appendTranscript(BLOCK, SPEECH);
      w.clock.advance(60);
      await pump(w);
    }
    expect(calls(w)).toBe(3);
    expect(await stored(w, id)).toMatchObject({ orgId: 'default', planOrdinal: 0, usage: {}, meteredAt: '', usageLimited: false });
    expect(await w.config.counter(`usage:${JAN}:meetings`)).toBe(0);
    expect(await systemSeconds(w)).toBe(500 * HOUR);
    expect(await w.config.counter(`usage:${JAN}:m:${id}`)).toBe(0);
    expect(errors(w)).toEqual([]);
  });
});

describe('the month is the calendar month in Tokyo', () => {
  it('counts what is used before midnight of the 1st in Tokyo in the old month and what follows in the new one', async () => {
    const w = await one();
    at(w, '2026-01-31T14:50:00.000Z');
    const a = await signIn(w, USER_A, TOKEN_A);
    const board = await begin(w, a);
    await say(w, a, 300);
    // 23:59:59 on 31 January in Tokyo ...
    await say(w, a, 299);
    expect(w.clock.now()).toBe('2026-01-31T14:59:59.000Z');
    expect(await usageOf(w, a)).toEqual({ usedSeconds: 599, meetingsUsed: 1, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' });
    // ... and 00:00:00 on 1 February.
    await say(w, a, 1);
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 599, [FEB]: 1 });
    expect(await usageOf(w, a)).toEqual({ usedSeconds: 1, meetingsUsed: 0, meetingsLimit: 5, periodEnd: '2026-02-28T15:00:00.000Z' });
    expect([await accountSeconds(w, a, JAN), await accountSeconds(w, a, FEB)]).toEqual([599, 1]);
    expect([await systemSeconds(w, JAN), await systemSeconds(w, FEB)]).toEqual([599, 1]);
  });

  it('starts every limit again with the new month: an account stopped in January goes on in February', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 10 * HOUR);
    at(w, '2026-01-31T14:58:00.000Z');
    const a = await signIn(w, USER_A, TOKEN_A);
    const board = await begin(w, a);
    await say(w, a, 60);
    expect(calls(w)).toBe(0);
    expect(await paused(w, board)).toBe('plan');
    w.fromNowOn();
    await say(w, a, 60);
    expect(w.clock.now()).toBe('2026-01-31T15:00:00.000Z');
    expect(calls(w)).toBe(1);
    expect(await paused(w, board)).toBe('');
    expect(await usageOf(w, a)).toEqual({ usedSeconds: 120, limitSeconds: 10 * HOUR, periodEnd: '2026-02-28T15:00:00.000Z' });
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([
      { level: 'info', message: expect.any(String), data: { meetingId: board.id, orgId: a.orgId } },
    ]);
  });

  it('counts a meeting as one of the month it was created in', async () => {
    const w = await one();
    at(w, '2026-01-31T14:59:59.000Z');
    const a = await signIn(w, USER_A, TOKEN_A);
    await begin(w, a);
    w.clock.advance(1);
    await begin(w, a, blockId(2));
    expect(await spaceOf(w, a).counter(`usage:${JAN}:meetings`)).toBe(1);
    expect(await spaceOf(w, a).counter(`usage:${FEB}:meetings`)).toBe(1);
  });
});

describe('the free plan: 5 meetings a month, 60 minutes of AI each', () => {
  it('lets the AI work on the first five meetings of the month; the sixth still gets its board and link, with the AI stopped from the start', async () => {
    const w = await one();
    // (The first four are over when the fifth begins: the fifth and the sixth are the 2 live boards the plan has at a time.)
    const boards = await beginEach(w, w.a, 1, 4);
    await endLive(w, w.a.orgId);
    boards.push(...(await beginEach(w, w.a, 5, 6)));
    expect((await Promise.all(boards.map((board) => stored(w, board.id)))).map((meeting) => [meeting.planOrdinal, meeting.usageLimited])).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, false],
      [6, true],
    ]);
    // The sixth has a board like the others, and its link is in the page.
    expect(w.a.notion.boardLinks.map((link) => link.blockId)).toEqual([1, 2, 3, 4, 5, 6].map(blockId));
    const sixth = boards[5] as Board;
    // Counting a meeting and stopping its AI are the system's doing: neither uses up what people may write per second.
    expect((await Promise.all(boards.map((board) => stored(w, board.id)))).map((meeting) => meeting.opWindowCount)).toEqual([0, 0, 0, 0, 0, 0]);
    const snapshot = await w.app.getSnapshot(sixth.id, sixth.key);
    expect(snapshot.meeting).toMatchObject({ status: 'live', aiPaused: 'plan', revision: 1 });
    expect(await paused(w, boards[4] as Board)).toBe('');
    // People speak in the fifth and the sixth: the AI works on the fifth only; the transcript of the sixth is stored all the same.
    w.a.notion.appendTranscript(blockId(5), SPEECH, 'Ann');
    w.a.notion.appendTranscript(blockId(6), SPEECH, 'Ann');
    w.clock.advance(60);
    await pump(w);
    expect(w.summarizer.inputs.map((input) => input.newSegments.length)).toEqual([1]);
    expect((await stored(w, (boards[4] as Board).id)).summarizedSeq).toBe(1);
    expect(await stored(w, sixth.id)).toMatchObject({ summarizedSeq: 0, lastSeq: 1, llmCalls: 0, usage: {} });
    expect((await w.app.getTranscript(sixth.id, sixth.key)).segments.map((segment) => segment.text)).toEqual([SPEECH]);
    // ... and people go on editing its board.
    const added = await w.app.applyOp(sixth.id, sixth.key, 'Ann', { op: 'add', kind: 'fact', text: '手で書いたメモ' });
    expect(added.outcome).toMatchObject({ ok: true });
    // The account is told 5 of 5, not 6 of 5.
    expect(await usageOf(w, w.a)).toMatchObject({ meetingsUsed: 5, meetingsLimit: 5 });
  });

  it('stops the AI for a meeting once it has worked on it for 60 minutes, and shows it on the board at once; the next meeting is not affected', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    for (let n = 0; n < 11; n += 1) await say(w, w.a, 300);
    await say(w, w.a, 299);
    // 59 minutes 59 seconds: not yet.
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 3599 });
    expect(await paused(w, board)).toBe('');
    w.fromNowOn();
    await say(w, w.a, 1);
    expect(calls(w)).toBe(13);
    expect(await stored(w, board.id)).toMatchObject({ usage: { [JAN]: 3600 }, usageLimited: true, status: 'live' });
    expect(await paused(w, board)).toBe('plan');
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([{ level: 'info', message: expect.any(String), data: { meetingId: board.id, orgId: w.a.orgId } }]);
    // From here on nothing is sent to the model for this meeting; what is said is still stored.
    await say(w, w.a, 60);
    await say(w, w.a, 60);
    expect(calls(w)).toBe(13);
    expect(await stored(w, board.id)).toMatchObject({ lastSeq: 15, summarizedSeq: 13, usage: { [JAN]: 3600 } });
    // A second meeting of the account has 60 minutes of its own.
    const second = await begin(w, w.a, blockId(2));
    await say(w, w.a, 60, blockId(2));
    expect(calls(w)).toBe(14);
    expect(await paused(w, second)).toBe('');
    expect(await usageOf(w, w.a)).toEqual({ usedSeconds: 3660, meetingsUsed: 2, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' });
  });

  it('has no monthly limit of time of its own, and an extra allowance means nothing to it', async () => {
    const w = await one();
    await plan(w, w.a, 'free', 3);
    await used(w, w.a, 500 * HOUR);
    await begin(w, w.a);
    await say(w, w.a, 60);
    expect(calls(w)).toBe(1);
    expect(await usageOf(w, w.a)).toEqual({ usedSeconds: 500 * HOUR + 60, meetingsUsed: 1, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' });
  });
});

describe('the paid plans: hours of AI a month', () => {
  it.each([
    ['personal', 10],
    ['team', 40],
    ['business', 150],
  ])('%s: the AI works until the account has used %i hours, and not a call longer', async (name, hours) => {
    const w = await one();
    await plan(w, w.a, name);
    await used(w, w.a, hours * HOUR - 1);
    const board = await begin(w, w.a);
    expect(await usageOf(w, w.a)).toEqual({ usedSeconds: hours * HOUR - 1, limitSeconds: hours * HOUR, warning: 'hours', periodEnd: '2026-01-31T15:00:00.000Z' });
    // One second is left: one more call is made (the time it takes is counted in full).
    await say(w, w.a, 60);
    expect(calls(w)).toBe(1);
    expect(await paused(w, board)).toBe('plan');
    expect((await usageOf(w, w.a)).usedSeconds).toBe(hours * HOUR + 59);
    await say(w, w.a, 60);
    expect(calls(w)).toBe(1);
  });

  it('stops exactly at the limit: an account that has used all its hours gets no call', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 10 * HOUR);
    const board = await begin(w, w.a);
    expect(await paused(w, board)).toBe('plan');
    await say(w, w.a, 60);
    expect(calls(w)).toBe(0);
    expect((await stored(w, board.id)).llmCalls).toBe(0);
  });

  it('stops every meeting of the account, each at its next call, and no meeting of another account', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await plan(w, a, 'personal');
    await plan(w, b, 'personal');
    await used(w, a, 10 * HOUR - 30);
    const first = await begin(w, a, blockId(1));
    const second = await begin(w, a, blockId(2));
    const ofB = await begin(w, b, blockId(3), pageId(7));
    // The first meeting uses the last 30 seconds, and more.
    await say(w, a, 60, blockId(1));
    expect([await paused(w, first), await paused(w, second), await paused(w, ofB)]).toEqual(['plan', '', '']);
    // The second meeting learns of it when it would call the model, and does not.
    a.notion.appendTranscript(blockId(2), SPEECH, 'Ann');
    b.notion.appendTranscript(blockId(3), SPEECH, 'Bob');
    w.clock.advance(60);
    await pump(w);
    expect([await paused(w, first), await paused(w, second), await paused(w, ofB)]).toEqual(['plan', 'plan', '']);
    expect(w.summarizer.inputs.map((input) => input.newSegments[0]?.speaker)).toEqual(['Ann', 'Bob']);
    expect((await stored(w, second.id)).llmCalls).toBe(0);
    expect(await usageOf(w, b)).toEqual({ usedSeconds: 120, limitSeconds: 10 * HOUR, periodEnd: '2026-01-31T15:00:00.000Z' });
  });

  it('adds the extra hours an operator gave the account to its limit, every month', async () => {
    const w = await one();
    await plan(w, w.a, 'personal', 2);
    await used(w, w.a, 12 * HOUR - 1);
    expect(await usageOf(w, w.a)).toMatchObject({ limitSeconds: 12 * HOUR });
    const board = await begin(w, w.a);
    await say(w, w.a, 60);
    expect(calls(w)).toBe(1);
    expect(await paused(w, board)).toBe('plan');
    // Setting the plan again without an allowance removes it.
    await plan(w, w.a, 'personal');
    expect(await usageOf(w, w.a)).toMatchObject({ limitSeconds: 10 * HOUR });
    // February: 12 hours again.
    await plan(w, w.a, 'personal', 2);
    at(w, '2026-01-31T15:00:00.000Z');
    const a = await signIn(w, USER_A, TOKEN_A);
    await used(w, a, 12 * HOUR, FEB);
    const later = await begin(w, a, blockId(2));
    expect(await paused(w, later)).toBe('plan');
    expect(await usageOf(w, a)).toEqual({ usedSeconds: 12 * HOUR, limitSeconds: 12 * HOUR, periodEnd: '2026-02-28T15:00:00.000Z' });
  });

  it('has no limit of meetings and none of time per meeting', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    const boards = await beginEach(w, w.a, 1, 6);
    expect(await paused(w, boards[5] as Board)).toBe('');
    for (let n = 0; n < 13; n += 1) await say(w, w.a, 300, blockId(1));
    expect(calls(w)).toBe(13);
    expect((await stored(w, (boards[0] as Board).id)).usage).toEqual({ [JAN]: 3900 });
    expect(await paused(w, boards[0] as Board)).toBe('');
  });
});

describe('a meeting whose AI the plan stopped keeps no chain of ticks going (security review, M5)', () => {
  /** The sixth meeting of the month on the free plan: its AI is stopped from the start. Its first tick ran. */
  async function stopped() {
    const w = await one();
    await beginEach(w, w.a, 1, 5);
    await endLive(w, w.a.orgId);
    await pump(w);
    const board = await begin(w, w.a, blockId(6));
    expect(w.scheduler.ticks).toEqual([{ meetingId: board.id, delaySeconds: 0, seq: 0 }]);
    await pump(w);
    return { ...w, board };
  }
  const repairs = (w: World) => w.log.entries.filter((entry) => entry.message.includes('sending its tick again'));

  it('its tick asks for no next one; the sweep sends it one about every 5 minutes, and that is how what is said is still stored', async () => {
    const w = await stopped();
    // The first tick posted the link and asked for no successor.
    expect(w.a.notion.boardLinks.map((link) => link.blockId)).toContain(blockId(6));
    expect(w.scheduler.ticks).toEqual([]);
    w.a.notion.appendTranscript(blockId(6), SPEECH, 'Ann');
    w.clock.advance(314);
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([]);
    w.clock.advance(1);
    w.fromNowOn();
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([{ meetingId: w.board.id, delaySeconds: 0, seq: 0 }]);
    // (Nothing is wrong with this chain: the repair says so, and is no warning.)
    expect(repairs(w)).toEqual([{ level: 'info', message: 'meeting without AI: sending its tick again', data: { meetingId: w.board.id, orgId: w.a.orgId, seq: 0 } }]);
    await pump(w);
    expect(w.scheduler.ticks).toEqual([]);
    expect([calls(w), (await w.app.getTranscript(w.board.id, w.board.key)).segments.map((segment) => segment.text)]).toEqual([0, [SPEECH]]);
  });

  it("ends when its recording ended, and its results are written into the page: the sweep's tick sees to it", async () => {
    const w = await stopped();
    w.a.notion.appendTranscript(blockId(6), SPEECH, 'Ann');
    w.a.notion.updateBlock(blockId(6), { state: 'ended' });
    // The first of the sweep's ticks finds the recording ended, the second (the settling time is long over) ends the meeting;
    // from there the chain runs by itself until the results are in the page.
    for (let n = 0; n < 2; n += 1) {
      w.clock.advance(315);
      await w.app.sweep();
      await pump(w);
    }
    expect((await stored(w, w.board.id)).status).toBe('ended');
    for (let n = 0; n < 3; n += 1) {
      w.clock.advance(60);
      await pump(w);
    }
    expect(await stored(w, w.board.id)).toMatchObject({ status: 'ended', usageLimited: true, llmCalls: 0, resultsPendingSince: '' });
    expect(w.a.notion.pageBlocks(PAGE).some((entry) => (entry.block as { text: string }).text === RESULTS_STOPPED)).toBe(true);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it("a meeting that reaches its limit while it is live stops its chain with the tick that found out; one whose limit is lifted has its chain again from the sweep's next tick", async () => {
    const w = await one();
    const board = await begin(w, w.a);
    for (let n = 0; n < 11; n += 1) await say(w, w.a, 300);
    expect(w.scheduler.ticks).toHaveLength(1);
    await say(w, w.a, 300);
    expect(await stored(w, board.id)).toMatchObject({ usage: { [JAN]: 3600 }, usageLimited: true, status: 'live' });
    expect(w.scheduler.ticks).toEqual([]);
    // A paid plan from now on: the sweep's tick finds the AI allowed again, calls it, and the chain goes on.
    await plan(w, w.a, 'personal');
    w.a.notion.appendTranscript(BLOCK, SPEECH, 'Ann');
    w.clock.advance(315);
    w.fromNowOn();
    await w.app.sweep();
    expect(repairs(w).map((entry) => entry.level)).toEqual(['info']);
    await pump(w);
    expect(calls(w)).toBe(13);
    expect(w.scheduler.ticks).toEqual([{ meetingId: board.id, delaySeconds: 15, seq: expect.any(Number) }]);
  });

  it('the repair of a chain that should be running is still a warning', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    w.scheduler.drain();
    w.clock.advance(315);
    w.fromNowOn();
    await w.app.sweep();
    expect(repairs(w)).toEqual([{ level: 'warn', message: 'tick chain silent, sending its tick again', data: { meetingId: board.id, orgId: w.a.orgId, seq: 0 } }]);
  });
});

describe('a change of plan takes effect with the next call', () => {
  it('lets the AI go on for a meeting that was stopped, and stops it again when the plan is taken back', async () => {
    const w = await one();
    const boards = await beginEach(w, w.a, 1, 6);
    const sixth = boards[5] as Board;
    await say(w, w.a, 60, blockId(6));
    expect(calls(w)).toBe(0);
    await plan(w, w.a, 'team');
    expect((await w.app.me(w.a.read)).account).toMatchObject({ plan: 'team', usage: { usedSeconds: 0, limitSeconds: 40 * HOUR, periodEnd: '2026-01-31T15:00:00.000Z' } });
    // Nothing happens to the board until the model would be called: then it is, with all that was said meanwhile.
    expect(await paused(w, sixth)).toBe('plan');
    await say(w, w.a, 60, blockId(6));
    expect(calls(w)).toBe(1);
    expect(w.summarizer.inputs[0]?.newSegments).toHaveLength(2);
    expect(await paused(w, sixth)).toBe('');
    await plan(w, w.a, 'free');
    await say(w, w.a, 60, blockId(6));
    expect(calls(w)).toBe(1);
    expect(await paused(w, sixth)).toBe('plan');
  });
});

describe('at the limit, the meeting itself goes on', () => {
  async function limited() {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 10 * HOUR);
    const board = await begin(w, w.a);
    return { ...w, board };
  }

  it('tells everybody on the board when the AI stops, in the patch that the stop is stored with', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 10 * HOUR - 1);
    const board = await begin(w, w.a);
    await w.app.wsMessage('c1', JSON.stringify({ type: 'auth', meetingId: board.id, key: board.key, name: 'Ann' }));
    w.broadcaster.sent.length = 0;
    await say(w, w.a, 60);
    const patches = w.broadcaster.sent.filter((entry) => entry.message.type === 'patch').map((entry) => (entry.message as { meeting?: { aiPaused: string } }).meeting?.aiPaused);
    expect(patches.at(-1)).toBe('plan');
    expect(patches.filter((value) => value === 'plan')).toHaveLength(1);
  });

  it('ends like any meeting, without a last call to the model, and its results in the Notion page say once why the AI stopped', async () => {
    const w = await limited();
    w.a.notion.appendTranscript(BLOCK, SPEECH, 'Ann');
    w.clock.advance(60);
    await pump(w);
    await w.app.applyOp(w.board.id, w.board.key, 'Ann', { op: 'add', kind: 'fact', text: '手で書いたメモ' });
    await w.app.endMeeting(w.board.id, w.board.key);
    await pump(w);
    await pump(w);
    expect(calls(w)).toBe(0);
    expect(await stored(w, w.board.id)).toMatchObject({ status: 'ended', usageLimited: true, llmCalls: 0, resultsPendingSince: '' });
    expect((await w.app.getSnapshot(w.board.id, w.board.key)).meeting).toMatchObject({ status: 'ended', aiPaused: 'plan' });
    // ONE line, right under the heading, whose last words lead to the plans (through the address that counts the visit).
    const blocks = w.a.notion.pageBlocks(PAGE).map((entry) => entry.block);
    expect(blocks[1]).toEqual({ type: 'paragraph', text: RESULTS_STOPPED, link: { text: 'プランを見る', url: `${SITE}/api/go/plans?from=notion` } });
    expect(blocks.filter((block) => block.text.includes('止まりました') || 'link' in block)).toHaveLength(1);
  });

  it('makes the closing call of a meeting that is not at a limit, and none for one whose whole transcript was digested before it was stopped', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    const board = await begin(w, w.a);
    await say(w, w.a, 60);
    await w.app.endMeeting(board.id, board.key);
    await pump(w);
    expect(w.summarizer.inputs.map((input) => [input.final, input.newSegments.length])).toEqual([
      [false, 1],
      [true, 0],
    ]);
    expect(w.a.notion.pageBlocks(PAGE).some((entry) => (entry.block as { text: string }).text.includes('止まりました'))).toBe(false);
    // The same, but the account reaches its limit after everything said was digested.
    const second = await begin(w, w.a, blockId(2));
    await say(w, w.a, 60, blockId(2));
    await used(w, w.a, 10 * HOUR);
    await w.app.endMeeting(second.id, second.key);
    await pump(w);
    expect(calls(w)).toBe(3);
    expect(await stored(w, second.id)).toMatchObject({ status: 'ended', usageLimited: true });
  });

  it('has no notice on a board whose AI stopped for the budget of the meeting alone, and the plan notice when both are reached', async () => {
    const w = await one({ maxLlmCallsPerMeeting: 1 });
    await plan(w, w.a, 'personal');
    const board = await begin(w, w.a);
    await say(w, w.a, 60);
    expect(await paused(w, board)).toBe('budget');
    await used(w, w.a, 10 * HOUR);
    // (Out of budget, the meeting asks for no call, and so does not look at the plan either.)
    await say(w, w.a, 60);
    expect(await paused(w, board)).toBe('budget');
    const other = await begin(w, w.a, blockId(2));
    expect(await paused(w, other)).toBe('plan');
  });
});

describe("the operator's pool of AI time for the free plan", () => {
  it('is off by default: no total, however large, stops an account that is within its plan', async () => {
    const w = await one();
    await w.config.advance(`usage:${JAN}:m:others`, 0, 1_000_000 * HOUR, `usage:${JAN}:seconds`, TTL);
    const board = await begin(w, w.a);
    await say(w, w.a, 60);
    expect(calls(w)).toBe(1);
    expect(await paused(w, board)).toBe('');
    expect(errors(w)).toEqual([]);
  });

  it('stops the AI for every account on the free plan once they reach it together, and says so in ONE error line per month that names no customer', async () => {
    const w = setup({ monthlyAiHoursCap: 2 });
    at(w, '2026-01-31T14:00:00.000Z');
    const { a, b } = await twoPeople(w);
    await w.config.advance(`usage:${JAN}:m:others`, 0, 2 * HOUR - 1, `usage:${JAN}:seconds`, TTL);
    const ofA = await begin(w, a, blockId(1));
    const ofB = await begin(w, b, blockId(2), pageId(7));
    expect([await paused(w, ofA), await paused(w, ofB)]).toEqual(['', '']);
    // One second is left in the pool: A's call is made, and reaches it.
    await say(w, a, 60, blockId(1));
    expect(calls(w)).toBe(1);
    expect(await systemSeconds(w)).toBe(2 * HOUR + 59);
    expect(await paused(w, ofA)).toBe('plan');
    await say(w, b, 60, blockId(2));
    await say(w, a, 60, blockId(1));
    expect(calls(w)).toBe(1);
    expect(await paused(w, ofB)).toBe('plan');
    expect(errors(w)).toEqual([{ level: 'error', message: expect.any(String), data: { period: JAN, capHours: 2 } }]);
    // A new month: everybody goes on (A and B each get the call they were refused); and the pool is announced again when it is used up again.
    at(w, '2026-01-31T15:00:00.000Z');
    await nudge(w);
    await pump(w);
    expect(calls(w)).toBe(3);
    expect([await paused(w, ofA), await paused(w, ofB)]).toEqual(['', '']);
    await w.config.advance(`usage:${FEB}:m:others`, 0, 2 * HOUR, `usage:${FEB}:seconds`, TTL);
    await say(w, a, 60, blockId(1));
    expect(calls(w)).toBe(3);
    expect(errors(w).map((entry) => entry.data)).toEqual([
      { period: JAN, capHours: 2 },
      { period: FEB, capHours: 2 },
    ]);
    // What remembers that a month was announced is a row of the system per month, and nothing else.
    expect((await w.config.list('usage-cap-logged:')).map((entry) => entry.key)).toEqual([`usage-cap-logged:${JAN}`, `usage-cap-logged:${FEB}`]);
  });

  it('never stops a paid plan, and nothing a paid plan uses counts toward it: free accounts cannot switch the AI off for paying ones', async () => {
    const w = setup({ monthlyAiHoursCap: 1 });
    const { a, b } = await twoPeople(w);
    await plan(w, a, 'personal');
    // The free accounts used the pool up.
    await w.config.advance(`usage:${JAN}:m:others`, 0, HOUR, `usage:${JAN}:seconds`, TTL);
    const ofA = await begin(w, a, blockId(1));
    const ofB = await begin(w, b, blockId(2), pageId(7));
    expect([await paused(w, ofA), await paused(w, ofB)]).toEqual(['', 'plan']);
    await say(w, a, 60, blockId(1));
    await say(w, a, 60, blockId(1));
    expect(calls(w)).toBe(2);
    expect(await paused(w, ofA)).toBe('');
    expect(await accountSeconds(w, a)).toBe(120);
    // The paying account's time is its own: the pool does not hold it.
    expect(await systemSeconds(w)).toBe(HOUR);
    // Back on the free plan, the account is in the pool like everybody on it.
    await plan(w, a, 'free');
    await say(w, a, 60, blockId(1));
    expect(calls(w)).toBe(2);
    expect(await paused(w, ofA)).toBe('plan');
  });

  it('takes into the pool only what an account uses while it is on the free plan: what it used while it paid stays out when its plan is changed, in the middle of a meeting too', async () => {
    const w = await one({ monthlyAiHoursCap: 1 });
    await plan(w, w.a, 'personal');
    await begin(w, w.a);
    await say(w, w.a, 60);
    await say(w, w.a, 60);
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([120, 0]);
    await plan(w, w.a, 'free');
    await say(w, w.a, 60);
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([180, 60]);
    // And the other way round: what it used on the free plan stays in the pool, what follows is its own.
    await plan(w, w.a, 'personal');
    await say(w, w.a, 60);
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([240, 60]);
  });

  it('stops exactly at the pool, and not one second before', async () => {
    const w = await one({ monthlyAiHoursCap: 1 });
    await w.config.advance(`usage:${JAN}:m:others`, 0, HOUR, `usage:${JAN}:seconds`, TTL);
    const board = await begin(w, w.a);
    expect(await paused(w, board)).toBe('plan');
    expect(errors(w)).toHaveLength(1);
  });
});

describe('nothing is counted twice, nothing is lost', () => {
  it('counts a tick that is delivered twice once', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    w.a.notion.appendTranscript(BLOCK, SPEECH, 'Ann');
    w.clock.advance(60);
    const [tick] = w.scheduler.drain();
    await w.app.tick(board.id, (tick as { seq: number }).seq);
    await w.app.tick(board.id, (tick as { seq: number }).seq);
    await pump(w);
    expect(calls(w)).toBe(1);
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 60 });
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([60, 60]);
    expect(await spaceOf(w, w.a).counter(`usage:${JAN}:meetings`)).toBe(1);
  });

  it('counts the time once when two ticks digest the same transcript (the result of one is discarded)', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    w.a.notion.appendTranscript(BLOCK, SPEECH, 'Ann');
    w.clock.advance(60);
    const [tick] = w.scheduler.drain() as unknown as [{ seq: number }];
    w.summarizer.enqueue(async () => {
      // A second tick digests the same batch while this one waits for the model.
      await w.app.tick(board.id, tick.seq + 1);
      return { ops: [] };
    });
    await w.app.tick(board.id, tick.seq);
    expect(calls(w)).toBe(2);
    expect(await stored(w, board.id)).toMatchObject({ usage: { [JAN]: 60 }, summarizedSeq: 1 });
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([60, 60]);
  });

  it('adds what a tick stored but died before adding to the totals with the next tick, once', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    // The function dies right after the result (and its time) is stored on the meeting: nothing reaches the totals.
    const forOrg = w.config.forOrg.bind(w.config);
    let dead = true;
    w.config.forOrg = (orgId: string) => {
      const space = forOrg(orgId);
      if (dead) space.advance = () => Promise.reject(new Error('function died'));
      return space;
    };
    await say(w, w.a, 60);
    expect((await stored(w, board.id)).usage).toEqual({ [JAN]: 60 });
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([0, 0]);
    expect(errors(w).map((entry) => entry.data)).toEqual([{ meetingId: board.id, orgId: w.a.orgId, seq: expect.any(Number), error: 'Error' }]);
    dead = false;
    // The next tick has nothing to digest; it adds what the record says, and the ticks after it add nothing more.
    w.clock.advance(15);
    await pump(w);
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([60, 60]);
    await pump(w);
    await pump(w);
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([60, 60]);
    expect(calls(w)).toBe(1);
  });

  it('adds the time of meetings that finish a call at the same moment without losing any of it', async () => {
    const w = await one();
    await plan(w, w.a, 'team');
    for (let n = 1; n <= 4; n += 1) await begin(w, w.a, blockId(n));
    for (let round = 0; round < 3; round += 1) {
      for (let n = 1; n <= 4; n += 1) w.a.notion.appendTranscript(blockId(n), SPEECH, 'Ann');
      w.clock.advance(60);
      await Promise.all(w.scheduler.drain().map((tick) => w.app.tick(tick.meetingId, tick.seq)));
    }
    expect(calls(w)).toBe(12);
    // (A paid plan: all of it is the account's, none of it the pool's.)
    expect([await accountSeconds(w, w.a), await systemSeconds(w)]).toEqual([720, 0]);
    expect((await usageOf(w, w.a)).usedSeconds).toBe(720);
  });

  it('gives meetings that begin at the same moment different numbers', async () => {
    const w = await one();
    const hook = await connectionWebhook(w);
    const pages = [1, 2, 3, 4, 5, 6].map((n) => pageId(n));
    for (const [index, page] of pages.entries()) {
      await register(w, w.a, page);
      record(w.a.notion, page, blockId(index + 1));
    }
    await Promise.all(pages.map((page) => deliver(w, hook, page)));
    const meetings = (await w.meetings.listMeetings(w.a.orgId, 10)).meetings;
    expect(meetings.map((meeting) => meeting.planOrdinal).sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(meetings.filter((meeting) => meeting.usageLimited).map((meeting) => meeting.planOrdinal)).toEqual([6]);
  });

  it('tries again when another function moved the counter of the meeting meanwhile, and reports it when that goes on', async () => {
    const w = await one();
    const board = await begin(w, w.a);
    const forOrg = w.config.forOrg.bind(w.config);
    let lost = 0;
    let losing = 2;
    w.config.forOrg = (orgId: string) => {
      const space = forOrg(orgId);
      const advance = space.advance.bind(space);
      space.advance = async (...args) => {
        if (lost >= losing) return advance(...args);
        lost += 1;
        return false;
      };
      return space;
    };
    // Twice the step is lost, the third attempt gets through.
    await say(w, w.a, 60);
    expect(lost).toBe(2);
    expect(await accountSeconds(w, w.a)).toBe(60);
    expect(errors(w)).toEqual([]);
    // Three times lost: reported, and left to the next tick.
    lost = 0;
    losing = 3;
    await say(w, w.a, 60);
    expect(lost).toBe(3);
    expect(await accountSeconds(w, w.a)).toBe(60);
    expect(await systemSeconds(w)).toBe(120);
    expect(errors(w)).toEqual([{ level: 'error', message: expect.any(String), data: { meetingId: board.id, orgId: w.a.orgId, period: JAN } }]);
    w.clock.advance(15);
    await pump(w);
    expect(await accountSeconds(w, w.a)).toBe(120);
  });

  it('counts a meeting whose creation could not count it with its first tick, and never a second time', async () => {
    const w = await one();
    await register(w, w.a);
    record(w.a.notion);
    const forOrg = w.config.forOrg.bind(w.config);
    w.config.forOrg = (orgId: string) => {
      const space = forOrg(orgId);
      space.increment = () => Promise.reject(new Error('store down'));
      return space;
    };
    const [created] = await w.app.sweep();
    const id = (created as { meetingId: string }).meetingId;
    // The board exists, its link is posted, its ticks run.
    expect(await stored(w, id)).toMatchObject({ planOrdinal: 0, usageLimited: false });
    expect(w.a.notion.boardLinks).toHaveLength(1);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([{ level: 'warn', message: expect.any(String), data: { meetingId: id, orgId: w.a.orgId, error: 'Error' } }]);
    w.config.forOrg = forOrg;
    await pump(w);
    expect((await stored(w, id)).planOrdinal).toBe(1);
    w.clock.advance(15);
    await pump(w);
    await pump(w);
    expect((await stored(w, id)).planOrdinal).toBe(1);
    expect(await spaceOf(w, w.a).counter(`usage:${JAN}:meetings`)).toBe(1);
  });

  it('counts a sixth meeting that only its first tick could count as the sixth: stopped before any call', async () => {
    const w = await one();
    await beginEach(w, w.a, 1, 5);
    await endLive(w, w.a.orgId);
    record(w.a.notion, PAGE, blockId(6));
    const forOrg = w.config.forOrg.bind(w.config);
    w.config.forOrg = (orgId: string) => {
      const space = forOrg(orgId);
      space.increment = () => Promise.reject(new Error('store down'));
      return space;
    };
    const [created] = await w.app.sweep();
    w.config.forOrg = forOrg;
    w.a.notion.appendTranscript(blockId(6), SPEECH, 'Ann');
    w.clock.advance(60);
    await pump(w);
    expect(calls(w)).toBe(0);
    expect(await stored(w, (created as { meetingId: string }).meetingId)).toMatchObject({ planOrdinal: 6, usageLimited: true });
  });
});

describe('an account that is erased while a tick of its meeting is under way (third review, L4)', () => {
  const paidSeconds = (w: World): Promise<number> => w.config.counter(`usage:${JAN}:seconds.paid`);
  /** `action` runs once, right after the next result of a meeting is stored: between the commit and the counting. */
  function afterTheResultIsStored(w: World, action: () => Promise<unknown>): void {
    const commit = w.meetings.commit.bind(w.meetings);
    let pending = true;
    w.meetings.commit = async (...args) => {
      const done = await commit(...args);
      if (pending && done && Object.keys(args[0].usage).length > 0) {
        pending = false;
        await action();
      }
      return done;
    };
  }
  /** Everything system-wide that is counted for a meeting. */
  const partsOf = async (w: World, board: Board) => (await w.config.keys('usage:')).filter((key) => key.includes(board.id));

  it.each([
    ['and its meeting was removed by the sweep', true],
    ['and its meeting is still there', false],
  ])('adds nothing to the pool of the free plan for what an account that paid had used (%s), and leaves nothing behind', async (_what, swept) => {
    const w = await one();
    await plan(w, w.a, 'business');
    const board = await begin(w, w.a);
    await say(w, w.a, 240);
    expect([await systemSeconds(w), await paidSeconds(w)]).toEqual([0, 240]);
    afterTheResultIsStored(w, async () => {
      await deleteForGood(w, w.a);
      if (swept) await w.app.sweep();
    });
    await say(w, w.a, 120);
    expect((await w.meetings.getMeeting(board.id)) === undefined).toBe(swept);
    // The account is gone and its plan with it: what its tick still had to count is counted nowhere.
    expect([await systemSeconds(w), await paidSeconds(w)]).toEqual([0, 240]);
    expect(await accountSeconds(w, w.a)).toBe(240);
    expect((await partsOf(w, board)).length).toBe(swept ? 0 : 1);
    // Nothing of it stays once the sweep is done with the account.
    await w.app.sweep();
    await w.app.sweep();
    expect(await w.config.get(`purge:org:${w.a.orgId}`)).toBeUndefined();
    expect([await w.config.forOrg(w.a.orgId).keys(''), await partsOf(w, board)]).toEqual([[], []]);
    expect([await systemSeconds(w), await paidSeconds(w)]).toEqual([0, 240]);
  });

  it.each([
    ['before its plan is read (the plan that is read then is nobody\'s)', (w: World, orgId: string, go: () => Promise<unknown>) => justBefore(w, orgId, 'get', 'plan', go)],
    ['after its plan was read', (w: World, orgId: string, go: () => Promise<unknown>) => justBefore(w, undefined, 'get', `purge:org:${orgId}`, go)],
  ])('counts nothing when the account is erased in the very moment of the counting: right %s', async (_when, arm) => {
    const w = await one();
    await plan(w, w.a, 'business');
    await begin(w, w.a);
    await say(w, w.a, 240);
    afterTheResultIsStored(w, async () => arm(w, w.a.orgId, () => deleteForGood(w, w.a)));
    await say(w, w.a, 120);
    expect([await systemSeconds(w), await paidSeconds(w)]).toEqual([0, 240]);
  });
});

describe('setting the plan of an account (operators only)', () => {
  it('stores the plan and the allowance, says what it stored, and logs who was changed', async () => {
    const w = await one();
    w.fromNowOn();
    expect(await plan(w, w.a, 'team', 12)).toEqual({ account: { id: w.a.orgId, plan: 'team', extraHours: 12 } });
    expect(await spaceOf(w, w.a).get('plan')).toBe(JSON.stringify({ plan: 'team', extraSeconds: 12 * HOUR }));
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { orgId: w.a.orgId, plan: 'team', extraHours: 12 } }]);
    expect(await plan(w, w.a, 'business')).toEqual({ account: { id: w.a.orgId, plan: 'business', extraHours: 0 } });
    expect(await plan(w, w.a, 'free', 0)).toEqual({ account: { id: w.a.orgId, plan: 'free', extraHours: 0 } });
    expect(await plan(w, w.a, 'personal', 10_000)).toEqual({ account: { id: w.a.orgId, plan: 'personal', extraHours: 10_000 } });
  });

  it('needs the admin key: nobody else changes a plan, and a refusal stores nothing', async () => {
    const w = await one();
    for (const key of [undefined, '', 'wrong', w.a.session]) await expectAppError(w.app.setAccountPlan(key, w.a.orgId, { plan: 'business' }), 'unauthorized');
    // Without the key not even what is wrong with the request is said.
    await expectAppError(w.app.setAccountPlan(undefined, 'no org!', { plan: 'x' }), 'unauthorized');
    expect((await w.app.me(w.a.read)).account.plan).toBe('free');
    expect(await spaceOf(w, w.a).get('plan')).toBeUndefined();
  });

  it.each([
    ['an unknown plan', { plan: 'enterprise' }],
    ['no plan', {}],
    ['a plan that is not text', { plan: ['team'] }],
    ['a negative allowance', { plan: 'team', extraHours: -1 }],
    ['an allowance that is not a whole number', { plan: 'team', extraHours: 1.5 }],
    ['an allowance that is not a number', { plan: 'team', extraHours: '5' }],
    ['an allowance beyond the largest', { plan: 'team', extraHours: 10_001 }],
  ])('refuses %s as invalid, and stores nothing', async (_, input) => {
    const w = await one();
    await expectAppError(w.app.setAccountPlan(ADMIN, w.a.orgId, input), 'invalid');
    expect(await spaceOf(w, w.a).get('plan')).toBeUndefined();
  });

  it('refuses what is not an account: no org id, the default org (it has no plan), an account that does not exist', async () => {
    const w = await one();
    await expectAppError(w.app.setAccountPlan(ADMIN, 'no org!', { plan: 'team' }), 'invalid');
    await expectAppError(w.app.setAccountPlan(ADMIN, 'default', { plan: 'team' }), 'forbidden');
    await expectAppError(w.app.setAccountPlan(ADMIN, 'org_nobody', { plan: 'team' }), 'not_found');
    expect(await w.config.get('plan')).toBeUndefined();
    expect(await w.config.forOrg('org_nobody').get('plan')).toBeUndefined();
  });

  it('changes the plan of that account alone', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await plan(w, a, 'business', 5);
    expect((await w.app.me(a.read)).account).toMatchObject({ plan: 'business', usage: { limitSeconds: 155 * HOUR } });
    expect((await w.app.me(b.read)).account).toMatchObject({ plan: 'free', usage: { usedSeconds: 0, meetingsUsed: 0, meetingsLimit: 5 } });
  });
});

describe('deleting the account does not reset the month', () => {
  it('counts what the deleted account had used this month in the account the same person makes next, once', async () => {
    const w = await one();
    await begin(w, w.a, blockId(1));
    await begin(w, w.a, blockId(2));
    await say(w, w.a, 120, blockId(1));
    await plan(w, w.a, 'business');
    expect(await spaceOf(w, w.a).get('plan')).toBeDefined();
    await deleteForGood(w, w.a);
    // The plan goes with the account.
    expect(await spaceOf(w, w.a).get('plan')).toBeUndefined();
    expect(await w.config.get(`usage-carry:${USER_A}`)).toBe(JSON.stringify({ period: JAN, seconds: 120, meetings: 2 }));
    w.clock.advance(60);
    const again = await signIn(w, USER_A, 'ntn_A-AFTERWARDS');
    expect(again.orgId).not.toBe(w.a.orgId);
    // The new account is on the default plan again, and the month goes on where it was.
    expect((await w.app.me(again.read)).account).toMatchObject({ plan: 'free', usage: { usedSeconds: 120, meetingsUsed: 2, meetingsLimit: 5 } });
    expect(await w.config.get(`usage-carry:${USER_A}`)).toBeUndefined();
    // Signing in again adds nothing more, and nothing of it was added to the system's total a second time.
    const third = await signIn(w, USER_A, 'ntn_A-AFTERWARDS');
    expect(await usageOf(w, third)).toMatchObject({ usedSeconds: 120, meetingsUsed: 2 });
    expect(await systemSeconds(w)).toBe(120);
    // What was carried over is a part of each total of its own, next to the parts of the meetings.
    expect([await spaceOf(w, third).counter(`usage:${JAN}:m:carried.seconds`), await spaceOf(w, third).counter(`usage:${JAN}:m:carried.meetings`)]).toEqual([120, 2]);
    // The next meetings are the third, fourth and fifth of the month; the one after them is beyond the plan.
    const boards = await beginEach(w, third, 3, 6);
    expect((await Promise.all(boards.map((board) => stored(w, board.id)))).map((meeting) => [meeting.planOrdinal, meeting.usageLimited])).toEqual([
      [3, false],
      [4, false],
      [5, false],
      [6, true],
    ]);
  });

  it('remembers it for 40 days and for that month only, of nobody else, and nothing of an account that used nothing', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await begin(w, a);
    await deleteForGood(w, a);
    await deleteForGood(w, b);
    expect((await w.config.list('usage-carry:')).map((entry) => entry.key)).toEqual([`usage-carry:${USER_A}`]);
    // B makes a new account: nothing of A's is in it.
    expect(await usageOf(w, await signIn(w, USER_B, TOKEN_B))).toMatchObject({ usedSeconds: 0, meetingsUsed: 0 });
    // It is still there after 40 days less a second, and gone after that.
    w.clock.advance(40 * 24 * 3600 - 1);
    expect(await w.config.get(`usage-carry:${USER_A}`)).toBeDefined();
    w.clock.advance(1);
    expect(await w.config.get(`usage-carry:${USER_A}`)).toBeUndefined();
  });

  it('remembers time used this month by a meeting of the month before: seconds without a meeting are carried over, too', async () => {
    const w = await one();
    at(w, '2026-01-31T14:58:00.000Z');
    const a = await signIn(w, USER_A, TOKEN_A);
    await begin(w, a);
    // The first result is stored in February (Tokyo): the meeting is one of January, its time is February's.
    await say(w, a, 180);
    expect(await usageOf(w, a)).toMatchObject({ usedSeconds: 180, meetingsUsed: 0 });
    await deleteForGood(w, a);
    expect(await w.config.get(`usage-carry:${USER_A}`)).toBe(JSON.stringify({ period: FEB, seconds: 180, meetings: 0 }));
    const again = await signIn(w, USER_A, 'ntn_A-AFTERWARDS');
    expect(await usageOf(w, again)).toMatchObject({ usedSeconds: 180, meetingsUsed: 0 });
  });

  it('does not count what was used in an earlier month, and forgets it at the next sign-in', async () => {
    const w = await one();
    await begin(w, w.a);
    await say(w, w.a, 60);
    at(w, '2026-01-31T14:59:00.000Z');
    const a = await signIn(w, USER_A, TOKEN_A);
    await deleteForGood(w, a);
    w.clock.advance(60);
    const again = await signIn(w, USER_A, TOKEN_A);
    expect(await usageOf(w, again)).toEqual({ usedSeconds: 0, meetingsUsed: 0, meetingsLimit: 5, periodEnd: '2026-02-28T15:00:00.000Z' });
    expect(await accountSeconds(w, again, JAN)).toBe(0);
    expect(await w.config.get(`usage-carry:${USER_A}`)).toBeUndefined();
  });
});

describe('shortly before a limit, the board and the account say so; at the limit, the board says which limit', () => {
  const view = async (w: World, board: Board) => {
    const { stopCause, usageWarning, aiPaused } = (await w.app.getSnapshot(board.id, board.key)).meeting;
    return [aiPaused, stopCause, usageWarning];
  };
  const stoppedCounts = async (w: World) => (await w.app.funnel(ADMIN)).stopped;

  it('free: nothing on the first three boards, "one left" on the fourth, "the last one" on the fifth, and the stop (not a warning) on the sixth', async () => {
    const w = await one();
    const boards = await beginEach(w, w.a, 1, 3);
    await endLive(w, w.a.orgId);
    expect(await Promise.all(boards.map((board) => view(w, board)))).toEqual([['', '', ''], ['', '', ''], ['', '', '']]);
    expect((await usageOf(w, w.a)).warning).toBeUndefined();
    const fourth = await begin(w, w.a, blockId(4));
    expect(await view(w, fourth)).toEqual(['', '', 'one_left']);
    expect((await usageOf(w, w.a)).warning).toBe('one_left');
    // The board of an earlier meeting is not changed by it.
    expect(await view(w, boards[2] as Board)).toEqual(['', '', '']);
    const fifth = await begin(w, w.a, blockId(5));
    expect(await view(w, fifth)).toEqual(['', '', 'last_one']);
    expect((await usageOf(w, w.a)).warning).toBe('last_one');
    await endLive(w, w.a.orgId);
    const sixth = await begin(w, w.a, blockId(6));
    expect(await view(w, sixth)).toEqual(['plan', 'meetings', '']);
    expect((await usageOf(w, w.a)).warning).toBeUndefined();
    expect(await stored(w, sixth.id)).toMatchObject({ usageLimited: true, usageStop: 'meetings', usageWarning: '' });
    expect(await stoppedCounts(w)).toEqual({ meetings: 1, meeting_time: 0, month: 0, system: 0 });
  });

  it("free: the meeting that used its 60 minutes says that it is this meeting's limit, also when it is the last one of the month", async () => {
    const w = await one();
    await beginEach(w, w.a, 1, 4);
    await endLive(w, w.a.orgId);
    const board = await begin(w, w.a, blockId(5));
    for (let n = 0; n < 11; n += 1) await say(w, w.a, 300, blockId(5));
    expect(await view(w, board)).toEqual(['', '', 'last_one']);
    await say(w, w.a, 300, blockId(5));
    expect(await view(w, board)).toEqual(['plan', 'meeting_time', '']);
    expect(await stoppedCounts(w)).toEqual({ meetings: 0, meeting_time: 1, month: 0, system: 0 });
  });

  it('by the hour: the board is told when the account has used 80% of the month, in the patch that stores it, and once', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 8 * HOUR - 61);
    const board = await begin(w, w.a);
    expect(await view(w, board)).toEqual(['', '', '']);
    await w.app.wsMessage('c1', JSON.stringify({ type: 'auth', meetingId: board.id, key: board.key, name: 'Ann' }));
    w.broadcaster.sent.length = 0;
    // One minute more: 7 h 59 min 59 s, not yet. The call after it: 80%.
    await say(w, w.a, 60);
    expect(await view(w, board)).toEqual(['', '', '']);
    await say(w, w.a, 60);
    expect(await view(w, board)).toEqual(['', '', 'hours']);
    await say(w, w.a, 60);
    const told = w.broadcaster.sent.filter((entry) => entry.message.type === 'patch').map((entry) => (entry.message as { meeting?: { usageWarning: string } }).meeting?.usageWarning);
    expect(told.filter((value) => value === 'hours')).toHaveLength(told.filter((value) => value !== undefined).length);
    expect(told.indexOf('hours')).toBeGreaterThan(-1);
    expect((await usageOf(w, w.a)).warning).toBe('hours');
    // A warning stops nothing, is no stop, and is not counted as one.
    expect(calls(w)).toBe(3);
    expect(await stored(w, board.id)).toMatchObject({ usageLimited: false, usageStop: '', usageWarning: 'hours' });
    expect(await stoppedCounts(w)).toEqual({ meetings: 0, meeting_time: 0, month: 0, system: 0 });
    // More hours from the operator: far from the limit again, and the board is told so.
    await plan(w, w.a, 'personal', 10);
    await say(w, w.a, 60);
    expect(await view(w, board)).toEqual(['', '', '']);
  });

  it("by the hour: at the limit the board says it is the account's month, and the stop is counted once however long it lasts", async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 10 * HOUR - 1);
    const board = await begin(w, w.a);
    expect(await view(w, board)).toEqual(['', '', 'hours']);
    await say(w, w.a, 60);
    expect(await view(w, board)).toEqual(['plan', 'month', '']);
    await say(w, w.a, 60);
    await say(w, w.a, 60);
    expect(await stoppedCounts(w)).toEqual({ meetings: 0, meeting_time: 0, month: 1, system: 0 });
    // Lifted and reached again: a second stop.
    await plan(w, w.a, 'team');
    await say(w, w.a, 60);
    expect(await view(w, board)).toEqual(['', '', '']);
    await plan(w, w.a, 'personal');
    await say(w, w.a, 60);
    expect(await stoppedCounts(w)).toEqual({ meetings: 0, meeting_time: 0, month: 2, system: 0 });
  });

  it("the operator's pool: the board says that the free plan as a whole is used up, and the results in the page blame nobody and link nowhere", async () => {
    const w = setup({ monthlyAiHoursCap: 2 });
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.config.advance(`usage:${JAN}:m:others`, 0, 2 * HOUR, `usage:${JAN}:seconds`, TTL);
    const board = await begin(w, a);
    expect(await view(w, board)).toEqual(['plan', 'system', '']);
    expect(await stoppedCounts(w)).toEqual({ meetings: 0, meeting_time: 0, month: 0, system: 1 });
    await w.app.endMeeting(board.id, board.key);
    await pump(w);
    await pump(w);
    const blocks = a.notion.pageBlocks(PAGE).map((entry) => entry.block);
    expect(blocks[1]).toEqual({ type: 'paragraph', text: '無料プラン全体の利用が上限に達していたため、AI による整理は途中で止まりました。' });
    expect(blocks.some((block) => 'link' in block)).toBe(false);
  });

  it('a meeting that was stopped before the cause was recorded gets its cause with the next look, without being counted or logged as a new stop', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 10 * HOUR);
    const board = await begin(w, w.a);
    const meeting = await stored(w, board.id);
    await w.meetings.commit({ ...meeting, usageStop: '', writeCount: meeting.writeCount + 1 }, meeting.writeCount, []);
    w.fromNowOn();
    const before = await stoppedCounts(w);
    await say(w, w.a, 60);
    expect(await stored(w, board.id)).toMatchObject({ usageLimited: true, usageStop: 'month' });
    expect(await stoppedCounts(w)).toEqual(before);
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([]);
  });

  it('a meeting that was stopped before the cause was recorded goes on when its account has room again', async () => {
    const w = await one();
    await plan(w, w.a, 'personal');
    await used(w, w.a, 10 * HOUR);
    const board = await begin(w, w.a);
    const meeting = await stored(w, board.id);
    await w.meetings.commit({ ...meeting, usageStop: '', writeCount: meeting.writeCount + 1 }, meeting.writeCount, []);
    await plan(w, w.a, 'team');
    await say(w, w.a, 60);
    expect(await stored(w, board.id)).toMatchObject({ usageLimited: false, usageStop: '' });
    expect(await paused(w, board)).toBe('');
    // (Going on is not a stop: the counters of the month are the ones of the stop that was, and no other.)
    expect(await w.config.keys('funnel:')).toEqual([`funnel:${JAN}:stopped.month`]);
  });

  it('a look at the limits that finds nothing new writes nothing to the meeting: a result takes as many writes as for a meeting nobody meters', async () => {
    /** The writes one more minute of speech takes, once the meeting is under way. */
    const writes = async (w: World, id: string, speak: () => Promise<void>): Promise<number> => {
      await speak();
      const before = (await stored(w, id)).writeCount;
      await speak();
      return (await stored(w, id)).writeCount - before;
    };
    const metered = await one();
    const board = await begin(metered, metered.a);
    const plain = await one();
    record(plain.notion, PAGE, BLOCK);
    const [created] = await plain.app.detectPage(PAGE);
    const unmetered = await writes(plain, (created as { meetingId: string }).meetingId, () => say(plain, { notion: plain.notion } as Person, 60));
    expect(unmetered).toBeGreaterThan(0);
    expect(await writes(metered, board.id, () => say(metered, metered.a, 60))).toBe(unmetered);
  });

  it('the default org is told nothing of the kind', async () => {
    const w = await one();
    record(w.notion, PAGE, BLOCK);
    const [created] = await w.app.detectPage(PAGE);
    const meeting = await stored(w, (created as { meetingId: string }).meetingId);
    expect([meeting.usageLimited, meeting.usageStop, meeting.usageWarning]).toEqual([false, '', '']);
  });
});
