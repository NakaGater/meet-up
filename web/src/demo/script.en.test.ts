// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { BoardEvent, BoardSnapshot } from '../../../src/core/types.js';
import { FakeTimers } from '../fakeBackend.kit.js';
import { DEMO_SCRIPT, type DemoStep } from './script.js';
import { DEMO_SCRIPT_EN } from './script.en.js';
import { createSession, type DemoHost } from './session.js';

const JAPANESE = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;

/** A step without its words: when it comes, what it does and to which cards. */
const beat = ({ wait, at, say, ai, confirm, presence, show, caption }: DemoStep): unknown => ({
  wait,
  at,
  says: say !== undefined,
  captioned: caption !== '',
  ops: ai?.ops.map((op) =>
    op.op === 'add'
      ? [op.op, op.kind, op.parentId ?? '', op.status ?? '', op.optionMode ?? '', (op.evidence ?? []).join(), Boolean(op.speaker), Boolean(op.owner), Boolean(op.due)]
      : op.op === 'update'
        ? [op.op, op.id, op.fields.status ?? '', op.fields.chosen ?? '', (op.evidence ?? []).join()]
        : [op.op],
  ),
  nextUp: ai?.nextUp === undefined ? 'none' : ai.nextUp !== '',
  confirm: confirm?.id ?? '',
  presence: presence?.selection ?? 'none',
  show: show ?? '',
});

async function play(lang: 'ja' | 'en') {
  const timers = new FakeTimers();
  const host: DemoHost = { timers, now: timers.now, lang, clipboard: { writeText: async () => {} }, prefersDark: () => false, isPhone: () => false };
  const session = createSession(host);
  session.player.finish();
  const get = async <T>(path: string): Promise<T> => (await (await session.env.fetch(`/api/meetings/demo${path}`, { method: 'GET', headers: {} })).json()) as T;
  const snapshot = await get<BoardSnapshot>('');
  const events = (await get<{ events: BoardEvent[] }>('/events?after=0')).events;
  return { session, ...snapshot, events };
}
const shape = ({ items }: Awaited<ReturnType<typeof play>>) => items.map(({ id, kind, parentId, status, optionMode, chosen }) => ({ id, kind, parentId, status, optionMode, chosen }));

describe('the English story of the demo', () => {
  it('has the same beats as the Japanese one: the same steps at the same times, doing the same to the same cards', () => {
    expect(DEMO_SCRIPT_EN.map(beat)).toEqual(DEMO_SCRIPT.map(beat));
  });
  it('ends on a board of the same shape, with every word in English', async () => {
    const [ja, en] = [await play('ja'), await play('en')];
    expect(shape(en)).toEqual(shape(ja));
    expect(en.meeting.title).toBe('Release review');
    expect(JSON.stringify([en.meeting, en.items, en.events, en.session.player.getState(), DEMO_SCRIPT_EN])).not.toMatch(JAPANESE);
    const cards = Object.fromEntries(en.items.map((item) => [item.id, item]));
    expect(cards.i2).toMatchObject({ status: 'decided', confirmedBy: 'Maya', chosen: ['i4'] });
    expect(cards.i9).toMatchObject({ kind: 'action_item', owner: 'Priya', due: 'Friday' });
    expect(cards.i11).toMatchObject({ status: 'tentative', confirmedBy: '' });
  });
  it('signs the visitor in as "You", with the board set to English', async () => {
    const { session } = await play('en');
    expect([session.env.storage.getItem('meetup.name'), session.env.storage.getItem('meetup.lang')]).toEqual(['You', 'en']);
  });
  it('cites only lines already said', () => {
    let said = 0;
    for (const step of DEMO_SCRIPT_EN) {
      if (step.say) said += 1;
      const cited = (step.ai?.ops ?? []).flatMap((op) => ('evidence' in op ? (op.evidence ?? []) : [])).map((id) => Number(id.slice(1)));
      expect(Math.max(0, ...cited), step.caption).toBeLessThanOrEqual(said);
    }
  });
});
