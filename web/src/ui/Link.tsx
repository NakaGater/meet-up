import type { JSX, AnchorHTMLAttributes } from 'preact';
import { cx } from './cx.js';

export type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  /** Opens in a new tab, safely (no opener, no referrer). */
  external?: boolean;
};

/** A text link. The address comes in `...rest`: the caller (not this component) is responsible for it being one it trusts. */
export function Link({ external = false, class: className, children, ...rest }: LinkProps): JSX.Element {
  const newTab = external ? { target: '_blank', rel: 'noopener noreferrer' } : {};
  return (
    <a {...rest} {...newTab} class={cx('ui-link', className as string | undefined)}>
      {children}
    </a>
  );
}
