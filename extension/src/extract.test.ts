// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SELECTORS, type Selectors } from './config.js';
import { extract, parseLine } from './extract.js';

const selectors: Selectors = { root: '.meeting', recording: '.rec', line: '.line', title: '.title' };
const NOTHING = { recording: false, title: '', segments: [] };

beforeEach(() => {
  document.title = 'Tab title';
  document.body.innerHTML = '';
});

describe('parseLine', () => {
  it.each([
    ['Alice: hello there', 'Alice', 'hello there'],
    ['田中：こんにちは', '田中', 'こんにちは'],
    [' Bob :hi: again ', 'Bob', 'hi: again'],
    ['x:y', 'x', 'y'],
    [`${'n'.repeat(40)}: at the limit`, 'n'.repeat(40), 'at the limit'],
  ])('splits %j into speaker and text', (line, speaker, text) => {
    expect(parseLine(line)).toEqual({ speaker, text });
  });

  it.each([
    'no speaker here',
    ': leading colon',
    '  : blank name',
    'trailing colon:',
    'blank text:   ',
    `${'n'.repeat(41)}: name too long`,
    '',
  ])('keeps %j whole without a speaker', (line) => {
    expect(parseLine(line)).toEqual({ speaker: '', text: line });
  });
});

describe('extract', () => {
  it('reports nothing when no meeting block exists', () => {
    document.body.innerHTML = '<div class="rec"></div><div class="line">stray</div>';
    expect(extract(document, selectors)).toEqual(NOTHING);
  });

  it('reports nothing when the meeting block is not recording', () => {
    document.body.innerHTML = '<div class="meeting"><div class="title">T</div><div class="line">old line</div></div>';
    expect(extract(document, selectors)).toEqual(NOTHING);
  });

  it('reads title and transcript lines of the recording block', () => {
    document.body.innerHTML = `
      <div class="meeting">
        <div class="title">  Weekly
           sync </div>
        <button class="rec">Stop</button>
        <div class="line" data-block-id="b1">Alice:  first
          line</div>
        <div class="line">   </div>
        <div class="line">no speaker</div>
        <div class="line" data-block-id="">Bob： third</div>
      </div>`;
    expect(extract(document, selectors)).toEqual({
      recording: true,
      title: 'Weekly sync',
      segments: [
        { sourceId: 'b1', speaker: 'Alice', text: 'first line' },
        { sourceId: 'line-2', speaker: '', text: 'no speaker' },
        { sourceId: 'line-3', speaker: 'Bob', text: 'third' },
      ],
    });
  });

  it('picks the block that is recording and ignores other blocks and outside lines', () => {
    document.body.innerHTML = `
      <div class="line">outside</div>
      <div class="meeting"><div class="title">Old</div><div class="line">old line</div></div>
      <div class="meeting"><div class="title">Now</div><i class="rec"></i><div class="line">live line</div></div>`;
    expect(extract(document, selectors)).toEqual({
      recording: true,
      title: 'Now',
      segments: [{ sourceId: 'line-0', speaker: '', text: 'live line' }],
    });
  });

  it.each([
    ['there is no title element', '<i class="rec"></i>'],
    ['the title element is blank', '<div class="title">  </div><i class="rec"></i>'],
  ])('falls back to the tab title when %s', (_case, inner) => {
    document.title = '  Tab   title ';
    document.body.innerHTML = `<div class="meeting">${inner}</div>`;
    expect(extract(document, selectors)).toEqual({ recording: true, title: 'Tab title', segments: [] });
  });

  it('uses the whole page as root and the tab title when those selectors are empty', () => {
    document.body.innerHTML = '<i class="rec"></i><div class="title">ignored</div><div class="line">a line</div>';
    expect(extract(document, { ...selectors, root: '', title: '' })).toEqual({
      recording: true,
      title: 'Tab title',
      segments: [{ sourceId: 'line-0', speaker: '', text: 'a line' }],
    });
  });

  it('throws on an invalid selector so the caller can surface it', () => {
    document.body.innerHTML = '<div class="meeting"><i class="rec"></i></div>';
    expect(() => extract(document, { ...selectors, line: '((' })).toThrow();
  });

  it('works with the default selectors on the DOM shape they assume', () => {
    document.body.innerHTML = `
      <div class="notion-transcription-block" data-block-id="m1">
        <div placeholder="New meeting">Kickoff</div>
        <div role="button" aria-label="Stop recording"></div>
        <div class="notion-text-block" data-block-id="t1">Alice: hello</div>
      </div>`;
    expect(extract(document, DEFAULT_SELECTORS)).toEqual({
      recording: true,
      title: 'Kickoff',
      segments: [{ sourceId: 't1', speaker: 'Alice', text: 'hello' }],
    });
  });
});
