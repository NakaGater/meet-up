import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { cleanName, MAX_NAME } from '../../prefs.js';
import { Button } from '../../ui/Button.js';
import { TextField } from '../../ui/Field.js';
import { Stack } from '../../ui/Stack.js';
import { t } from '../../i18n/lang.js';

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
      <TextField id="display-name" label={t().app.nameLabel} autocomplete="nickname" maxLength={MAX_NAME} value={value} onInput={(event) => setValue((event.target as HTMLInputElement).value)} />
      <p>{t().app.nameNote}</p>
      <div class="row">
        <Button variant="primary" type="submit" disabled={cleanName(value) === ''}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
