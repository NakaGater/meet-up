import type { JSX, AnchorHTMLAttributes, ButtonHTMLAttributes } from 'preact';
import { cx } from './cx.js';
import { Spinner } from './Spinner.js';

export type ButtonVariant = 'primary' | 'secondary' | 'accent' | 'danger' | 'danger-solid' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

/** `data-tone` is what styles.css reads; "secondary" is the plain button and has none. */
const TONE: Record<ButtonVariant, string | undefined> = {
  primary: 'primary',
  secondary: undefined,
  accent: 'yes',
  danger: 'danger',
  'danger-solid': 'danger-solid',
  ghost: 'ghost',
};

interface Look {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

// No variant is the secondary look, which carries no tone either: the table answers undefined for both.
const look = ({ variant, size = 'md' }: Look) => ({ 'data-tone': TONE[variant!], 'data-size': size === 'md' ? undefined : size });

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'size' | 'loading'> &
  Look & {
    /** A request is on its way: the button says so (aria-busy), shows a spinner and cannot be pressed again. */
    loading?: boolean;
  };

/** The one button of the product. Always `type="button"` unless it is a submit button. */
export function Button({ variant, size, loading = false, disabled, type = 'button', class: className, children, ...rest }: ButtonProps): JSX.Element {
  return (
    <button {...rest} type={type} class={cx('btn', className as string | undefined)} {...look({ variant, size })} disabled={disabled || loading} aria-busy={loading || undefined}>
      {loading && <Spinner decorative />}
      {children}
    </button>
  );
}

export type ButtonLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & Look;

/** A link that looks like a button (navigation, not an action). The address is passed in `...rest`, so it is the caller that vouches for it. */
export function ButtonLink({ variant, size, class: className, children, ...rest }: ButtonLinkProps): JSX.Element {
  return (
    <a {...rest} class={cx('btn', className as string | undefined)} {...look({ variant, size })}>
      {children}
    </a>
  );
}
