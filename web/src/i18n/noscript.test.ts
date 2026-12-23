import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Without JavaScript nothing can tell the language of the reader: the board's page says it in both.
describe('the board page without JavaScript', () => {
  it('says in Japanese, then in English, that it needs JavaScript', () => {
    const page = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    expect(page).toContain('<noscript>このページの表示には JavaScript が必要です。<span lang="en">This page needs JavaScript.</span></noscript>');
  });
});

describe('the account page without JavaScript', () => {
  it('says it in both languages too', () => {
    const page = readFileSync(new URL('../../account.html', import.meta.url), 'utf8');
    expect(page).toContain('<noscript>このページの表示には JavaScript が必要です。<span lang="en">This page needs JavaScript.</span></noscript>');
  });
});
