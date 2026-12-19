/**
 * Organisations, first stage, through the app's public surface: every meeting the app creates belongs to
 * the default org; what is kept per customer is kept in the key space of the meeting's org; a huddle is
 * known by its workspace, and the boards bound before that are still found; a log line that names a
 * meeting names its org.
 */
import { describe, expect, it } from 'vitest';
import { hashKey } from '../core/auth.js';
import { meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import { DEFAULT_ORG_ID } from '../core/org.js';
import type { SlackHuddleRef } from '../core/ports.js';
import type { Meeting } from '../core/types.js';
import { createMemoryWorld } from '../local/memory.js';
import { createApp } from './app.js';
import type { SlackEventResult } from './app.js';
import { defaultConfig } from './config.js';
import type { AppConfig } from './config.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';

const ADMIN = 'admin-secret-0123456789-0123456789';
const KEY = 'the-edit-key';
const PAGE = 'page-1';

function setup(overrides: Partial<AppConfig> = {}) {
  const world = createMemoryWorld();
  const config = defaultConfig({
    publicBaseUrl: 'https://board.example',
    adminKey: ADMIN,
    slackSigningSecret: world.slackSim.signingSecret,
    slackTeamId: world.slackSim.teamId,
    slackAppId: world.slackSim.appId,
    ...overrides,
  });
  return { ...world, appConfig: config, app: createApp(world, config) };
}
type World = ReturnType<typeof setup>;

/** Delivers the huddle's event as workspace `teamId` would have sent it, signed over exactly these bytes. */
function announce(w: World, ref: SlackHuddleRef, app = w.app, teamId = w.slackSim.teamId): Promise<SlackEventResult> {
  const body = JSON.stringify({ ...(w.slackSim.event(ref) as Record<string, unknown>), team_id: teamId });
  const headers = w.slackSim.sign(body);
  return app.handleSlackEvent(body, headers['x-slack-request-timestamp'], headers['x-slack-signature']);
}

const keyOf = (teamId: string, ref: SlackHuddleRef): string => `slack:${teamId}-${ref.channelId}-${ref.messageTs.replace('.', '-')}`;
/** The key a huddle's board was bound to before the workspace was part of it. */
const legacyKeyOf = (ref: SlackHuddleRef): string => `slack:${ref.channelId}-${ref.messageTs.replace('.', '-')}`;

/** A live meeting as a later stage would create it for another org, stored directly. */
async function storeMeeting(w: World, over: Partial<Meeting> = {}, sourceKey?: string): Promise<Meeting> {
  const now = w.clock.now();
  const meeting: Meeting = {
    ...fixtureMeeting,
    id: 'acme-m1',
    orgId: 'acme',
    connectionUserId: U,
    status: 'live',
    source: { type: 'push' },
    editKeyHash: hashKey(KEY),
    calloutBlockIds: [],
    revision: 0,
    writeCount: 0,
    summarizedSeq: 0,
    lastSeq: 0,
    itemCounter: 0,
    llmCalls: 0,
    summaryLocked: false,
    createdAt: now,
    updatedAt: now,
    lastTranscriptAt: now,
    endedAt: '',
    ...over,
  };
  expect(await w.meetings.createMeeting(meeting, sourceKey)).toBe(true);
  return meeting;
}

describe('every meeting the app creates belongs to the default org', () => {
  it('whether it comes from a Notion block, a Slack huddle, the admin or a push token', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly sync' });
    await w.app.detectPage(PAGE);
    await announce(w, w.slackSim.startHuddle());
    await w.app.createMeetingManually(ADMIN, { title: 'by hand' });
    const { token } = await w.app.createPushToken(ADMIN, 'ext');
    await w.app.createMeetingManually(token, { title: 'pushed' });
    const ids = await w.meetings.listLiveMeetingIds();
    expect(ids).toHaveLength(4);
    for (const id of ids) expect((await w.meetings.getMeeting(id))?.orgId).toBe(DEFAULT_ORG_ID);
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings.map((m) => m.id).sort()).toEqual([...ids].sort());
    expect(DEFAULT_ORG_ID).toBe('default');
  });

  it('keeps the org through everything that is later written to the meeting', async () => {
    const w = setup();
    const { meetingId, url } = await w.app.createMeetingManually(ADMIN, { title: 'by hand' });
    const key = url.slice(url.lastIndexOf('/') + 1);
    await w.app.ingestSegments(meetingId, key, [{ sourceId: 's1', speaker: 'Ann', text: 'hello' }]);
    await w.app.tick(meetingId, 0);
    await w.app.rotateKeys(meetingId, ADMIN);
    expect((await w.meetings.getMeeting(meetingId))?.orgId).toBe(DEFAULT_ORG_ID);
  });
});

describe('a huddle is known by its workspace', () => {
  it('binds the board of a huddle to workspace, channel and thread message', async () => {
    const w = setup();
    const ref = w.slackSim.startHuddle();
    await announce(w, ref);
    const id = await w.meetings.findMeetingIdBySource(keyOf('T0LOCAL', ref));
    expect(id).toBeDefined();
    expect(await w.meetings.findMeetingIdBySource(legacyKeyOf(ref))).toBeUndefined();
    expect((await w.meetings.getMeeting(id as string))?.source).toEqual({ type: 'slack', teamId: 'T0LOCAL', ...ref });
  });

  it('gives the same channel and timestamp in two workspaces two boards, each bound to its own key', async () => {
    const w = setup();
    // A second deployment on the same store, configured for another workspace.
    const other = createApp(w, { ...w.appConfig, slackTeamId: 'T0OTHER' });
    const ref = w.slackSim.startHuddle();
    expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(await announce(w, ref, other, 'T0OTHER')).toEqual({ result: 'huddle' });
    const [first, second] = [await w.meetings.findMeetingIdBySource(keyOf('T0LOCAL', ref)), await w.meetings.findMeetingIdBySource(keyOf('T0OTHER', ref))];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(2);
    expect((await w.meetings.getMeeting(second as string))?.source).toMatchObject({ teamId: 'T0OTHER' });
    // Deleting the one leaves the other bound, and does not keep the other workspace's huddle from being detected.
    await w.app.deleteMeeting(first as string, ADMIN);
    expect(await w.meetings.findMeetingIdBySource(keyOf('T0LOCAL', ref))).toBeUndefined();
    expect(await w.meetings.findMeetingIdBySource(keyOf('T0OTHER', ref))).toBe(second);
    expect(await w.config.list('deleted-source:')).toEqual([{ key: `deleted-source:${keyOf('T0LOCAL', ref)}`, value: expect.any(String) }]);
  });

  it('still finds the board a huddle got before the workspace was part of its key: no second board', async () => {
    const w = setup();
    const ref = w.slackSim.startHuddle();
    const old = await storeMeeting(w, { id: 'old-board', orgId: DEFAULT_ORG_ID, source: { type: 'slack', teamId: 'T0LOCAL', ...ref } }, legacyKeyOf(ref));
    expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(await w.meetings.listLiveMeetingIds()).toEqual([old.id]);
    expect(await w.meetings.findMeetingIdBySource(keyOf('T0LOCAL', ref))).toBeUndefined();
    expect(w.slackSim.replies).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('still honours the mark of a huddle board deleted before the workspace was part of its key', async () => {
    const w = setup();
    const ref = w.slackSim.startHuddle();
    await w.config.set(`deleted-source:${legacyKeyOf(ref)}`, w.clock.now(), 3600);
    expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.slackSim.replies).toEqual([]);
    // Once the mark has run out, the huddle gets its board, under the key of today.
    w.clock.advance(3600);
    expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(await w.meetings.findMeetingIdBySource(keyOf('T0LOCAL', ref))).toBeDefined();
  });

  it('deletes such an old board like any other, and remembers the huddle so that it is not detected again', async () => {
    const w = setup();
    const ref = w.slackSim.startHuddle();
    const old = await storeMeeting(w, { id: 'old-board', orgId: DEFAULT_ORG_ID, source: { type: 'slack', teamId: 'T0LOCAL', ...ref } }, legacyKeyOf(ref));
    await w.app.deleteMeeting(old.id, ADMIN);
    expect(await w.meetings.findMeetingIdBySource(legacyKeyOf(ref))).toBeUndefined();
    expect(await announce(w, ref)).toEqual({ result: 'huddle' });
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });
});

describe("what is kept for a meeting's source is kept in the key space of the meeting's org", () => {
  it('marks the deleted source of a meeting of another org in that org, where the default org neither sees nor heeds it', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly sync' });
    const m = await storeMeeting(w, { source: { type: 'notion', pageId: PAGE, blockId: 'blk' } });
    await w.app.deleteMeeting(m.id, ADMIN);
    // (The source key of a block of an org other than the default one names the org.)
    expect(await w.config.forOrg('acme').list('')).toEqual([{ key: 'deleted-source:org:acme:notion:blk', value: w.clock.now() }]);
    expect(await w.config.list('')).toEqual([]);
    expect(await w.config.forOrg('beta').list('')).toEqual([]);
    // Detection (which acts for the default org) is not held back by another org's mark.
    const created = await w.app.detectPage(PAGE);
    expect(created).toHaveLength(1);
    expect((await w.meetings.getMeeting(created[0]?.meetingId as string))?.orgId).toBe(DEFAULT_ORG_ID);
  });

  it('keeps the marks, the push tokens and the deliveries seen of the default org where they were kept before there were orgs', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly sync' });
    const [created] = await w.app.detectPage(PAGE);
    await w.app.deleteMeeting(created?.meetingId as string, ADMIN);
    const { id, token } = await w.app.createPushToken(ADMIN, 'ext');
    await w.app.createMeetingManually(token, {});
    await announce(w, w.slackSim.startHuddle());
    const keys = (await w.config.list('')).map((entry) => entry.key);
    expect(keys).toEqual(expect.arrayContaining(['deleted-source:notion:blk', `push:${id}`, `pushuse:${id}`]));
    expect(keys.filter((key) => key.startsWith('slk:'))).toHaveLength(1);
    expect(await w.config.forOrg(DEFAULT_ORG_ID).list('push:')).toEqual(await w.config.list('push:'));
    expect(await w.config.forOrg('acme').list('')).toEqual([]);
  });
});

describe('a log line that names a meeting names its org', () => {
  const named = (w: World) => w.log.entries.filter((entry) => entry.data !== undefined && 'meetingId' in entry.data);

  it('for a meeting of another org: through ticks that fail, history, rotation, deletion and the sweep that finishes it', async () => {
    const w = setup({ deleteRowsPerCall: 1, summarize: { ...defaultConfig().summarize, minChars: 1, maxWaitSeconds: 0 } });
    // The meeting's org reads its own Notion workspace, through its own connection.
    await w.app.storeConnection('acme', U, 'notion', 'ntn_acme-token');
    const notion = w.workspaces.notion('ntn_acme-token');
    notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    for (const text of ['budget-figure', 'hiring-plan', 'launch-date']) notion.appendTranscript('blk', text, 'Ann');
    const m = await storeMeeting(w, { source: { type: 'notion', pageId: PAGE, blockId: 'blk' } });
    // The summarizer fails on the transcript (error); then the source cannot be read any more (warn).
    w.summarizer.enqueue(new Error('model down'));
    await w.app.tick(m.id, 0);
    notion.fetchTranscript = async () => {
      throw new Error('unreadable');
    };
    await w.app.tick(m.id, 1);
    await w.app.clearHistory(m.id, KEY);
    await w.app.rotateKeys(m.id, ADMIN);
    await w.app.deleteMeeting(m.id, ADMIN);
    await w.app.sweep();
    const lines = named(w);
    expect(lines.map((entry) => entry.level)).toEqual(expect.arrayContaining(['warn', 'error', 'info']));
    expect(lines.map((entry) => entry.message)).toHaveLength(6);
    for (const entry of lines) expect(entry.data, entry.message).toMatchObject({ meetingId: m.id, orgId: 'acme' });
    // The sweep's line about the deletion it carried on is among them, though the meeting itself was gone by then.
    expect(lines.at(-1)?.data).toEqual({ meetingId: m.id, orgId: 'acme', done: expect.any(Boolean) });
    // And a log line says nothing else of the meeting: neither its key nor a word of its transcript.
    expect(JSON.stringify(w.log.entries)).not.toMatch(/the-edit-key|budget-figure|hiring-plan|launch-date|Ann|ntn_/);
  });

  it('for the meetings of the default org as well', async () => {
    const w = setup();
    const { meetingId } = await w.app.createMeetingManually(ADMIN, { title: 'by hand' });
    await w.app.rotateKeys(meetingId, ADMIN);
    await w.app.deleteMeeting(meetingId, ADMIN);
    expect(named(w).map((entry) => entry.data)).toEqual([
      { meetingId, orgId: 'default' },
      { meetingId, orgId: 'default' },
    ]);
  });
});
