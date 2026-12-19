import type { ComponentChildren, JSX, ButtonHTMLAttributes } from 'preact';
import { cx } from './cx.js';

type Native = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'label'>;

export type IconButtonProps = Native & {
  /** What the button does, in words: an icon alone has no name. */
  label: string;
  children: ComponentChildren;
};

/** A small square button with an icon only (close, dismiss). At least 24 x 24 CSS px. */
export function IconButton({ label, type = 'button', class: className, children, ...rest }: IconButtonProps): JSX.Element {
  return (
    <button {...rest} type={type} class={cx('xbtn', className as string | undefined)} aria-label={label}>
      {children}
    </button>
  );
}

export type ToolbarButtonProps = Native & {
  /** The accessible name (the visible text, if any, may be shorter). */
  label: string;
  /** Only an icon: a square button; otherwise the icon is followed by a word. */
  iconOnly?: boolean;
  children: ComponentChildren;
};

/** A button of the top bar's toolbar. Pass `aria-pressed` / `aria-expanded` for a toggle. */
export function ToolbarButton({ label, iconOnly = false, type = 'button', class: className, children, ...rest }: ToolbarButtonProps): JSX.Element {
  return (
    <button {...rest} type={type} class={cx('tbtn', className as string | undefined)} data-icon={iconOnly || undefined} aria-label={label}>
      {children}
    </button>
  );
}
