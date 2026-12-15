/**
 * Deterministic, offline, rule-based `Summarizer` (no LLM) for demos and the E2E suite.
 *
 * Each new transcript line is matched against simple Japanese/English cues, first match wins:
 *   1. topic change  「次の議題は…」「…について話」 / "next topic is …", "let's talk about …"
 *                    -> the active topic becomes done, the named topic becomes active
 *   2. resolution    「解決」 (not 「未解決」) / "resolved" -> the best matching open question is resolved
 *                    (and the line is also recorded as a decision when it carries a decision cue)
 *   3. open question "?" 「未定」「未決」「要確認」 / "TBD"
 *   4. correction    「訂正」 -> rewrites the best matching decision
 *   5. decision      「決定」「決まり」「にしましょう」 / "decided", "let's go with"
 *   6. action item   「担当」「TODO」「やります」「までに」 / "I'll", "action item" (owner = speaker)
 * On the final pass (`final`, with or without new lines) every topic still under discussion is closed
 * and the summary becomes the outcome of the meeting.
 * Human corrections are authoritative: locked fields and deleted items are never touched, and
 * nothing a human deleted is added again.
 */
import type { Summarizer, SummarizerInput } from '../core/ports.js';
import type { AiOp, AiResult, BoardItem, EditableField, ItemKind, ItemStatus, TranscriptSegment } from '../core/types.js';

const QUESTION_CUES = ['?', '未定', '未決', '要確認', 'tbd'];
const DECISION_CUES = ['決定', '決まり', 'にしましょう', 'decided', "let's go with"];
const ACTION_CUES = ['担当', 'todo', 'やります', 'までに', "i'll", 'action item'];
const CORRECTION_CUES = ['訂正'];

const TOPIC_PATTERNS = [/次の議題は(.+)/, /(.+)について話/, /next topic is (.+)/i, /let's talk about (.+)/i];
const CLAUSE_BREAK = /[、。,]/;
const TITLE_TAIL = /(?:です)?[.!！]*$/;
const RESOLVED = /(?<!未)解決|(?<!un)resolved/;
const DUE = /([0-9/月火水木金土日曜今来週明後末]+)までに/;

/** Comparison forms: full/half width and case never matter; `norm` also ignores whitespace (like the board's duplicate rule). */
const fold = (text: string): string => text.normalize('NFKC').toLowerCase();
const norm = (text: string): string => fold(text).replace(/\s/g, '');

const hasCue = (text: string, cues: string[]): boolean => cues.some((cue) => fold(text).includes(cue));

/** Working copy of one board item (existing, or added by this run). */
interface Entry {
  /** Existing item id, or the batch `ref` of an item this run adds. */
  key: string;
  /** What the board holds now; undefined for an item this run adds. */
  was: BoardItem | undefined;
  kind: ItemKind;
  text: string;
  status: ItemStatus;
  owner: string;
  due: string;
  topicId: string;
  deleted: boolean;
}

/** Whether a human edited the field (the AI then keeps its hands off it). */
const isLocked = (entry: Entry, field: EditableField): boolean => Boolean(entry.was?.lockedFields.includes(field));

const DEFAULT_STATUS: Record<ItemKind, ItemStatus> = {
  topic: 'active',
  decision: 'decided',
  open_question: 'open',
  action_item: 'todo',
};

function topicTitle(text: string): string {
  for (const pattern of TOPIC_PATTERNS) {
    const found = pattern.exec(text);
    if (found) return String(found[1]).split(CLAUSE_BREAK).filter(Boolean).at(-1)?.replace(TITLE_TAIL, '').trim() ?? '';
  }
  return '';
}

function bigrams(text: string): Set<string> {
  const chars = [...norm(text)];
  return new Set(chars.slice(1).map((char, index) => `${chars[index]}${char}`));
}

/** The candidate sharing the most character pairs with the line; the most recent one on a tie. */
function bestMatch(candidates: Entry[], line: string): Entry | undefined {
  const wanted = bigrams(line);
  const score = (entry: Entry): number => [...bigrams(entry.text)].filter((pair) => wanted.has(pair)).length;
  return candidates.reduce<Entry | undefined>((best, entry) => (best && score(best) > score(entry) ? best : entry), undefined);
}

class Draft {
  private readonly entries: Entry[];
  private added = 0;

  constructor(items: BoardItem[]) {
    this.entries = items.map((item) => ({ ...item, key: item.id, was: item }));
  }

  private live(kind: ItemKind, status?: ItemStatus): Entry[] {
    return this.entries.filter((e) => e.kind === kind && !e.deleted && (status === undefined || e.status === status));
  }

  activeTopic(): Entry | undefined {
    return this.live('topic', 'active').at(-1);
  }

  private setStatus(entry: Entry, status: ItemStatus): void {
    if (!isLocked(entry, 'status')) entry.status = status;
  }

  /** Adds an item unless the board (tombstones included) already has that text for the kind. */
  private add(kind: ItemKind, text: string, owner = '', due = ''): void {
    if (this.entries.some((e) => e.kind === kind && norm(e.text) === norm(text))) return;
    const topicId = kind === 'topic' ? '' : (this.activeTopic()?.key ?? '');
    this.added += 1;
    const key = `new-${this.added}`;
    this.entries.push({ key, was: undefined, kind, text, status: DEFAULT_STATUS[kind], owner, due, topicId, deleted: false });
  }

  closeTopics(): void {
    for (const topic of this.live('topic', 'active')) this.setStatus(topic, 'done');
  }

  private startTopic(title: string): void {
    this.closeTopics();
    const known = this.live('topic').find((e) => norm(e.text) === norm(title));
    if (known) this.setStatus(known, 'active');
    this.add('topic', title);
  }

  digest(segment: TranscriptSegment): void {
    const text = segment.text.trim();
    const title = topicTitle(text);
    if (title !== '') return this.startTopic(title);
    if (RESOLVED.test(fold(text))) {
      const question = bestMatch(this.live('open_question', 'open'), text);
      if (question) this.setStatus(question, 'resolved');
      if (hasCue(text, DECISION_CUES)) this.add('decision', text);
      return;
    }
    if (hasCue(text, QUESTION_CUES)) return this.add('open_question', text);
    const corrected = hasCue(text, CORRECTION_CUES) ? bestMatch(this.live('decision'), text) : undefined;
    if (corrected) {
      if (!isLocked(corrected, 'text')) corrected.text = text;
      return;
    }
    if (hasCue(text, DECISION_CUES)) return this.add('decision', text);
    if (hasCue(text, ACTION_CUES)) this.add('action_item', text, segment.speaker, DUE.exec(fold(text))?.[1] ?? '');
  }

  ops(): AiOp[] {
    const ops: AiOp[] = [];
    for (const { key, was, kind, text, status, owner, due, topicId } of this.entries) {
      if (!was) {
        ops.push({ op: 'add', ref: key, kind, text, status, owner, due, topicId });
        continue;
      }
      const fields: Partial<Record<'text' | 'status', string>> = {};
      if (text !== was.text) fields.text = text;
      if (status !== was.status) fields.status = status;
      if (Object.keys(fields).length > 0) ops.push({ op: 'update', id: key, fields });
    }
    return ops;
  }

  summary(final: boolean): string {
    const topic = this.activeTopic();
    const decisions = this.live('decision');
    const latest = decisions.at(-1);
    return [
      // The live wording stays true even if the meeting should end without its final pass (a failed call).
      final ? '会議は終了しました。' : topic ? `直近の議題は「${topic.text}」です。` : '',
      `決定事項 ${decisions.length} 件、未決事項 ${this.live('open_question', 'open').length} 件、`,
      `未完了のアクションアイテム ${this.live('action_item', 'todo').length} 件。`,
      latest ? `最新の決定: ${latest.text}` : '',
    ].join('');
  }
}

export class DemoSummarizer implements Summarizer {
  async summarize(input: SummarizerInput): Promise<AiResult> {
    const draft = new Draft(input.items);
    for (const segment of input.newSegments) draft.digest(segment);
    if (input.final) draft.closeTopics();
    return { summary: draft.summary(input.final), ops: draft.ops() };
  }
}
