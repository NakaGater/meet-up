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
import { Button } from '../../ui/Button.js';
import { TextArea } from '../../ui/Field.js';
import { t } from '../../i18n/lang.js';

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
    <form class="editform" aria-label={t().summary.form} onSubmit={(event) => void save(event)} onKeyDown={(event) => event.key === 'Escape' && onDone()}>
      <TextArea aria-label={t().summary.label} ref={field} rows={5} maxLength={MAX_DETAIL} value={text} onInput={(event) => setText((event.target as HTMLTextAreaElement).value)} />
      {newer !== undefined && (
        <div class="ef" role="group" aria-label={t().common.otherChange}>
          <p class="hint">{t().summary.overwrite}</p>
          <p class="hint">{newer}</p>
          <Button onClick={() => {
              setText(newer);
              setNewer(undefined);
            }}>
            {t().common.adoptLatest}
          </Button>
        </div>
      )}
      <p class="hint">{t().summary.lockWarning}</p>
      <div class="row">
        <Button variant="primary" type="submit" disabled={saving || text.trim() === ''}>
          {t().common.save}
        </Button>
        <Button onClick={onDone}>
          {t().common.cancel}
        </Button>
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
      <div class="summary" role="group" aria-label={t().common.summary}>
        <Editor ctx={ctx} onDone={() => setEditing(false)} />
      </div>
    );
  }
  return (
    <div class="summary" role="group" aria-label={t().common.summary}>
      <p class="gist">{summary}</p>
      {summaryLocked && (
        <p class="slock">
          {LockIcon}
          <span>{t().summary.locked}</span>
        </p>
      )}
      {!model.replaying && (
        <div class="row">
          <Button variant="ghost" ref={opener} onClick={() => setEditing(true)}>
            {EditIcon}
            {t().summary.edit}
          </Button>
          {summaryLocked && (
            <Button variant="ghost" title={t().summary.unlockTitle} onClick={() => void store.execute({ op: 'unlock_summary' })}>
              {t().summary.unlock}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
