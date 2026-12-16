import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { MAX_TEXT } from '../../../../src/core/board.js';
import type { ItemKind } from '../../../../src/core/types.js';
import { KIND_LABEL } from '../../labels.js';
import type { Ctx } from '../ctx.js';
import { PlusIcon } from '../icons.js';

export interface AddFormProps {
  ctx: Ctx;
  /** Where the new card goes ('' = not under anything). */
  parentId: string;
  /** Kinds offered, the first one preselected. */
  kinds: readonly ItemKind[];
  /** Accessible name, e.g. 「議題 1 に追加」. */
  label: string;
}

/** A small "add" button that unfolds into kind + text; the new card is selected so its toolbar is at hand. */
export function AddForm({ ctx, parentId, kinds, label }: AddFormProps): JSX.Element | null {
  const { store, model } = ctx;
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState(kinds[0] as ItemKind);
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), [open]);
  if (model.replaying) return null;
  if (!open) {
    return (
      <button type="button" class="btn addbar" data-tone="ghost" aria-label={label} onClick={() => setOpen(true)}>
        {PlusIcon}
        追加
      </button>
    );
  }
  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    const result = await store.execute({ op: 'add', kind, text: text.trim(), parentId });
    if (result.status !== 'ok') return;
    setText('');
    setOpen(false);
    store.select([(result.item as { id: string }).id]);
  };
  return (
    <form class="addform" aria-label={label} onSubmit={(event) => void submit(event)} onKeyDown={(event) => event.key === 'Escape' && setOpen(false)}>
      <select aria-label="種類" value={kind} onChange={(event) => setKind((event.target as HTMLSelectElement).value as ItemKind)}>
        {kinds.map((option) => (
          <option key={option} value={option}>
            {KIND_LABEL[option]}
          </option>
        ))}
      </select>
      <input type="text" aria-label="内容" ref={input} maxLength={MAX_TEXT} value={text} onInput={(event) => setText((event.target as HTMLInputElement).value)} />
      <button type="submit" class="btn" data-tone="primary" disabled={text.trim() === ''}>
        追加
      </button>
      <button type="button" class="btn" onClick={() => setOpen(false)}>
        キャンセル
      </button>
    </form>
  );
}
