import type { JSX } from 'preact';

/** A turning ring. On its own it is announced (role=status + label); inside a control (`decorative`) the control says it is busy. */
export function Spinner({ label = '読み込み中', decorative = false }: { label?: string; decorative?: boolean }): JSX.Element {
  if (decorative) return <span class="ui-spinner" aria-hidden="true" />;
  return <span class="ui-spinner" role="status" aria-label={label} />;
}
