import type { ComponentChildren, JSX } from 'preact';
import { Button } from './Button.js';
import { Stack } from './Stack.js';
import { t } from '../i18n/lang.js';

export interface ConfirmGroupProps {
  /** Names the group for assistive technology (usually the question). */
  label: string;
  /** What the confirming button says it will do. */
  confirmLabel: string;
  cancelLabel?: string;
  /** How the confirming button looks: `danger-solid` (the default) for a deletion, `danger` for a milder undoable one, `primary` otherwise. */
  confirmVariant?: 'primary' | 'danger' | 'danger-solid';
  /** Drawn as a panel of its own (a danger-tinted frame) rather than inline. */
  framed?: boolean;
  busy?: boolean;
  /** The confirming button cannot be pressed yet (for example until a word is typed). */
  disabled?: boolean;
  onConfirm(): void;
  onCancel(): void;
  /** The question and anything the person needs to know before saying yes. */
  children: ComponentChildren;
}

/** The second step of a two-step action: the question, then "do it" or "never mind". */
export function ConfirmGroup({ label, confirmLabel, cancelLabel = t().common.never, confirmVariant = 'danger-solid', framed = false, busy = false, disabled = false, onConfirm, onCancel, children }: ConfirmGroupProps): JSX.Element {
  return (
    <div role="group" aria-label={label} class="ui-confirm" data-framed={framed || undefined}>
      {children}
      <Stack direction="row" wrap align="center" gap={6}>
        <Button variant={confirmVariant} disabled={busy || disabled} onClick={onConfirm}>
          {confirmLabel}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </Button>
      </Stack>
    </div>
  );
}
