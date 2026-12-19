import type { JSX, HTMLAttributes } from 'preact';
import { cx } from './cx.js';

export type Space = 2 | 4 | 6 | 8 | 12 | 16 | 20 | 24 | 32;
export type StackProps = HTMLAttributes<HTMLElement> & {
  direction?: 'column' | 'row';
  /** A spacing token (px). */
  gap?: Space;
  wrap?: boolean;
  align?: 'start' | 'center' | 'end' | 'stretch';
  as?: 'div' | 'ul' | 'ol' | 'span' | 'p';
};

/** Lays its children out in a column or a row with a token gap (styles.css `.ui-stack[data-gap]`). */
export function Stack({ direction = 'column', gap = 8, wrap = false, align, as: Tag = 'div', class: className, children, ...rest }: StackProps): JSX.Element {
  return (
    <Tag {...(rest as object)} class={cx('ui-stack', className as string | undefined)} data-direction={direction} data-gap={gap} data-wrap={wrap || undefined} data-align={align}>
      {children}
    </Tag>
  );
}
