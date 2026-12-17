/**
 * Reading a real meeting transcript (one utterance per line, as a Slack huddle transcript export looks) for
 * `npm run dev -- --transcript <file>`: parsing, the stable speaker labels and the replay timing. Pure: no I/O,
 * and nothing in here ever logs a line of the file (transcripts are confidential).
 *
 *   [0:04:13] E01ABCDEFGH-R0ABCDEFGHI-U05ABCDEFG <text>     [H:MM:SS] <speaker id> <text>
 *   [04:13] <text>                                           [MM:SS], no speaker (unknown speaker)
 *   <text>                                                   no timestamp: continues the previous utterance
 */
export interface Utterance {
  /** Seconds from the start of the meeting. */
  at: number;
  /** The speaker id of the file ('' when the line has none); after `labelSpeakers`, what is shown for it. */
  speaker: string;
  text: string;
}

/** The most a transcript file may hold. */
export const MAX_TRANSCRIPT_BYTES = 5 * 1024 * 1024;
/** A silence longer than this (seconds of the meeting) is replayed in at most `LONG_GAP_WALL_MS`. */
export const LONG_GAP_SECONDS = 30;
export const LONG_GAP_WALL_MS = 5000;
export const DEFAULT_SPEED = 20;
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 1000;

const TIMED_LINE = /^\[(\d+):(\d{2})(?::(\d{2}))?\]\s*(.*)/;
const SPEAKER_TOKEN = /^(?:[A-Z0-9]+-)*[UW][A-Z0-9]{2,}$/;

const stripBom = (content: string): string => content.replace(/^\uFEFF/, '');

/** The utterances of the file, in file order; lines without text are dropped. */
export function parseTranscript(content: string): Utterance[] {
  const utterances: Utterance[] = [];
  for (const raw of stripBom(content).split(/\r?\n/)) {
    const line = raw.trim();
    const timed = TIMED_LINE.exec(line);
    if (timed) {
      const [first, second, third] = [timed[1], timed[2], timed[3]].map(Number) as [number, number, number];
      // [H:MM:SS], or [MM:SS] when there is no third part (`Number(undefined)` is NaN, which is what tells them apart)
      const at = Number.isNaN(third) ? first * 60 + second : first * 3600 + second * 60 + third;
      const rest = timed[4] as string;
      const token = /^\S*/.exec(rest)?.[0] as string;
      const isSpeaker = SPEAKER_TOKEN.test(token);
      utterances.push({ at, speaker: isSpeaker ? token : '', text: (isSpeaker ? rest.slice(token.length) : rest).trim() });
    } else {
      // A line without a timestamp continues the previous utterance (a blank one adds nothing).
      const previous = utterances.at(-1);
      if (previous) previous.text = `${previous.text} ${line}`.trim();
    }
  }
  return utterances.filter((utterance) => utterance.text !== '');
}

/** 0 -> A, 25 -> Z, 26 -> AA, 27 -> AB ... */
function letters(index: number): string {
  let rest = index + 1;
  let out = '';
  while (rest > 0) {
    out = String.fromCharCode(65 + ((rest - 1) % 26)) + out;
    rest = Math.floor((rest - 1) / 26);
  }
  return out;
}

/**
 * Shows each speaker as `話者A`, `話者B` ... in order of first appearance, or as the name given for the speaker id
 * (the whole id or its last part, e.g. `U05ABCDEFG`). No speaker stays '' (the unknown speaker).
 */
export function labelSpeakers(utterances: Utterance[], names: ReadonlyMap<string, string> = new Map()): Utterance[] {
  const labels = new Map<string, string>();
  return utterances.map((utterance) => {
    const id = utterance.speaker;
    if (id === '') return utterance;
    if (!labels.has(id)) labels.set(id, `話者${letters(labels.size)}`);
    return { ...utterance, speaker: names.get(id) ?? names.get(id.split('-').at(-1) as string) ?? (labels.get(id) as string) };
  });
}

/** The content of a `--names` file: a JSON object of speaker id -> display name. Returns what is wrong with it otherwise. */
export function parseNames(content: string): ReadonlyMap<string, string> | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(content));
  } catch {
    return { error: 'is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { error: 'must be a JSON object of speaker id -> name' };
  const names = new Map<string, string>();
  for (const [id, name] of Object.entries(parsed)) {
    if (typeof name !== 'string') return { error: 'must map every speaker id to a string' };
    if (name.trim() !== '') names.set(id, name);
  }
  return names;
}

/** The `--speed` value, or undefined when it is not a number from MIN_SPEED to MAX_SPEED. Absent: the default. */
export function parseSpeed(raw: string | undefined): number | undefined {
  if (raw === undefined) return DEFAULT_SPEED;
  const speed = Number(raw);
  return speed >= MIN_SPEED && speed <= MAX_SPEED ? speed : undefined;
}

/** How long to wait (wall-clock ms) before sending each utterance: their original spacing divided by the speed, long silences capped. */
export function replayWaits(utterances: Utterance[], speed: number): number[] {
  return utterances.map((utterance, index) => {
    const gap = index === 0 ? 0 : Math.max(0, utterance.at - (utterances[index - 1] as Utterance).at);
    const wall = (gap * 1000) / speed;
    return Math.round(gap > LONG_GAP_SECONDS ? Math.min(wall, LONG_GAP_WALL_MS) : wall);
  });
}

/** The progress to report after `sent` of `total` utterances: the percentage (rounded) when a new tenth is reached, else undefined. */
export function progressPercent(sent: number, total: number): number | undefined {
  const tenth = Math.floor((sent * 10) / total);
  return tenth > Math.floor(((sent - 1) * 10) / total) ? Math.round((sent * 100) / total) : undefined;
}
