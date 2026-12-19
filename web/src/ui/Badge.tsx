import type { ComponentChildren, JSX } from 'preact';

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger';

/** `data-tone` is what styles.css reads (the board's own words for them). */
const TONE: Record<BadgeTone, string> = { neutral: 'lock', success: 'ok', warning: 'low', danger: 'unanswered' };

/** A small status mark. Colour is never the only carrier: give it words (or an icon plus visually hidden words) as children. */
export function Badge({ tone, title, children }: { tone: BadgeTone; title?: string; children?: ComponentChildren }): JSX.Element {
  return (
    <span class="bd" data-tone={TONE[tone]} title={title}>
      {children}
    </span>
  );
}
