import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { cleanName, MAX_NAME } from '../../prefs.js';

export interface NameFormProps {
  /** Accessible name of the form. */
  title: string;
  initial: string;
  submitLabel: string;
  onSubmit(name: string): void;
}

/** Asks for the display name shown to the other participants (avatar, cursor, "edited by"). */
export function NameForm({ title, initial, submitLabel, onSubmit }: NameFormProps): JSX.Element {
  const [value, setValue] = useState(initial);
  const submit = (event: Event): void => {
    event.preventDefault();
    onSubmit(cleanName(value));
  };
  return (
    <form aria-label={title} onSubmit={submit}>
      <div class="field">
        <label for="display-name">表示名</label>
        <input id="display-name" type="text" autocomplete="nickname" maxLength={MAX_NAME} value={value} onInput={(event) => setValue((event.target as HTMLInputElement).value)} />
      </div>
      <p>ほかの参加者に、アバターや編集者名として表示されます。</p>
      <div class="row">
        <button type="submit" class="btn" data-tone="primary" disabled={cleanName(value) === ''}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
