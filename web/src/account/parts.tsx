/**
 * What the sections of the account screen share: running a task once, a request on its way, the words of a
 * failure, and the two-step button.
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { Action } from './account.js';
import type { Result } from './client.js';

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
    <p class="acct-problem" role="alert">
      {text}
    </p>
  );
}

export type Refused = (action: Action, result: Result<unknown> & { ok: false }) => string | undefined;

/** Two-step button: the first press asks, the second does it. `explain` is what the person is told before. */
export function Confirm({ label, question, confirmLabel, busy, onConfirm, onAsk, disabled = false, children }: { label: string; question: string; confirmLabel: string; busy: boolean; onConfirm(): void; /** The first press. */ onAsk?(): void; disabled?: boolean; children?: ComponentChildren }): JSX.Element {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button
        type="button"
        class="btn"
        data-tone="danger"
        onClick={() => {
          setAsking(true);
          onAsk?.();
        }}
      >
        {label}
      </button>
    );
  }
  return (
    <div class="acct-confirm" role="group" aria-label={question}>
      <p>{question}</p>
      {children}
      <div class="acct-row">
        <button type="button" class="btn" data-tone="danger-solid" disabled={busy || disabled} onClick={onConfirm}>
          {confirmLabel}
        </button>
        <button type="button" class="btn" disabled={busy} onClick={() => setAsking(false)}>
          やめる
        </button>
      </div>
    </div>
  );
}

