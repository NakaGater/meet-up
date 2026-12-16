/**
 * The meeting's overall summary: shown as written by the AI, editable in place (a human edit locks it, so
 * the AI stops overwriting it) and, while locked, handed back to the AI with one button.
 */
import type { JSX } from 'preact';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import { useRef, useState } from 'preact/hooks';
import { useMount, useRestoreFocus } from '../../hooks.js';
import { MAX_DETAIL } from '../../../../src/core/board.js';
import type { Ctx } from '../ctx.js';
import { TEXT } from '../../store.js';
import { EditIcon, LockIcon } from '../icons.js';

/** The form: opens on the current words, focused; saving locks the summary against the AI. */
function Editor({ ctx, onDone }: { ctx: Ctx; onDone: () => void }): JSX.Element {
  const { store, model } = ctx;
  const [text, setText] = useState(model.meeting.summary);
  // The summary the user started from: the server has no version for it, so a change by someone else is caught here.
  const base = useRef(model.meeting.summary);
  const [saving, setSaving] = useState(false);
  const [newer, setNewer] = useState<string | undefined>();
  const field = useRef<HTMLTextAreaElement>(null);
  useMount(() => (field.current as HTMLTextAreaElement).focus());
  const save = async (event: Event): Promise<void> => {
    event.preventDefault();
    const current = (store.getState().board as BoardSnapshot).meeting.summary;
    if (current !== base.current) {
      // Someone else changed it meanwhile: keep the user's words, show the alert, and let the next save overwrite knowingly.
      base.current = current;
      setNewer(current);
      store.notify(TEXT.conflict, 'alert');
      return;
    }
    setSaving(true);
    const result = await store.execute({ op: 'set_summary', summary: text.trim() });
    setSaving(false);
    if (result.status === 'ok') onDone();
  };
  return (
    <form class="editform" aria-label="要約の編集" onSubmit={(event) => void save(event)} onKeyDown={(event) => event.key === 'Escape' && onDone()}>
      <textarea aria-label="要約" ref={field} rows={5} maxLength={MAX_DETAIL} value={text} onInput={(event) => setText((event.target as HTMLTextAreaElement).value)} />
      {newer !== undefined && (
        <div class="ef" role="group" aria-label="他の参加者の変更">
          <p class="hint">他の参加者が先に保存した要約です。保存すると、あなたの入力で上書きされます。</p>
          <p class="hint">{newer}</p>
          <button
            type="button"
            class="btn"
            onClick={() => {
              setText(newer);
              setNewer(undefined);
            }}
          >
            最新の内容を取り込む
          </button>
        </div>
      )}
      <p class="hint">保存すると、AI はこの要約を書き換えなくなります。</p>
      <div class="row">
        <button type="submit" class="btn" data-tone="primary" disabled={saving || text.trim() === ''}>
          保存
        </button>
        <button type="button" class="btn" onClick={onDone}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

export function Summary({ ctx }: { ctx: Ctx }): JSX.Element {
  const { store, model } = ctx;
  const { summary, summaryLocked } = model.meeting;
  const [editing, setEditing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  useRestoreFocus(editing && !model.replaying, () => opener.current);
  if (editing && !model.replaying) {
    return (
      <div class="summary" role="group" aria-label="全体の要約">
        <Editor ctx={ctx} onDone={() => setEditing(false)} />
      </div>
    );
  }
  return (
    <div class="summary" role="group" aria-label="全体の要約">
      <p class="gist">{summary}</p>
      {summaryLocked && (
        <p class="slock">
          {LockIcon}
          <span>人が編集した要約です。AI は書き換えません</span>
        </p>
      )}
      {!model.replaying && (
        <div class="row">
          <button type="button" class="btn" data-tone="ghost" ref={opener} onClick={() => setEditing(true)}>
            {EditIcon}
            要約を編集
          </button>
          {summaryLocked && (
            <button type="button" class="btn" data-tone="ghost" title="要約の更新を AI に任せます" onClick={() => void store.execute({ op: 'unlock_summary' })}>
              AI に任せる
            </button>
          )}
        </div>
      )}
    </div>
  );
}
