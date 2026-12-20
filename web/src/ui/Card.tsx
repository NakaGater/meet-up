import type { JSX, HTMLAttributes } from 'preact';
import { cx } from './cx.js';

export type CardProps = HTMLAttributes<HTMLElement> & {
  as?: 'div' | 'section' | 'article' | 'li';
};

/** A surface that groups related content (a section of the account screen, a panel of a dialog). */
export function Card({ as: Tag = 'div', class: className, children, ...rest }: CardProps): JSX.Element {
  return (
    <Tag {...(rest as object)} class={cx('ui-card', className as string | undefined)}>
      {children}
    </Tag>
  );
}
