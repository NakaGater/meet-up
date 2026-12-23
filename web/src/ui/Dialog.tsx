import type { ComponentChildren, JSX } from 'preact';
import { useRef } from 'preact/hooks';
import { useMount } from '../hooks.js';
import { XIcon } from './icons.js';
import { IconButton } from './IconButton.js';
import { cycleFocus } from './focus.js';
import { t } from '../i18n/lang.js';

export interface DialogProps {
  title: string;
  onClose(): void;
  children: ComponentChildren;
}

/**
 * A modal dialog: takes the focus when it opens, keeps Tab inside, closes with Esc, the × button or a click
 * on the backdrop, and hands the focus back to where it was.
 */
export function Dialog({ title, onClose, children }: DialogProps): JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  useMount(() => {
    const opener = document.activeElement as HTMLElement;
    (box.current as HTMLElement).focus();
    return () => opener.focus();
  });
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') onClose();
    if (event.key === 'Tab') cycleFocus(box.current as HTMLElement, event);
  };
  return (
    <div class="scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div class="dialog" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box} onKeyDown={onKeyDown}>
        <h2>
          {title}
          <IconButton label={t().common.close} onClick={onClose}>
            {XIcon}
          </IconButton>
        </h2>
        {children}
      </div>
    </div>
  );
}
