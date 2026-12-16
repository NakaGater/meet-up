// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { hasModifier, isTyping } from './keys.js';

describe('isTyping', () => {
  it.each(['input', 'textarea', 'select'])('is true in a %s', (tag) => {
    expect(isTyping({ target: document.createElement(tag) })).toBe(true);
  });
  it('is true in editable text', () => {
    expect(isTyping({ target: { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget })).toBe(true);
  });
  it('is false elsewhere', () => {
    expect(isTyping({ target: document.createElement('button') })).toBe(false);
    expect(isTyping({ target: document.body })).toBe(false);
    expect(isTyping({ target: { tagName: 'DIV', isContentEditable: false } as unknown as EventTarget })).toBe(false);
    expect(isTyping({ target: document })).toBe(false);
    expect(isTyping({ target: null })).toBe(false);
  });
});

describe('hasModifier', () => {
  const none = { ctrlKey: false, metaKey: false, altKey: false };
  it('detects ctrl, meta and alt', () => {
    expect(hasModifier(none)).toBe(false);
    expect(hasModifier({ ...none, ctrlKey: true })).toBe(true);
    expect(hasModifier({ ...none, metaKey: true })).toBe(true);
    expect(hasModifier({ ...none, altKey: true })).toBe(true);
  });
});
