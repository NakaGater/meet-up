import type { ComponentChildren, JSX } from 'preact';

export type BannerTone = 'info' | 'warning' | 'danger' | 'inverse';

/** `data-tone` is what styles.css reads; "warning" is the default look and has none. */
const TONE: Record<BannerTone, string | undefined> = { info: 'quiet', warning: undefined, danger: 'danger', inverse: 'replay' };

/**
 * A standing notice across the page (under the top bar). `role` says how urgently it is announced: `status` politely,
 * `alert` at once. With nothing inside it takes no space.
 */
export function Banner({ tone, role = 'status', children }: { tone: BannerTone; role?: 'status' | 'alert'; children?: ComponentChildren }): JSX.Element {
  return (
    <div class="banner" data-tone={TONE[tone]} role={role}>
      {children}
    </div>
  );
}

export type NoticeTone = 'info' | 'warning' | 'danger' | 'success';

/** A short message inside a section: what went wrong, or what happened. Colour plus the weight of the type; the words carry the meaning. */
export function Notice({ tone, role, children }: { tone: NoticeTone; role?: 'status' | 'alert'; children?: ComponentChildren }): JSX.Element {
  return (
    <p class="ui-notice" data-tone={tone} role={role}>
      {children}
    </p>
  );
}
