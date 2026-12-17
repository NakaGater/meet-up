import { describe, expect, it } from 'vitest';
import { labelSpeakers, parseNames, parseSpeed, parseTranscript, progressPercent, replayWaits } from './transcript-file.js';

const ID_A = 'E01AAAAAAAA-R0BBBBBBBBB-U05CCCCCCCC';
const ID_B = 'U07DDDDDDD';

describe('parseTranscript', () => {
  it('reads [H:MM:SS] lines with a speaker id, and [MM:SS] lines without one', () => {
    const content = [`[0:04:13] ${ID_A} 次の議題に進みます。`, '[01:05]  了解です。', `[1:00:00] W0ABCDEF ありがとう`].join('\n');
    expect(parseTranscript(content)).toEqual([
      { at: 253, speaker: ID_A, text: '次の議題に進みます。' },
      { at: 65, speaker: '', text: '了解です。' },
      { at: 3600, speaker: 'W0ABCDEF', text: 'ありがとう' },
    ]);
  });

  it('takes a first word that is not shaped like a speaker id as text', () => {
    expect(parseTranscript('[0:00:01] いやあ、そうですね\n[0:00:02] U1 短い\n[0:00:03] hello world')).toEqual([
      { at: 1, speaker: '', text: 'いやあ、そうですね' },
      { at: 2, speaker: '', text: 'U1 短い' },
      { at: 3, speaker: '', text: 'hello world' },
    ]);
  });

  it('appends untimed lines to the previous utterance, and skips blank lines, a BOM and CRLF', () => {
    const content = `\uFEFF[0:00:01] ${ID_B} 一行目\r\n\r\n   続きです。\r\n[0:00:09] ${ID_B} 二つ目\r\n`;
    expect(parseTranscript(content)).toEqual([
      { at: 1, speaker: ID_B, text: '一行目 続きです。' },
      { at: 9, speaker: ID_B, text: '二つ目' },
    ]);
  });

  it('ignores untimed lines before the first utterance, drops empty utterances and lets a continuation fill one', () => {
    const content = `前置き\n[0:00:01] ${ID_A}\n[0:00:02] ${ID_B}\n補足\n[0:00:03]   \n[0:00:04] 本文`;
    expect(parseTranscript(content)).toEqual([
      { at: 2, speaker: ID_B, text: '補足' },
      { at: 4, speaker: '', text: '本文' },
    ]);
  });

  it('takes a timestamp or a speaker id only where the line starts with it', () => {
    expect(parseTranscript(`[0:00:01] 本文\nあ [0:00:05] ${ID_A} 途中\n[0:00:06] x${ID_B} 前に字\n[0:00:07] ${ID_B}あ 後ろに字`)).toEqual([
      { at: 1, speaker: '', text: '本文 あ [0:00:05] ' + ID_A + ' 途中' },
      { at: 6, speaker: '', text: `x${ID_B} 前に字` },
      { at: 7, speaker: '', text: `${ID_B}あ 後ろに字` },
    ]);
  });

  it('strips a BOM at the start of the file only, and the spaces around the text of an utterance, not inside it', () => {
    expect(parseTranscript(`\uFEFF[0:00:01]   ${ID_A}   あ  い \n[0:00:02] う\uFEFFえ`)).toEqual([
      { at: 1, speaker: ID_A, text: 'あ  い' },
      { at: 2, speaker: '', text: 'う\uFEFFえ' },
    ]);
  });

  it('is empty for text without any utterance', () => {
    expect(parseTranscript('')).toEqual([]);
    expect(parseTranscript('\n\n')).toEqual([]);
  });
});

describe('labelSpeakers', () => {
  const said = (...speakers: string[]) => speakers.map((speaker, index) => ({ at: index, speaker, text: `t${index}` }));
  const shown = (utterances: ReturnType<typeof said>, names?: ReadonlyMap<string, string>) => labelSpeakers(utterances, names).map((u) => u.speaker);

  it('labels speakers 話者A, 話者B ... in order of first appearance, the same speaker always the same', () => {
    expect(shown(said(ID_B, ID_A, ID_B, ID_A, 'U0EEEE'))).toEqual(['話者A', '話者B', '話者A', '話者B', '話者C']);
  });

  it('goes on with AA, AB ... after Z', () => {
    const ids = Array.from({ length: 80 }, (_, index) => `U${String(index).padStart(4, '0')}`);
    const labels = shown(said(...ids));
    expect(labels[25]).toBe('話者Z');
    expect(labels[26]).toBe('話者AA');
    expect(labels[27]).toBe('話者AB');
    expect(labels[51]).toBe('話者AZ');
    expect(labels[52]).toBe('話者BA');
    expect(new Set(labels).size).toBe(80);
  });

  it('leaves the unknown speaker unknown and gives it no letter', () => {
    expect(shown(said('', ID_A, ''))).toEqual(['', '話者A', '']);
  });

  it('keeps text and time, and does not change its input', () => {
    const input = said(ID_A);
    expect(labelSpeakers(input)).toEqual([{ at: 0, speaker: '話者A', text: 't0' }]);
    expect(input[0]?.speaker).toBe(ID_A);
  });

  it('uses the name for the whole id or for its last part, and the letter for the others (which still count)', () => {
    const names = new Map([[ID_A, '田中'], ['U0FFFF', '鈴木']]);
    expect(shown(said(ID_A, 'E1-R1-U0FFFF', ID_B, 'U0FFFF'), names)).toEqual(['田中', '鈴木', '話者C', '鈴木']);
    expect(shown(said(ID_A), new Map([['U05CCCCCCCC', '佐藤']]))).toEqual(['佐藤']);
  });
});

describe('parseNames', () => {
  it('maps ids to names, leaving out blank names', () => {
    expect(parseNames('\uFEFF{"U01AAA":"田中","U02BBB":"  "}')).toEqual(new Map([['U01AAA', '田中']]));
    expect(parseNames('{"U01AAA":"田\uFEFF中"}')).toEqual(new Map([['U01AAA', '田\uFEFF中']]));
  });

  it.each([['{nope', 'JSON'], ['[]', 'object'], ['null', 'object'], ['"x"', 'object'], ['{"U01AAA":3}', 'string']])('rejects %s', (content, why) => {
    expect(parseNames(content)).toEqual({ error: expect.stringContaining(why) });
  });
});

describe('parseSpeed', () => {
  it('defaults to 20 and accepts 0.1 to 1000', () => {
    expect(parseSpeed(undefined)).toBe(20);
    expect(parseSpeed('0.1')).toBe(0.1);
    expect(parseSpeed('1')).toBe(1);
    expect(parseSpeed('1000')).toBe(1000);
  });

  it.each(['0.09', '1000.1', '0', '-5', 'fast', '', ' ', 'NaN', 'Infinity'])('rejects %j', (raw) => {
    expect(parseSpeed(raw)).toBeUndefined();
  });
});

describe('replayWaits', () => {
  const at = (...times: number[]) => times.map((time) => ({ at: time, speaker: '', text: 'x' }));

  it('waits the original spacing divided by the speed, and not at all before the first', () => {
    expect(replayWaits(at(100, 110, 112), 1)).toEqual([0, 10000, 2000]);
    expect(replayWaits(at(100, 110, 112), 20)).toEqual([0, 500, 100]);
    expect(replayWaits(at(0, 1), 3)).toEqual([0, 333]);
  });

  it('does not wait for an utterance that is not later than the one before', () => {
    expect(replayWaits(at(50, 40, 40, 41), 1)).toEqual([0, 0, 0, 1000]);
  });

  it('caps a silence longer than 30 s at 5 s of wall time, after dividing, but not a silence of 30 s', () => {
    expect(replayWaits(at(0, 31, 62), 1)).toEqual([0, 5000, 5000]);
    expect(replayWaits(at(0, 30), 1)).toEqual([0, 30000]);
    expect(replayWaits(at(0, 100), 100)).toEqual([0, 1000]);
    expect(replayWaits(at(0, 600), 20)).toEqual([0, 5000]);
  });
});

describe('progressPercent', () => {
  it('reports each tenth once', () => {
    const reported = Array.from({ length: 25 }, (_, index) => progressPercent(index + 1, 25)).filter((p) => p !== undefined);
    expect(reported).toEqual([12, 20, 32, 40, 52, 60, 72, 80, 92, 100]);
    expect(Array.from({ length: 100 }, (_, index) => progressPercent(index + 1, 100)).filter((p) => p !== undefined)).toEqual(
      [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
    );
    expect(progressPercent(1, 1)).toBe(100);
    expect(Array.from({ length: 4 }, (_, index) => progressPercent(index + 1, 4))).toEqual([25, 50, 75, 100]);
    expect(progressPercent(2, 1000)).toBeUndefined();
  });
});
