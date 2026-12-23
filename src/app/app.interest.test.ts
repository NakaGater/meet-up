/**
 * "Tell me when paid plans begin", through the app's public surface: the one e-mail address the service
 * keeps is the one a signed-in person typed in for this; it is kept encrypted in the token store of the
 * account, shown masked to its owner and whole to the operator alone, and goes with the person and with
 * the account. And the counters that say how many people came this way (no person in any of them).
 */
import { describe, expect, it } from 'vitest';
import { DELETION_SCHEDULED } from './accounts.js';
import { INTEREST_PAGE } from './config.js';
import { ADMIN, SITE, TOKEN_A, TOKEN_B, USER_A, USER_B, deleteForGood, expectAppError, joinAs, justBefore, keys, reading, setup, signIn, twoPeople, userIdOf, writing } from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';

const EMAIL = 'alice@example.com';
const JAN = '2026-01';
const T0 = '2026-01-01T00:00:00.000Z';

const interestOf = async (w: World, person: Person) => (await w.app.me(person.read)).planInterest;
const listed = async (w: World) => (await w.app.listPlanInterest(ADMIN)).interests;
const storedRow = (w: World, person: Person) => w.orgTokens.get(person.orgId, person.userId, 'plan-interest');
const funnel = async (w: World, month?: string) => w.app.funnel(ADMIN, month);
const everythingLogged = (w: World): string => JSON.stringify(w.log.entries);

describe('registering interest in the paid plans', () => {
  it('stores the address the person typed, with the plan they named and when; shows it masked to them, whole to the operator', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    expect('planInterest' in (await w.app.me(a.read))).toBe(false);
    expect(await listed(w)).toEqual([]);
    const answer = await w.app.setPlanInterest(a.write, { email: EMAIL, plan: 'team' });
    expect(answer).toEqual({ interest: { email: 'a***@example.com', plan: 'team', registeredAt: T0 } });
    expect(await interestOf(w, a)).toEqual(answer.interest);
    expect(await listed(w)).toEqual([{ accountId: a.orgId, plan: 'team', registeredAt: T0, email: EMAIL }]);
  });

  it('keeps it in the token store of the account (encrypted at rest there), bound to the person: nowhere else is the address', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    expect(JSON.parse((await storedRow(w, a)) as string)).toEqual({ email: EMAIL, plan: '', at: T0 });
    // System-wide there is only who to look up, and the account's own key space holds nothing of it.
    expect((await w.config.list('plan-interest:')).map(({ key, value }) => [key, value])).toEqual([[`plan-interest:${a.orgId}:${a.userId}`, T0]]);
    const everywhere = JSON.stringify([await w.config.list(''), await w.config.forOrg(a.orgId).list('')]);
    expect(everywhere).not.toContain('example.com');
    expect(everythingLogged(w)).not.toContain('example.com');
    expect(everythingLogged(w)).not.toContain('alice');
  });

  it('the plan is optional: one of the paid plans, or none', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    for (const plan of ['personal', 'team', 'business'] as const) expect((await w.app.setPlanInterest(a.write, { email: EMAIL, plan })).interest.plan).toBe(plan);
    for (const input of [{ email: EMAIL }, { email: EMAIL, plan: '' }, { email: EMAIL, plan: undefined }]) {
      const { interest } = await w.app.setPlanInterest(a.write, input);
      expect(interest).toStrictEqual({ email: 'a***@example.com', registeredAt: T0 });
      expect(await interestOf(w, a)).toStrictEqual({ email: 'a***@example.com', registeredAt: T0 });
    }
    expect(await listed(w)).toEqual([{ accountId: a.orgId, plan: '', registeredAt: T0, email: EMAIL }]);
  });

  it('refuses what is no address or no paid plan, and stores nothing of it', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    for (const email of [undefined, '', 'alice', 'alice@example', 'a b@example.com', 42, null, [EMAIL], `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`]) {
      await expectAppError(w.app.setPlanInterest(a.write, { email }), 'invalid');
    }
    for (const plan of ['free', 'enterprise', 'Team', 3, null, ['team']]) await expectAppError(w.app.setPlanInterest(a.write, { email: EMAIL, plan }), 'invalid');
    expect(await storedRow(w, a)).toBeUndefined();
    expect(await w.config.list('plan-interest:')).toEqual([]);
    expect(await funnel(w)).toMatchObject({ interest: { registered: 0, withdrawn: 0 } });
  });

  it('is one row per person: registering again replaces the address, the plan and the time', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setPlanInterest(a.write, { email: EMAIL, plan: 'team' });
    w.clock.advance(60);
    await w.app.setPlanInterest(a.write, { email: 'bob@mail.example.jp' });
    expect(await listed(w)).toEqual([{ accountId: a.orgId, plan: '', registeredAt: '2026-01-01T00:01:00.000Z', email: 'bob@mail.example.jp' }]);
    expect(await w.config.list('plan-interest:')).toHaveLength(1);
    // Counted as one person who registered, not two.
    expect((await funnel(w)).interest).toEqual({ registered: 1, withdrawn: 0 });
  });

  it("is each member's own: an owner and a member both register, and neither sees the other's", async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const b = await joinAs(w, a, USER_B, TOKEN_B);
    await w.app.setPlanInterest(b.write, { email: 'bob@example.org', plan: 'personal' });
    expect(await interestOf(w, a)).toBeUndefined();
    expect(await interestOf(w, b)).toEqual({ email: 'b***@example.org', plan: 'personal', registeredAt: T0 });
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    expect((await listed(w)).map((entry) => entry.email).sort()).toEqual([EMAIL, 'bob@example.org']);
    expect((await listed(w)).every((entry) => entry.accountId === a.orgId)).toBe(true);
  });

  it('needs a session, and a request sent by a page of this site', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await expectAppError(w.app.setPlanInterest(writing(undefined), { email: EMAIL }), 'unauthorized');
    await expectAppError(w.app.setPlanInterest(writing('no-session'), { email: EMAIL }), 'unauthorized');
    await expectAppError(w.app.setPlanInterest(a.read, { email: EMAIL }), 'forbidden');
    await expectAppError(w.app.setPlanInterest({ ...a.write, origin: 'https://evil.example' }, { email: EMAIL }), 'forbidden');
    await expectAppError(w.app.removePlanInterest(a.read), 'forbidden');
    await expectAppError(w.app.removePlanInterest(writing(undefined)), 'unauthorized');
    // Who is not signed in learns nothing from what they sent: the caller is looked at first.
    await expectAppError(w.app.setPlanInterest(writing(undefined), { email: 'no address' }), 'unauthorized');
    expect(await listed(w)).toEqual([]);
    const off = setup({}, { oauth: false });
    await expectAppError(off.app.setPlanInterest(writing('x'), { email: EMAIL }), 'not_found');
  });

  it('logs that it happened, for which account, and nothing of the address', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    w.fromNowOn();
    await w.app.setPlanInterest(a.write, { email: EMAIL, plan: 'team' });
    await w.app.removePlanInterest(a.write);
    expect(w.log.entries).toEqual([
      { level: 'info', message: expect.any(String), data: { orgId: a.orgId } },
      { level: 'info', message: expect.any(String), data: { orgId: a.orgId } },
    ]);
  });

  it('is taken back when the person was taken out of the account while it was stored', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const b = await joinAs(w, a, USER_B, TOKEN_B);
    // The owner removes B right before B's address is indexed: B's sessions are over, and nothing of B stays.
    justBefore(w, undefined, 'set', 'plan-interest:', () => w.app.removeMember(a.write, b.userId));
    await expectAppError(w.app.setPlanInterest(b.write, { email: 'bob@example.org' }), 'unauthorized');
    expect(await storedRow(w, b)).toBeUndefined();
    expect(await w.config.list('plan-interest:')).toEqual([]);
    expect(await listed(w)).toEqual([]);
    expect((await funnel(w)).interest).toEqual({ registered: 0, withdrawn: 0 });
  });
});

describe('withdrawing it', () => {
  it('removes the address at once, for the person and for the operator; again is fine', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    await w.app.removePlanInterest(a.write);
    expect(await interestOf(w, a)).toBeUndefined();
    expect(await storedRow(w, a)).toBeUndefined();
    expect(await w.config.list('plan-interest:')).toEqual([]);
    expect(await listed(w)).toEqual([]);
    await w.app.removePlanInterest(a.write);
    // One person registered and one withdrew: the second withdrawal withdrew nothing.
    expect((await funnel(w)).interest).toEqual({ registered: 1, withdrawn: 1 });
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    expect((await funnel(w)).interest).toEqual({ registered: 2, withdrawn: 1 });
  });

  it("withdraws only the caller's own", async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    await w.app.setPlanInterest(b.write, { email: 'bob@example.org' });
    await w.app.removePlanInterest(b.write);
    expect(await listed(w)).toEqual([{ accountId: a.orgId, plan: '', registeredAt: T0, email: EMAIL }]);
  });
});

describe('the address goes with the person and with the account', () => {
  async function team() {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const b = await joinAs(w, a, USER_B, TOKEN_B);
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    await w.app.setPlanInterest(b.write, { email: 'bob@example.org' });
    return { w, a, b };
  }
  const ofA = (a: Person) => [{ accountId: a.orgId, plan: '', registeredAt: T0, email: EMAIL }];

  it('a member who is removed: their address is gone, the others stay', async () => {
    const { w, a, b } = await team();
    await w.app.removeMember(a.write, b.userId);
    expect(await storedRow(w, b)).toBeUndefined();
    expect(await listed(w)).toEqual(ofA(a));
    expect((await w.config.list('plan-interest:')).map((entry) => entry.key)).toEqual([`plan-interest:${a.orgId}:${a.userId}`]);
  });

  it('a member who leaves: the same', async () => {
    const { w, a, b } = await team();
    await w.app.leave(b.write);
    expect(await storedRow(w, b)).toBeUndefined();
    expect(await listed(w)).toEqual(ofA(a));
  });

  it('an account whose deletion is scheduled: every address of it is gone at once, and none can be registered meanwhile', async () => {
    const { w, a, b } = await team();
    await w.app.deleteAccount(a.write);
    expect([await storedRow(w, a), await storedRow(w, b)]).toEqual([undefined, undefined]);
    expect(await listed(w)).toEqual([]);
    expect(await w.config.list('plan-interest:')).toEqual([]);
    const again = await signIn(w, USER_A, TOKEN_A);
    expect((await expectAppError(w.app.setPlanInterest(again.write, { email: EMAIL }), 'conflict')).message).toBe(DELETION_SCHEDULED);
    expect(await interestOf(w, again)).toBeUndefined();
  });

  it('an account that is erased: nothing of the address is left anywhere', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setPlanInterest(a.write, { email: EMAIL, plan: 'business' });
    await deleteForGood(w, a);
    await w.app.sweep();
    expect(await storedRow(w, a)).toBeUndefined();
    expect(await listed(w)).toEqual([]);
    expect(JSON.stringify([await w.config.list(''), await keys(w, a.orgId)])).not.toContain('plan-interest');
  });

  it('a row that lost its address some other way is not listed, and is cleared by the listing', async () => {
    const { w, a, b } = await team();
    await w.orgTokens.delete(b.orgId, b.userId, 'plan-interest');
    expect(await listed(w)).toEqual(ofA(a));
    expect((await w.config.list('plan-interest:')).map((entry) => entry.key)).toEqual([`plan-interest:${a.orgId}:${a.userId}`]);
  });
});

describe("the operator's list", () => {
  it('is for the admin key alone, and logs how many it returned: no address, no account', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    for (const key of [undefined, '', 'wrong', a.session]) await expectAppError(w.app.listPlanInterest(key), 'unauthorized');
    w.fromNowOn();
    await w.app.listPlanInterest(ADMIN);
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { count: 1 } }]);
  });

  it('comes a page at a time, in a fixed order, each address once', async () => {
    const w = setup();
    const org = (n: number): string => `org_${String(n).padStart(4, '0')}`;
    // (Rows of many accounts, as registering writes them.)
    for (let n = 1; n <= INTEREST_PAGE + 2; n += 1) {
      await w.orgTokens.put(org(n), userIdOf(n), 'plan-interest', JSON.stringify({ email: `p${n}@example.com`, plan: 'team', at: T0 }));
      await w.config.set(`plan-interest:${org(n)}:${userIdOf(n)}`, T0);
    }
    const first = await w.app.listPlanInterest(ADMIN);
    expect(first.interests).toHaveLength(INTEREST_PAGE);
    expect(first.interests[0]).toEqual({ accountId: org(1), plan: 'team', registeredAt: T0, email: 'p1@example.com' });
    expect(first.next).toBe(`${org(INTEREST_PAGE)}:${userIdOf(INTEREST_PAGE)}`);
    const second = await w.app.listPlanInterest(ADMIN, first.next);
    expect(second.interests.map((entry) => entry.email)).toEqual([`p${INTEREST_PAGE + 1}@example.com`, `p${INTEREST_PAGE + 2}@example.com`]);
    expect('next' in second).toBe(false);
    // Exactly a page: nothing follows it. (And a row that is gone does not count toward the page.)
    await w.orgTokens.delete(org(1), userIdOf(1), 'plan-interest');
    await w.orgTokens.delete(org(INTEREST_PAGE + 2), userIdOf(INTEREST_PAGE + 2), 'plan-interest');
    const exact = await w.app.listPlanInterest(ADMIN);
    expect([exact.interests.length, exact.interests[0]?.email, exact.interests.at(-1)?.email, 'next' in exact]).toEqual([INTEREST_PAGE, 'p2@example.com', `p${INTEREST_PAGE + 1}@example.com`, false]);
  });

  it('refuses a cursor it did not hand out', async () => {
    const w = setup();
    for (const cursor of ['', 'org_1', 'org_1:', ':u', 'a:b:c', 'org 1:u', '../x:y']) await expectAppError(w.app.listPlanInterest(ADMIN, cursor), 'invalid');
    expect(await w.app.listPlanInterest(ADMIN, 'org_1:u1')).toEqual({ interests: [] });
  });

  it('leaves out a row that cannot be read, and says so in the log without what it holds', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    await w.app.setPlanInterest(b.write, { email: 'bob@example.org' });
    const get = w.orgTokens.get.bind(w.orgTokens);
    w.orgTokens.get = async (orgId, userId, kind) => {
      if (orgId === b.orgId && kind === 'plan-interest') throw new Error('bob@example.org cannot be decrypted');
      return get(orgId, userId, kind);
    };
    w.fromNowOn();
    expect((await listed(w)).map((entry) => entry.email)).toEqual([EMAIL]);
    expect(w.log.entries).toEqual([
      { level: 'error', message: expect.any(String), data: { orgId: b.orgId } },
      { level: 'info', message: expect.any(String), data: { count: 1 } },
    ]);
    // The row stays: it is not the listing's to remove what it could not read.
    expect(await w.config.list('plan-interest:')).toHaveLength(2);
  });
});

describe('「プランを見る」: the one way to the plans, counted', () => {
  it('leads to the pricing section of the site, wherever from, and counts where from', async () => {
    const w = setup();
    expect(await w.app.openPlans('board')).toBe(`${SITE}/welcome.html#pricing`);
    expect(await w.app.openPlans('notion')).toBe(`${SITE}/welcome.html#pricing`);
    expect(await w.app.openPlans('notion')).toBe(`${SITE}/welcome.html#pricing`);
    expect(await w.app.openPlans('account')).toBe(`${SITE}/welcome.html#pricing`);
    expect((await funnel(w)).plansOpened).toEqual({ board: 1, notion: 2, account: 1 });
  });

  it("leads to the English page for exactly lang=en, counted like the others; any other word to the Japanese one", async () => {
    const w = setup();
    expect(await w.app.openPlans('board', 'en')).toBe(`${SITE}/welcome.en.html#pricing`);
    for (const lang of [undefined, '', 'ja', 'EN', 'en ', 'en-US', 'https://evil.example', ['en']]) expect(await w.app.openPlans('account', lang), String(lang)).toBe(`${SITE}/welcome.html#pricing`);
    expect((await funnel(w)).plansOpened).toMatchObject({ board: 1, account: 8 });
  });

  it('counts nothing and leads nowhere for any other origin', async () => {
    const w = setup();
    for (const from of [undefined, '', 'Board', 'email', 'board ', 'https://evil.example', '__proto__', 'toString']) await expectAppError(w.app.openPlans(from), 'invalid');
    expect((await funnel(w)).plansOpened).toEqual({ board: 0, notion: 0, account: 0 });
    expect(await w.config.keys('funnel:')).toEqual([]);
  });
});

describe('the funnel of a month', () => {
  it('is for the admin key alone', async () => {
    const w = setup();
    for (const key of [undefined, '', 'wrong']) await expectAppError(w.app.funnel(key), 'unauthorized');
  });

  it('is all zeros for a month in which nothing happened, and is the current month in Tokyo unless one is named', async () => {
    const w = setup();
    const empty = { stopped: { meetings: 0, meeting_time: 0, month: 0, system: 0 }, plansOpened: { board: 0, notion: 0, account: 0 }, interest: { registered: 0, withdrawn: 0 } };
    expect(await funnel(w)).toEqual({ month: JAN, ...empty });
    await w.app.openPlans('board');
    expect((await funnel(w)).plansOpened.board).toBe(1);
    expect(await funnel(w, JAN)).toEqual(await funnel(w));
    expect(await funnel(w, '2025-12')).toEqual({ month: '2025-12', ...empty });
    // 31 January, 15:00 UTC is 1 February in Tokyo.
    w.clock.advance((Date.parse('2026-01-31T15:00:00.000Z') - Date.parse(w.clock.now())) / 1000);
    expect(await funnel(w)).toEqual({ month: '2026-02', ...empty });
    await w.app.openPlans('account');
    expect([(await funnel(w)).plansOpened.account, (await funnel(w, JAN)).plansOpened]).toEqual([1, { board: 1, notion: 0, account: 0 }]);
  });

  it('refuses what names no month', async () => {
    const w = setup();
    for (const month of ['', '2026', '2026-1', '2026-13', '2026-00', '26-01', '2026-01-01', 'x2026-01', '2026-01x', ' 2026-01']) await expectAppError(w.app.funnel(ADMIN, month), 'invalid');
  });

  it('keeps its counters for 400 days, system-wide, with nothing of a person or an account in their names', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setPlanInterest(a.write, { email: EMAIL });
    await w.app.removePlanInterest(a.write);
    await w.app.openPlans('board');
    expect(await w.config.keys('funnel:')).toEqual([`funnel:${JAN}:interest.registered`, `funnel:${JAN}:interest.withdrawn`, `funnel:${JAN}:plans.board`]);
    w.clock.advance(400 * 24 * 3600 - 1);
    expect((await funnel(w, JAN)).plansOpened.board).toBe(1);
    w.clock.advance(1);
    expect((await funnel(w, JAN)).plansOpened.board).toBe(0);
  });
});
