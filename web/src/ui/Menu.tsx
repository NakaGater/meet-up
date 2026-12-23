import type { ComponentChildren, JSX, ButtonHTMLAttributes } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { useMount } from '../hooks.js';
import { ToolbarButton } from './IconButton.js';
import { stepFocus } from './focus.js';

const STEP = new Map([
  ['ArrowDown', 1],
  ['ArrowUp', -1],
]);

export interface MenuButtonProps {
  /** The name of the icon button that opens the menu. */
  label: string;
  /** The name of the open menu (defaults to the button's). */
  menuLabel?: string;
  icon: ComponentChildren;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** The entries, made when the menu is open. `close` closes it and hands the focus back to the button. */
  children(close: () => void): ComponentChildren;
}

/**
 * An icon button that opens a menu. Opens with the focus on the first entry; Up / Down move (and wrap); Esc or picking
 * an entry closes it and returns the focus to the button; a click or the focus going elsewhere closes it too.
 */
export function MenuButton({ label, menuLabel = label, icon, open, onOpenChange, children }: MenuButtonProps): JSX.Element {
  const wrap = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const menu = (wrap.current as HTMLElement).querySelector('[role="menu"]');
    if (menu) stepFocus(menu, 1);
  }, [open, menuLabel]);
  // The element comes from the event where there is one: or is the one of the mount: an event may still arrive as the menu is taken off the page, when the ref is empty already.
  const closeIfOutside = (within: Element, target: EventTarget | null): void => {
    if (!within.contains(target as Node)) onOpenChange(false);
  };
  useMount(() => {
    const within = wrap.current as HTMLElement;
    const listen = (event: MouseEvent): void => closeIfOutside(within, event.target);
    document.addEventListener('mousedown', listen);
    return () => document.removeEventListener('mousedown', listen);
  });
  const close = (): void => {
    onOpenChange(false);
    (toggle.current as HTMLElement).focus();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const step = STEP.get(event.key);
    if (event.key === 'Escape') close();
    if (step) {
      event.preventDefault();
      stepFocus(event.currentTarget as Element, step);
    }
  };
  return (
    <div class="menuwrap" ref={wrap} onFocusOut={(event) => event.relatedTarget && closeIfOutside(event.currentTarget, event.relatedTarget)}>
      <ToolbarButton iconOnly ref={toggle} label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => onOpenChange(!open)}>
        {icon}
      </ToolbarButton>
      {open && (
        <div class="menu" role="menu" aria-label={menuLabel} onKeyDown={onKeyDown}>
          {children(close)}
        </div>
      )}
    </div>
  );
}

export type MenuItemProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'type' | 'checked'> & {
  /** Given for an entry that is one choice of several: whether it is the one in use. */
  checked?: boolean;
};

/** One entry of a menu. */
export function MenuItem({ children, checked, ...rest }: MenuItemProps): JSX.Element {
  return (
    <button {...rest} type="button" role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked}>
      {children}
    </button>
  );
}

/** A line between groups of entries. */
export function MenuSeparator(): JSX.Element {
  return <hr />;
}
