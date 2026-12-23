import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { MAX_TEXT } from '../../../../src/core/board.js';
import type { ItemKind } from '../../../../src/core/types.js';
import { FIELD_LABEL, KIND_LABEL } from '../../labels.js';
import type { Ctx } from '../ctx.js';
import { PlusIcon } from '../icons.js';
import { Button } from '../../ui/Button.js';
import { Input, Select } from '../../ui/Field.js';
import { t } from '../../i18n/lang.js';

/** What can be added under a card of each kind (one rule for the outline, the map and the focus). */
export const CHILD_KINDS: Partial<Record<ItemKind, readonly ItemKind[]>> = {
  topic: ['issue', 'open_question', 'action_item', 'fact', 'risk', 'parking', 'note'],
  issue: ['option', 'open_question', 'action_item', 'fact', 'risk', 'parking', 'note'],
  option: ['pro', 'con'],
};

export interface AddFormProps {
  ctx: Ctx;
  /** Where the new card goes ('' = not under anything). */
  parentId: string;
  /** Kinds offered, the first one preselected. */
  kinds: readonly ItemKind[];
  /** Accessible name, e.g. 「議題 1 に追加」. */
  label: string;
  /** Called when the form is closed again (saved or cancelled), e.g. to give the keyboard back to the surrounding view. */
  onClose?: () => void;
}

/** A small "add" button that unfolds into kind + text; the new card is selected so its toolbar is at hand. */
export function AddForm({ ctx, parentId, kinds, label, onClose }: AddFormProps): JSX.Element | null {
  const { store, model } = ctx;
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState(kinds[0] as ItemKind);
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), [open]);
  if (model.replaying) return null;
  if (!open) {
    return (
      <Button variant="ghost" class="addbar" aria-label={label} onClick={() => setOpen(true)}>
        {PlusIcon}
        {t().common.add}
      </Button>
    );
  }
  const close = (): void => {
    setOpen(false);
    onClose?.();
  };
  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    const result = await store.execute({ op: 'add', kind, text: text.trim(), parentId });
    if (result.status !== 'ok') return;
    setText('');
    close();
    store.select([(result.item as { id: string }).id]);
  };
  return (
    <form class="addform" aria-label={label} onSubmit={(event) => void submit(event)} onKeyDown={(event) => event.key === 'Escape' && close()}>
      <Select aria-label={t().edit.kind} value={kind} onChange={(event) => setKind((event.target as HTMLSelectElement).value as ItemKind)}>
        {kinds.map((option) => (
          <option key={option} value={option}>
            {KIND_LABEL[option]}
          </option>
        ))}
      </Select>
      <Input type="text" aria-label={FIELD_LABEL.text} ref={input} maxLength={MAX_TEXT} value={text} onInput={(event) => setText((event.target as HTMLInputElement).value)} />
      <Button variant="primary" type="submit" disabled={text.trim() === ''}>
        {t().common.add}
      </Button>
      <Button onClick={close}>
        {t().common.cancel}
      </Button>
    </form>
  );
}
