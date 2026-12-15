import type { Selectors } from './config.js';

export interface Segment {
  sourceId: string;
  speaker: string;
  text: string;
}

export interface Observation {
  recording: boolean;
  title: string;
  segments: Segment[];
}

const clean = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();

/** "Name: text" (ASCII or full-width colon, name 1..40 chars) -> speaker + text; anything else -> no speaker. */
export function parseLine(line: string): { speaker: string; text: string } {
  const at = line.search(/[:：]/);
  const speaker = line.slice(0, at).trim();
  const text = line.slice(at + 1).trim();
  if (at < 1 || at > 40 || speaker === '' || text === '') return { speaker: '', text: line };
  return { speaker, text };
}

/**
 * Read the live meeting from the page. The meeting is the first root that contains the
 * "recording in progress" indicator; without one nothing is recording and nothing is read.
 * Throws on an invalid CSS selector (the session reports it as an error status).
 */
export function extract(doc: Document, selectors: Selectors): Observation {
  const roots: ParentNode[] = selectors.root ? [...doc.querySelectorAll(selectors.root)] : [doc];
  const root = roots.find((candidate) => candidate.querySelector(selectors.recording));
  if (!root) return { recording: false, title: '', segments: [] };
  const titleElement = selectors.title ? root.querySelector(selectors.title) : null;
  const segments = [...root.querySelectorAll(selectors.line)]
    .map((element, index) => ({
      sourceId: element.getAttribute('data-block-id') || `line-${index}`,
      ...parseLine(clean(element.textContent)),
    }))
    .filter((segment) => segment.text !== '');
  return { recording: true, title: clean(titleElement?.textContent) || clean(doc.title), segments };
}
