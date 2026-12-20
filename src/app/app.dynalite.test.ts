/**
 * The account path on the REAL adapters (the DynamoDB adapter on dynalite, the token store on a stand-in
 * for KMS): the use cases of the application, from the first sign-in to the purge of the account. What the
 * in-memory fakes let through and the table would refuse shows here (security review, H1: no account
 * meeting could be created on DynamoDB, and no test said so).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoConfigStore, DynamoConnectionRepository, DynamoMeetingRepository } from '../adapters/dynamo.js';
import { startEngine, type TestEngine } from '../adapters/dynalite.test.helper.js';
import { FakeKms } from '../adapters/kms.test.helper.js';
import { KmsOrgTokenStore } from '../adapters/org-tokens.js';
import { ADMIN, BLOCK, PAGE, TOKEN_A, TOKEN_B, USER_A, USER_B, deleteForGood, joinAs, record, register, setup, signIn } from './accounts.test.helper.js';
import type { World } from './accounts.test.helper.js';

const KEY_ARN = 'arn:aws:kms:ap-northeast-1:111122223333:key/test';

let engine: TestEngine;
beforeAll(async () => {
  engine = await startEngine();
});
afterAll(async () => {
  await engine.close();
});

async function realWorld(): Promise<World> {
  const { doc, table } = await engine.newTable();
  return setup(
    {},
    {
      stores: (clock) => ({
        meetings: new DynamoMeetingRepository(doc, table, clock, 90 * 24 * 3600),
        connections: new DynamoConnectionRepository(doc, table, clock),
        config: new DynamoConfigStore(doc, table, clock),
        orgTokens: new KmsOrgTokenStore(doc, table, new FakeKms(KEY_ARN).client, KEY_ARN, clock),
      }),
    },
  );
}

/** Plays the tick queue until it is empty or `rounds` rounds were played. */
async function playTicks(w: World, rounds = 1): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    for (const { meetingId, seq } of w.scheduler.drain()) await w.app.tick(meetingId, seq);
  }
}

describe('the account path on the DynamoDB adapter', () => {
  it('signs in, registers a page, detects its meeting, meters a tick, removes a member, and purges the account', async () => {
    const w = await realWorld();
    const a = await signIn(w, USER_A, TOKEN_A);
    await register(w, a);
    expect((await w.app.listWatchedPages(a.read)).pages.map((page) => page.pageId)).toEqual([PAGE]);

    // Detection: the sweep reads the page with A's connection and creates the board of the account.
    record(a.notion);
    const created = await w.app.sweep();
    expect(created).toHaveLength(1);
    const { meetingId } = created[0] as { meetingId: string };
    expect(await w.meetings.findMeetingIdBySource(`org:${a.orgId}:notion:${BLOCK}`)).toBe(meetingId);
    expect((await w.app.listMyMeetings(a.read)).meetings.map((meeting) => meeting.id)).toEqual([meetingId]);
    expect(a.notion.boardLinks).toHaveLength(1);
    // ... once: the next sweep finds the block bound.
    expect(await w.app.sweep()).toEqual([]);

    // A tick digests transcript: the time is metered against the account.
    a.notion.appendTranscript(BLOCK, 'x'.repeat(700), 'Sam');
    w.clock.advance(120);
    await playTicks(w);
    expect((await w.meetings.getMeeting(meetingId))?.usage).toEqual({ '2026-01': 120 });
    expect((await w.app.me(a.read)).account.usage).toMatchObject({ usedSeconds: 120, meetingsUsed: 1 });

    // A member joins, and is removed again: sessions and tokens of that person are gone.
    const b = await joinAs(w, a, USER_B, TOKEN_B);
    expect(b.orgId).toBe(a.orgId);
    // Both ask to be told when paid plans begin: each address is a row of the token store, shown masked to its owner and whole to the operator.
    await w.app.setPlanInterest(a.write, { email: 'alice@example.com', plan: 'team' });
    await w.app.setPlanInterest(b.write, { email: 'bob@example.org' });
    expect((await w.app.me(a.read)).planInterest).toMatchObject({ email: 'a***@example.com', plan: 'team' });
    expect((await w.app.listPlanInterest(ADMIN)).interests.map((entry) => entry.email).sort()).toEqual(['alice@example.com', 'bob@example.org']);
    expect((await w.app.funnel(ADMIN)).interest).toEqual({ registered: 2, withdrawn: 0 });
    expect((await w.app.removeMember(a.write, b.userId)).members.map((member) => member.id)).toEqual([a.userId]);
    // ... and the address of the removed member went with them.
    expect(await w.orgTokens.get(a.orgId, b.userId, 'plan-interest')).toBeUndefined();
    expect((await w.app.listPlanInterest(ADMIN)).interests.map((entry) => entry.email)).toEqual(['alice@example.com']);
    await expect(w.app.me(b.read)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await w.orgTokens.get(a.orgId, b.userId, 'notion')).toBeUndefined();

    // Deletion: the account is erased, the sweep removes its meeting, and nothing of it is left.
    await deleteForGood(w, a);
    await w.app.sweep();
    await w.app.sweep();
    expect(await w.meetings.getMeeting(meetingId)).toBeUndefined();
    expect((await w.meetings.listMeetings(a.orgId, 10)).meetings).toEqual([]);
    expect(await w.meetings.listPendingDeletions()).toEqual([]);
    expect(await w.orgTokens.get(a.orgId, a.userId, 'notion')).toBeUndefined();
    expect(await w.orgTokens.get(a.orgId, a.userId, 'plan-interest')).toBeUndefined();
    expect(await w.app.listPlanInterest(ADMIN)).toEqual({ interests: [] });
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBeUndefined();
    expect(await w.config.forOrg(a.orgId).keys('')).toEqual([]);
    expect((await w.config.keys('')).filter((key) => key.includes(a.orgId) || key.includes(meetingId))).toEqual([]);
  });
});
