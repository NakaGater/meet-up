// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { BoardEvent, BoardItem, BoardSnapshot } from '../../../src/core/types.js';
import { FakeTimers } from '../fakeBackend.kit.js';
import { DEMO_SCRIPT } from './script.js';
import { createSession } from './session.js';

function run() {
  const timers = new FakeTimers();
  const session = createSession({ timers, now: timers.now, clipboard: { writeText: async () => {} }, prefersDark: () => false, isPhone: () => false });
  const get = async <T>(path: string): Promise<T> => (await (await session.env.fetch(`/api/meetings/demo${path}`, { method: 'GET', headers: {} })).json()) as T;
  return { timers, session, board: () => get<BoardSnapshot>(''), events: async () => (await get<{ events: BoardEvent[] }>('/events?after=0')).events };
}
const byId = (items: BoardItem[]): Record<string, BoardItem> => Object.fromEntries(items.map((item) => [item.id, item]));

describe('the story the landing page plays, on the real rules of the board', () => {
  it('ends on a board with a confirmed decision, an action with an owner and a due date, an open question, and a tentative decision left to the visitor', async () => {
    const { session, board } = run();
    session.player.finish();
    const { meeting, items } = await board();
    const cards = byId(items);
    expect(meeting).toMatchObject({ status: 'live', title: '定期購入 リリース判定' });
    expect(items.filter((item) => item.kind === 'topic').map((item) => [item.text, item.status])).toEqual([['リリース時期', 'done'], ['告知', 'active']]);
    expect(cards.i2).toMatchObject({ kind: 'issue', parentId: 'i1', status: 'decided', optionMode: 'xor', chosen: ['i4'], rationale: '品質を優先する', confirmedBy: '佐藤' });
    expect(cards.i3).toMatchObject({ kind: 'option', parentId: 'i2' });
    expect(cards.i4).toMatchObject({ kind: 'option', parentId: 'i2', text: '5店舗で試してから段階リリース' });
    expect([cards.i5, cards.i6, cards.i7].map((item) => [item?.kind, item?.parentId])).toEqual([['pro', 'i3'], ['con', 'i3'], ['pro', 'i4']]);
    expect(cards.i8).toMatchObject({ kind: 'open_question', parentId: 'i2', status: 'open' });
    expect(cards.i9).toMatchObject({ kind: 'action_item', status: 'todo', owner: '田中', due: '今週金曜' });
    expect(cards.i11).toMatchObject({ kind: 'issue', parentId: 'i10', status: 'tentative', optionMode: 'any', chosen: ['i12', 'i13'], confirmedBy: '' });
    expect(items).toHaveLength(14);
    expect(items.every((item) => !item.deleted && item.confidence === 'high')).toBe(true);
  });
  it('makes the first decision tentative by the AI and decided by a person, in that order', async () => {
    const { session, events } = run();
    session.player.finish();
    const history = (await events()).flatMap((event) => event.items.filter((item) => item.id === 'i2').map((item) => [event.actor, event.by, item.status]));
    expect(history).toEqual([['ai', 'AI', 'diverging'], ['ai', 'AI', 'tentative'], ['human', '佐藤', 'decided']]);
  });
  it('has no step the board refuses: every answer of the AI changes the board, and cites only lines already said', async () => {
    const { session, timers, board } = run();
    session.player.play();
    let said = 0;
    for (const step of DEMO_SCRIPT) {
      const before = (await board()).meeting.revision;
      timers.advance(step.wait);
      if (step.say) said += 1;
      if (step.ai || step.confirm) expect((await board()).meeting.revision, step.caption).toBe(before + 1);
      const cited = (step.ai?.ops ?? []).flatMap((op) => ('evidence' in op ? (op.evidence ?? []) : [])).map((id) => Number(id.slice(1)));
      expect(Math.max(0, ...cited), step.caption).toBeLessThanOrEqual(said);
      if (step.show) expect([...Object.keys(byId((await board()).items))], `${step.show} is on the board when it is shown`).toContain(step.show);
    }
    expect(session.player.getState().status).toBe('done');
  });
  it('lets the visitor edit while it is held and confirm the decision that is left: the edit survives what the AI says next', async () => {
    const { session, timers, board } = run();
    const post = async (op: unknown): Promise<number> =>
      (await session.env.fetch('/api/meetings/demo/ops', { method: 'POST', headers: {}, body: JSON.stringify({ editor: 'あなた', op }) })).status;
    session.player.play();
    // up to the two options of the first issue
    timers.advance(DEMO_SCRIPT.slice(0, 4).reduce((sum, step) => sum + step.wait, 0));
    session.player.pause();
    expect(await post({ op: 'update', id: 'i2', baseVersion: 1, fields: { text: 'リリースはいつにするか' } })).toBe(200);
    session.player.play();
    timers.advance(60000);
    expect(session.player.getState().status).toBe('done');
    const cards = byId((await board()).items);
    expect(cards.i2).toMatchObject({ text: 'リリースはいつにするか', status: 'decided', confirmedBy: '佐藤' });
    expect(await post({ op: 'confirm', id: 'i11', baseVersion: cards.i11?.version })).toBe(200);
    expect(byId((await board()).items).i11).toMatchObject({ status: 'decided', confirmedBy: 'あなた' });
  });
  it('tells its story in about half a minute, never still for more than five seconds, and opens with a caption', () => {
    const total = DEMO_SCRIPT.reduce((sum, step) => sum + step.wait, 0);
    expect(total).toBeGreaterThan(20000);
    expect(total).toBeLessThan(40000);
    expect(Math.max(...DEMO_SCRIPT.map((step) => step.wait))).toBeLessThanOrEqual(5000);
    expect(DEMO_SCRIPT[0]?.caption).not.toBe('');
    // the meeting's clock only moves forward
    expect(DEMO_SCRIPT.map((step) => step.at)).toEqual([...DEMO_SCRIPT.map((step) => step.at)].sort((a, b) => a - b));
  });
});
