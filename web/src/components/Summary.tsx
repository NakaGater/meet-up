import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { BoardSnapshot } from '../../../src/core/types.js';
import type { Actions } from './Board.js';

interface Props {
  meeting: BoardSnapshot['meeting'];
  canEdit: boolean;
  actions: Actions;
}

export function Summary({ meeting, canEdit, actions }: Props): JSX.Element {
  // `draft` is undefined while not editing; incoming updates never touch it.
  const [draft, setDraft] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async (event: Event, summary: string): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    const result = await actions.send({ op: 'set_summary', summary });
    setBusy(false);
    setFailed(result.status !== 'ok');
    if (result.status === 'ok') setDraft(undefined);
  };

  return (
    <section class="card summary" aria-label="全体サマリー">
      <header>
        <h2>全体サマリー</h2>
        {meeting.summaryLocked && <span class="badge badge-lock">手動編集済み</span>}
      </header>
      {draft === undefined ? (
        <>
          <p class="summary-text">{meeting.summary || 'まだサマリーはありません。会議が進むとAIが自動でまとめます。'}</p>
          {canEdit && (
            <div class="item-actions">
              <button type="button" onClick={() => setDraft(meeting.summary)}>
                編集
              </button>
              {meeting.summaryLocked && (
                <button type="button" onClick={() => void actions.quick({ op: 'unlock_summary' })}>
                  AIに戻す
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <form aria-label="全体サマリーを編集" onSubmit={(event) => void save(event, draft)}>
          <label>
            サマリー
            <textarea rows={5} value={draft} onInput={(event) => setDraft(event.currentTarget.value)} />
          </label>
          {failed && <p role="alert">保存できませんでした。もう一度お試しください。</p>}
          <div class="item-actions">
            <button type="submit" disabled={busy || draft.trim() === ''}>
              保存
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(undefined);
                setFailed(false);
              }}
            >
              キャンセル
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
