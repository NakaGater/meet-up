import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { BoardSnapshot } from '../../../src/core/types.js';
import { KIND_LABEL, deletedItems } from '../state.js';
import type { Actions } from './Board.js';

interface Props {
  board: BoardSnapshot;
  canEdit: boolean;
  actions: Actions;
}

/** Collapsible list of the deleted items of the board; editors can restore them. Absent while nothing is deleted. */
export function Deleted({ board, canEdit, actions }: Props): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const items = deletedItems(board);
  if (items.length === 0) return null;
  return (
    <section class="card deleted" aria-label="削除済み">
      <button type="button" class="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        削除済み ({items.length})
      </button>
      {open && (
        <ul class="items">
          {items.map((item) => (
            <li key={item.id} class="item" aria-label={item.text} data-status="deleted">
              <div class="item-main">
                <span class="chip">{KIND_LABEL[item.kind]}</span>
                <span class="item-text">{item.text}</span>
              </div>
              {canEdit && (
                <div class="item-actions">
                  <button
                    type="button"
                    onClick={() =>
                      void actions.quick({ op: 'restore', id: item.id, baseVersion: item.version }, () =>
                        actions.notify({ text: `「${item.text}」を復元しました` }),
                      )
                    }
                  >
                    復元
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
