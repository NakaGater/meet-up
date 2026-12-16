// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cycleFocus, focusables, stepFocus } from './focus.js';

function build(): HTMLElement {
  const box = document.createElement('div');
  box.tabIndex = -1;
  for (const [tag, id, disabled] of [
    ['button', 'a', false],
    ['input', 'b', false],
    ['button', 'off', true],
    ['select', 'c', false],
    ['textarea', 'd', false],
    ['span', 'text', false],
  ] as const) {
    const element = document.createElement(tag);
    element.id = id;
    if (disabled) element.setAttribute('disabled', '');
    box.append(element);
  }
  document.body.append(box);
  return box;
}
const tab = (shiftKey: boolean) => {
  const event = { shiftKey, prevented: false, preventDefault: () => void (event.prevented = true) };
  return event;
};
const active = (): string => (document.activeElement as HTMLElement).id;
afterEach(() => document.body.replaceChildren());

describe('focusables', () => {
  it('lists the enabled controls in order', () => {
    expect(focusables(build()).map((element) => element.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('cycleFocus', () => {
  it('wraps from the last control to the first', () => {
    const box = build();
    (box.querySelector('#d') as HTMLElement).focus();
    const event = tab(false);
    cycleFocus(box, event);
    expect(active()).toBe('a');
    expect(event.prevented).toBe(true);
  });
  it('wraps backwards from the first control to the last', () => {
    const box = build();
    (box.querySelector('#a') as HTMLElement).focus();
    const event = tab(true);
    cycleFocus(box, event);
    expect(active()).toBe('d');
    expect(event.prevented).toBe(true);
  });
  it('goes to the last control with Shift+Tab from the container itself, to the first with Tab', () => {
    const box = build();
    box.focus();
    cycleFocus(box, tab(true));
    expect(active()).toBe('d');
    box.focus();
    cycleFocus(box, tab(false));
    expect(active()).toBe('a');
  });
  it('leaves Tab alone in the middle', () => {
    const box = build();
    (box.querySelector('#b') as HTMLElement).focus();
    for (const shift of [false, true]) {
      const event = tab(shift);
      cycleFocus(box, event);
      expect(active()).toBe('b');
      expect(event.prevented).toBe(false);
    }
    (box.querySelector('#a') as HTMLElement).focus();
    cycleFocus(box, tab(false));
    expect(active()).toBe('a');
    (box.querySelector('#d') as HTMLElement).focus();
    cycleFocus(box, tab(true));
    expect(active()).toBe('d');
  });
});

describe('stepFocus', () => {
  it('moves forwards and backwards, wrapping around', () => {
    const box = build();
    stepFocus(box, 1);
    expect(active()).toBe('a');
    stepFocus(box, 1);
    expect(active()).toBe('b');
    stepFocus(box, -1);
    stepFocus(box, -1);
    expect(active()).toBe('d');
    stepFocus(box, 1);
    expect(active()).toBe('a');
  });
});
