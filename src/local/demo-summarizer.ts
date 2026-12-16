/**
 * Deterministic, offline, rule-based `Summarizer` (no LLM) for demos and the E2E suite. It builds
 * the v2 discussion map from cue words, one transcript line at a time. Matching ignores case and
 * full/half width. A card's text is the line itself.
 *
 * Every line first passes three steps:
 *   topic change   「次の議題は…」「…について話」 / "next topic is …", "let's talk about …"
 *                  -> active topics become done, the named topic becomes active; no current issue
 *   return         「戻」 -> the best matching other issue becomes the current one again (revisited)
 *   choice question「どちら」「どれ」「どの」「どうする」「どうします」「べき」 together with "?"
 *                  -> new issue under the active topic; it becomes the current issue
 * then an option-mode cue (「どちらか」「どれか」 = xor, 「両方」「組み合わせ」 = any) sets the mode of
 * the current issue (or of the issue the line just created), and finally the first matching rule
 * of this table applies:
 *
 *   parking    「後で」「別途」「脱線」                 -> parking card under the topic
 *   reversal   「やっぱり」「撤回」「見直し」           -> current issue back to converging, the option
 *                                                      mentioned (else the chosen one) withdrawn with the
 *                                                      line as reason; a confirmed decision only gets a
 *                                                      reconsider note
 *   decision   「で決まり」「でいきましょう」「決定」   -> current issue tentative, choosing the option
 *                                                      mentioned (all open ones with an "any" cue), the
 *                                                      line as rationale; without a current issue the
 *                                                      line becomes a tentative issue of its own
 *   opposes    「対立」 naming two options            -> opposes link; 「…で対立」 names the issue's axis
 *   option     a new 「A案」-style label (letters, digits or katakana before 案), 「という選択肢」「という案」
 *                                                   -> option of the current issue
 *   action     「TODO」「担当」「やります」「までに」   -> action item (owner = speaker, due = 「…までに」)
 *   fact       「前提」「事実」「データでは」           -> fact; supports link to the option mentioned
 *   answer     「その懸念」「懸念については」           -> pro next to the latest concern + answers link
 *   risk       「リスク」 without naming an option     -> risk
 *   con        「懸念」「反対」「リスク」「ただ」       -> con  } on the option mentioned, else the latest
 *   pro        「メリット」「賛成」「できる」           -> pro  } option, else the current issue
 *   open       「未定」「要確認」「?」                  -> open question
 *
 * 「たぶん」「かも」 mark everything the line produces as confidence 'low'. Every op cites the line
 * as evidence. Facts, risks and open questions hang under the current issue (else the topic).
 * The current issue is carried between calls through the board: it is the most recently updated
 * issue touched since the active topic started.
 * On the final pass active topics are closed, undecided issues are deferred, the summary becomes
 * the outcome and nextUp is cleared.
 * Deleted cards are never touched. Locks and duplicates are left to the board (`applyAiResult`
 * drops locked fields and binds a duplicate add to the existing card).
 */
import type { Summarizer, SummarizerInput } from '../core/ports.js';
import type { AiOp, AiResult, BoardItem, FieldChanges, ItemKind, ItemStatus, LinkType, TranscriptSegment } from '../core/types.js';

type AddOp = Extract<AiOp, { op: 'add' }>;
type UpdateOp = Extract<AiOp, { op: 'update' }>;
type Mode = 'xor' | 'any';

const CUES = {
  back: ['戻'],
  choice: ['どちら', 'どれ', 'どの', 'どうする', 'どうします', 'べき'],
  xor: ['どちらか', 'どれか'],
  any: ['両方', '組み合わせ'],
  unsure: ['たぶん', 'かも'],
  parking: ['後で', '別途', '脱線'],
  reversal: ['やっぱり', '撤回', '見直し'],
  decision: ['で決まり', 'でいきましょう', '決定'],
  opposes: ['対立'],
  option: ['という選択肢', 'という案'],
  action: ['todo', '担当', 'やります', 'までに'],
  fact: ['前提', '事実', 'データでは'],
  answer: ['その懸念', '懸念については'],
  risk: ['リスク'],
  con: ['懸念', '反対', 'リスク', 'ただ'],
  pro: ['メリット', '賛成', 'できる'],
  open: ['未定', '要確認', '?'],
};

const TOPIC_PATTERNS = [/次の議題は(.+)/, /(.+)について話/, /next topic is (.+)/i, /let's talk about (.+)/i];
const CLAUSE_BREAK = /[、。,]/;
const TITLE_TAIL = /(?:です)?[.!！。]*$/;
const SENTENCE_END = /[。.]+$/;
/** 「A案」「2案」「メール案」: an option label (after folding). */
const LABEL = /(?:[a-z0-9]+|[ァ-ヶー]+)案/g;
const DUE = /([0-9/月火水木金土日曜今来週明後末]+)までに/;
const AXIS = /([^、。,\s]+)で対立/;

const UNDECIDED: ItemStatus[] = ['diverging', 'converging'];
const DECIDED: ItemStatus[] = ['tentative', 'decided'];
const DEFAULT_STATUS: Partial<Record<ItemKind, ItemStatus>> = {
  topic: 'active',
  issue: 'diverging',
  option: 'open',
  open_question: 'open',
  action_item: 'todo',
};

/** Comparison forms: full/half width and case never matter; `norm` also ignores whitespace. */
const fold = (text: string): string => text.normalize('NFKC').toLowerCase();
const norm = (text: string): string => fold(text).replace(/\s/g, '');

/** One transcript line being digested. */
interface Line {
  text: string;
  folded: string;
  speaker: string;
  sourceId: string;
}

const has = (line: Line, cues: string[]): boolean => cues.some((cue) => line.folded.includes(cue));
const labelsIn = (folded: string): string[] => folded.match(LABEL) ?? [];
const modeOf = (line: Line): Mode | undefined => (has(line, CUES.xor) ? 'xor' : has(line, CUES.any) ? 'any' : undefined);

/** Working copy of one live card (existing, or added by this run). */
interface Card {
  /** Existing item id, or the batch `ref` of a card this run adds. */
  key: string;
  kind: ItemKind;
  text: string;
  status: ItemStatus;
  parentId: string;
  optionMode: string;
  /** issue: keys of the chosen options (unset for a card this run added and has not decided). */
  chosen: string[] | undefined;
  /** option: its 「A案」-style label, when it has one. */
  label: string | undefined;
}

const toCard = (key: string, kind: ItemKind, text: string, status: ItemStatus, parentId: string, optionMode: string, chosen?: string[]): Card => ({
  key, kind, text, status, parentId, optionMode, chosen, label: labelsIn(fold(text))[0],
});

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
function bestMatch(candidates: Card[], line: Line): Card | undefined {
  const wanted = bigrams(line.text);
  const score = (card: Card): number => [...bigrams(card.text)].filter((pair) => wanted.has(pair)).length;
  return candidates.reduce<Card | undefined>((best, card) => (best && score(best) > score(card) ? best : card), undefined);
}

class Draft {
  readonly ops: AiOp[] = [];
  private readonly cards: Card[];
  /** The issue under discussion. */
  private current: Card | undefined;

  constructor(items: BoardItem[]) {
    const live = items.filter((item) => !item.deleted).sort((a, b) => a.order - b.order);
    this.cards = live.map((item) => toCard(item.id, item.kind, item.text, item.status, item.parentId, item.optionMode, item.chosen));
    const since = live.findLast((item) => item.kind === 'topic' && item.status === 'active')?.activeSince ?? '';
    const latest = live
      .filter((item) => item.kind === 'issue' && item.updatedAt >= since)
      .reduce<BoardItem | undefined>((best, item) => (best && best.updatedAt > item.updatedAt ? best : item), undefined);
    this.current = this.cards.find((card) => card.key === latest?.id);
  }

  /* ----- board access ----- */

  private of(kind: ItemKind, statuses?: ItemStatus[]): Card[] {
    return this.cards.filter((card) => card.kind === kind && (statuses === undefined || statuses.includes(card.status)));
  }

  private topic(): Card | undefined {
    return this.of('topic', ['active']).at(-1);
  }

  private topicKey(): string {
    return this.topic()?.key ?? '';
  }

  /** Where facts, risks and open questions go. */
  private homeKey(): string {
    return this.current?.key ?? this.topicKey();
  }

  private options(): Card[] {
    return this.of('option').filter((card) => card.parentId === this.current?.key);
  }

  private named(line: Line): Card[] {
    const labels = labelsIn(line.folded);
    return this.options().filter((option) => labels.some((label) => label === option.label));
  }

  /* ----- emitting ops ----- */

  private stamp(line: Line | undefined): { evidence?: string[]; confidence?: 'low' } {
    if (!line) return {};
    return has(line, CUES.unsure) ? { evidence: [line.sourceId], confidence: 'low' } : { evidence: [line.sourceId] };
  }

  private add(line: Line, kind: ItemKind, parentId: string, extra: Partial<AddOp> = {}, text = line.text): Card {
    const key = `new-${this.ops.length + 1}`;
    const status = extra.status ?? DEFAULT_STATUS[kind] ?? '';
    this.ops.push({ op: 'add', ref: key, kind, text, parentId, speaker: line.speaker, ...this.stamp(line), ...extra, status });
    const card = toCard(key, kind, text, status, parentId, extra.optionMode ?? 'any');
    this.cards.push(card);
    return card;
  }

  private link(line: Line, linkType: LinkType, from: Card, to: Card): void {
    this.ops.push({ op: 'add', kind: 'link', linkType, from: from.key, to: to.key, ...this.stamp(line) });
  }

  private update(line: Line | undefined, card: Card, fields: FieldChanges, extra: Partial<UpdateOp> = {}): void {
    this.ops.push({ op: 'update', id: card.key, fields, ...this.stamp(line), ...extra });
    card.status = (fields.status as ItemStatus | undefined) ?? card.status;
    card.optionMode = fields.optionMode ?? card.optionMode;
    card.chosen = fields.chosen?.split(',') ?? card.chosen;
  }

  /* ----- steps every line passes ----- */

  private closeTopics(line?: Line): void {
    for (const topic of this.of('topic', ['active'])) this.update(line, topic, { status: 'done' });
  }

  private startTopic(line: Line): boolean {
    const title = topicTitle(line.text);
    if (title === '') return false;
    this.closeTopics(line);
    const known = this.of('topic').find((topic) => norm(topic.text) === norm(title));
    if (known) this.update(line, known, { status: 'active' });
    else this.add(line, 'topic', '', {}, title);
    this.current = undefined;
    return true;
  }

  private comeBack(line: Line): void {
    const other = has(line, CUES.back) ? bestMatch(this.of('issue').filter((issue) => issue !== this.current), line) : undefined;
    if (!other) return;
    this.current = other;
    this.update(line, other, {}, { revisited: true });
  }

  private raiseIssue(line: Line): boolean {
    if (!has(line, CUES.choice) || !line.folded.includes('?')) return false;
    const optionMode = modeOf(line);
    this.current = this.add(line, 'issue', this.topicKey(), optionMode ? { optionMode } : {});
    return true;
  }

  private setMode(line: Line): void {
    const optionMode = modeOf(line);
    if (optionMode && this.current && this.current.optionMode !== optionMode) this.update(line, this.current, { optionMode });
  }

  /* ----- the rule table: first rule that returns true wins ----- */

  private readonly rules: Array<(line: Line) => boolean> = [
    (line) => has(line, CUES.parking) && Boolean(this.add(line, 'parking', this.topicKey())),
    (line) => has(line, CUES.reversal) && this.reverse(line),
    (line) => has(line, CUES.decision) && this.decide(line),
    (line) => has(line, CUES.opposes) && this.oppose(line),
    (line) => this.propose(line),
    (line) => has(line, CUES.action) && this.act(line),
    (line) => has(line, CUES.fact) && this.state(line),
    (line) => has(line, CUES.answer) && this.answer(line),
    (line) => has(line, CUES.risk) && this.named(line).length === 0 && Boolean(this.add(line, 'risk', this.homeKey())),
    (line) => has(line, CUES.con) && this.argue(line, 'con'),
    (line) => has(line, CUES.pro) && this.argue(line, 'pro'),
    (line) => has(line, CUES.open) && Boolean(this.add(line, 'open_question', this.homeKey())),
  ];

  private reverse(line: Line): boolean {
    const issue = this.current;
    if (!issue) return false;
    if (issue.status === 'decided') {
      this.update(line, issue, {}, { reconsider: line.text });
      return true;
    }
    const option = this.named(line)[0] ?? this.options().find((card) => card.key === issue.chosen?.[0]);
    this.update(line, issue, { status: 'converging', chosen: '' });
    if (option) this.update(line, option, { status: 'withdrawn', rejectedReason: line.text });
    return true;
  }

  private decide(line: Line): boolean {
    if (!this.current) {
      this.current = this.add(line, 'issue', this.topicKey(), { status: 'tentative' });
      return true;
    }
    const picked = has(line, CUES.any) ? this.options().filter((option) => option.status === 'open') : this.named(line).slice(0, 1);
    this.update(line, this.current, { status: 'tentative', chosen: picked.map((option) => option.key).join(','), rationale: line.text });
    return true;
  }

  private oppose(line: Line): boolean {
    const [first, second] = this.named(line);
    if (!first || !second || !this.current) return false;
    this.link(line, 'opposes', first, second);
    const axis = AXIS.exec(line.text)?.[1];
    if (axis) this.update(line, this.current, { axis });
    return true;
  }

  private propose(line: Line): boolean {
    if (!this.current) return false;
    const known = this.options().map((option) => option.label);
    const fresh = labelsIn(line.folded).some((label) => !known.includes(label));
    if (!fresh && !has(line, CUES.option)) return false;
    this.add(line, 'option', this.current.key);
    return true;
  }

  private act(line: Line): boolean {
    this.add(line, 'action_item', this.topicKey(), { owner: line.speaker, due: DUE.exec(line.folded)?.[1] ?? '' });
    return true;
  }

  private state(line: Line): boolean {
    const fact = this.add(line, 'fact', this.homeKey());
    const [option] = this.named(line);
    if (option) this.link(line, 'supports', fact, option);
    return true;
  }

  private answer(line: Line): boolean {
    const family = [this.current, ...this.options()].map((card) => card?.key);
    const concern = this.of('con').findLast((con) => family.includes(con.parentId));
    if (!concern) return false;
    this.link(line, 'answers', this.add(line, 'pro', concern.parentId), concern);
    return true;
  }

  private argue(line: Line, kind: 'pro' | 'con'): boolean {
    const about = this.named(line)[0] ?? this.options().at(-1) ?? this.current;
    if (!about) return false;
    this.add(line, kind, about.key);
    return true;
  }

  /* ----- driver ----- */

  digest(segment: TranscriptSegment): void {
    const text = segment.text.trim().replace(SENTENCE_END, '');
    const line: Line = { text, folded: fold(text), speaker: segment.speaker, sourceId: segment.sourceId };
    if (this.startTopic(line)) return;
    this.comeBack(line);
    if (this.raiseIssue(line)) return;
    this.setMode(line);
    this.rules.some((rule) => rule(line));
  }

  close(): void {
    this.closeTopics();
    for (const issue of this.of('issue', UNDECIDED)) this.update(undefined, issue, { status: 'deferred' });
  }

  summary(final: boolean): string {
    const topic = this.topic();
    return [
      final ? '会議は終了しました。' : topic ? `いまの議題は「${topic.text}」です。` : '',
      `決定（仮決定を含む） ${this.of('issue', DECIDED).length} 件、検討中の論点 ${this.of('issue', UNDECIDED).length} 件、`,
      `未決事項 ${this.of('open_question', ['open']).length} 件、未完了のアクション ${this.of('action_item', ['todo']).length} 件。`,
    ].join('');
  }

  /** The oldest issue still waiting for a decision. */
  nextUp(): string {
    return this.of('issue', UNDECIDED)[0]?.text ?? '';
  }
}

export class DemoSummarizer implements Summarizer {
  async summarize(input: SummarizerInput): Promise<AiResult> {
    const draft = new Draft(input.items);
    for (const segment of input.newSegments) draft.digest(segment);
    if (input.final) draft.close();
    return { summary: draft.summary(input.final), nextUp: input.final ? '' : draft.nextUp(), ops: draft.ops };
  }
}
