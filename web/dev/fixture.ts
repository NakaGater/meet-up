/** Sample meeting for the dev harness (fictional). */
import type { BoardEvent, BoardItem, BoardSnapshot, TranscriptSegment } from '../../src/core/types.js';
import { makeItem, makeSnapshot } from '../src/fakeBackend.kit.js';

export const START = Date.parse('2026-11-05T01:00:00.000Z');
const at = (minutes: number): string => new Date(START + minutes * 60000).toISOString();
let order = 0;
const item = (minute: number, partial: Parameters<typeof makeItem>[0]): BoardItem =>
  makeItem({ createdAt: at(minute), updatedAt: at(minute), order: ++order, evidence: partial.origin === 'human' ? [] : [`s${Math.max(1, Math.round(minute))}`], ...partial });

export function fixture(now: number): { snapshot: BoardSnapshot; events: BoardEvent[]; transcript: TranscriptSegment[] } {
  const items: BoardItem[] = [
    item(0, { id: 't1', kind: 'topic', text: 'リリース時期', status: 'done', plannedMinutes: 10, activeSeconds: 540 }),
    item(1, { id: 'i1', kind: 'issue', parentId: 't1', text: '正式リリースをいつにするか', status: 'decided', optionMode: 'xor', chosen: ['o2'], rationale: '検証期間を 2 週間確保できるため', confirmedBy: '佐藤' }),
    item(2, { id: 'o1', kind: 'option', parentId: 'i1', text: '11 月 16 日（月）', status: 'rejected', rejectedReason: '負荷試験が間に合わない' }),
    item(2, { id: 'o2', kind: 'option', parentId: 'i1', text: '11 月 30 日（月）', status: 'open', speaker: '佐藤' }),
    item(3, { id: 'p1', kind: 'pro', parentId: 'o2', text: '検証に 2 週間使える', speaker: '鈴木' }),
    item(4, { id: 'c1', kind: 'con', parentId: 'o2', text: '年末商戦の告知が 2 週間遅れる', speaker: '高橋' }),
    item(5, { id: 'a1', kind: 'action_item', parentId: 't1', text: '告知スケジュールを引き直す', status: 'todo', owner: '高橋', due: '11/9' }),
    item(9, { id: 't2', kind: 'topic', text: '料金プラン', status: 'active', plannedMinutes: 8, activeSeconds: 0, activeSince: at(9) }),
    item(10, { id: 'i2', kind: 'issue', parentId: 't2', text: '無料プランの上限をどうするか', status: 'tentative', optionMode: 'xor', axis: '獲得数 ⇄ サポート負荷', chosen: ['o3'], rationale: '競合と同水準で、サポート負荷も読めるため', updatedAt: at(18.5) }),
    item(11, { id: 'o3', kind: 'option', parentId: 'i2', text: '月 3 会議まで無料', status: 'open', speaker: '田中', reactions: { like: ['佐藤', '鈴木'] } }),
    item(11, { id: 'o4', kind: 'option', parentId: 'i2', text: '時間無制限・参加 5 人まで', status: 'open', speaker: '鈴木', confidence: 'low' }),
    item(12, { id: 'p2', kind: 'pro', parentId: 'o3', text: '競合 2 社と同じ水準で説明しやすい', speaker: '田中' }),
    item(13, { id: 'c2', kind: 'con', parentId: 'o3', text: '月 4 回の定例がある部署では足りない', speaker: '高橋' }),
    item(13, { id: 'p3', kind: 'pro', parentId: 'o4', text: '小さなチームに広がりやすい', speaker: '鈴木' }),
    item(14, { id: 'c3', kind: 'con', parentId: 'o4', text: '長時間会議で AI コストが読めない', speaker: '' }),
    item(15, { id: 'i3', kind: 'issue', parentId: 't2', text: '年額割引を付けるか', status: 'diverging', optionMode: 'any' }),
    item(15, { id: 'o5', kind: 'option', parentId: 'i3', text: '年額 2 か月分無料', status: 'open' }),
    item(16, { id: 'q1', kind: 'open_question', parentId: 't2', text: '決済代行の手数料は年額でも同じか', status: 'open' }),
    item(16, { id: 'f1', kind: 'fact', parentId: 't2', text: '現在の有料転換率は 4.2%', speaker: '佐藤' }),
    item(17, { id: 'r1', kind: 'risk', parentId: 't2', text: '値上げと受け取られると解約が増える', confidence: 'low' }),
    item(17, { id: 'a2', kind: 'action_item', parentId: 't2', text: '競合 3 社の料金表をまとめる', status: 'todo' }),
    item(17.5, { id: 'n1', kind: 'note', parentId: 't2', text: '学割は来期に検討', origin: 'human', updatedBy: '田中' }),
    item(18, { id: 'k1', kind: 'parking', text: '管理画面のデザイン刷新' }),
    item(6, { id: 'x1', kind: 'fact', parentId: 't1', text: '（誤って作られたカード）', deleted: true }),
  ];
  const events: BoardEvent[] = [];
  const minutes = [...new Set(items.map((entry) => Date.parse(entry.createdAt)))].sort((a, b) => a - b);
  // Each event carries the cards created at that minute, as they were first seen (issues start undecided).
  minutes.forEach((ms, index) => {
    const created = items.filter((entry) => Date.parse(entry.createdAt) === ms).map((entry) => (entry.kind === 'issue' ? { ...entry, status: 'diverging' as const, chosen: [], rationale: '', confirmedBy: '' } : entry.id === 't1' ? { ...entry, status: 'active' as const } : entry));
    events.push({ revision: index + 1, at: new Date(ms).toISOString(), by: 'AI', items: created });
  });
  const extra = (minute: number, by: string, changed: BoardItem[]): void => void events.push({ revision: 0, at: at(minute), by, items: changed });
  const find = (id: string): BoardItem => items.find((entry) => entry.id === id) as BoardItem;
  extra(7, 'AI', [{ ...find('i1'), status: 'tentative', confirmedBy: '' }]);
  extra(8, '佐藤', [find('i1')]);
  extra(9.5, 'AI', [find('t1')]);
  extra(18.5, 'AI', [find('i2')]);
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  events.forEach((event, index) => (event.revision = index + 1));
  const speakers = ['田中', '佐藤', '鈴木', '高橋', ''];
  const transcript: TranscriptSegment[] = Array.from({ length: 19 }, (_, index) => ({
    seq: index + 1,
    sourceId: `s${index + 1}`,
    speaker: speakers[index % speakers.length] as string,
    text: ['では始めます。まずリリース時期から。', '16 日だと負荷試験が間に合わないと思います。', '30 日なら検証に 2 週間使えますね。', '告知が遅れるのは少し痛いです。', '無料プランは月 3 会議まででどうでしょう。'][index % 5] as string,
  }));
  const snapshot = makeSnapshot(items, {
    id: 'demo',
    title: '11 月リリース判定会議',
    createdAt: at(0),
    revision: events.length,
    summary: 'リリース日は 11 月 30 日に決定。料金プランは無料枠の上限を議論中で、「月 3 会議まで無料」が仮決定。',
    nextUp: '無料プランの上限（月 3 会議 / 時間無制限・5 人まで）を確定する',
  });
  void now;
  return { snapshot, events, transcript };
}
