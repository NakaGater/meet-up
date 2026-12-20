/**
 * What the sections of the account screen share: running a task once, a request on its way, the words of a
 * failure, and the two-step button.
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { Action } from './account.js';
import type { Result } from './client.js';
import { Notice } from '../ui/Banner.js';
import { Button } from '../ui/Button.js';
import { ConfirmGroup } from '../ui/ConfirmGroup.js';

/** Runs `task` once, when the component first shows. */
export function useOnce(task: () => void): void {
  // Stryker disable next-line ArrayDeclaration: an array that never changes is the same as an empty one
  useEffect(task, []);
}

/** `busy` is true while a request the person made is on its way: whatever it triggers is disabled, so that it is not sent twice. */
export function useBusy(): [boolean, (task: () => Promise<void>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  return [
    busy,
    async (task) => {
      setBusy(true);
      try {
        await task();
      } finally {
        setBusy(false);
      }
    },
  ];
}

export function Problem({ text }: { text: string }): JSX.Element {
  return (
    <Notice tone="danger" role="alert">
      {text}
    </Notice>
  );
}

export type Refused = (action: Action, result: Result<unknown> & { ok: false }) => string | undefined;

/** Two-step button: the first press asks, the second does it. `explain` is what the person is told before. */
export function Confirm({ label, question, confirmLabel, busy, onConfirm, onAsk, disabled = false, children }: { label: string; question: string; confirmLabel: string; busy: boolean; onConfirm(): void; /** The first press. */ onAsk?(): void; disabled?: boolean; children?: ComponentChildren }): JSX.Element {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button
        variant="danger"
        onClick={() => {
          setAsking(true);
          onAsk?.();
        }}
      >
        {label}
      </Button>
    );
  }
  return (
    <ConfirmGroup label={question} framed confirmLabel={confirmLabel} busy={busy} disabled={disabled} onConfirm={onConfirm} onCancel={() => setAsking(false)}>
      <p>{question}</p>
      {children}
    </ConfirmGroup>
  );
}
