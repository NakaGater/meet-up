import type { JSX } from 'preact';
import { cx } from './cx.js';
import { PRODUCT_NAME } from './brand.js';

/** The app mark: a page of lines. Decorative; the name next to it (or the page title) carries the meaning. */
export const BrandMark: JSX.Element = (
  <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="2" y="3" width="20" height="18" rx="5" fill="none" stroke="currentColor" stroke-width="2" />
    <path d="M7 9h10M7 13h6M7 17h8" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
  </svg>
);

/** The mark alone (`brand` in the board's top bar) or the mark with the product name (`wordmark`). */
export function Wordmark({ markOnly = false, class: className }: { markOnly?: boolean; class?: string }): JSX.Element {
  if (markOnly) return <span class={cx('brand', className)}>{BrandMark}</span>;
  return (
    <span class={cx('wordmark', className)}>
      {BrandMark}
      <span class="wordmark-name">{PRODUCT_NAME}</span>
    </span>
  );
}
