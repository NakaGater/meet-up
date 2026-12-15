import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { BoardItem, HumanOp } from '../../../src/core/types.js';
import type { Api } from '../api.js';
import type { Env } from '../env.js';
import { progress, toMarkdown } from '../state.js';
import type { SendResult, Store, ViewState } from '../store.js';
import { Deleted } from './Deleted.js';
import { Section } from './Section.js';
import { Summary } from './Summary.js';
import { Transcript } from './Transcript.js';

export const EDITOR_KEY = 'meetup.editor';
const ANONYMOUS = '匿名';

export interface Notice {
  text: string;
  action?: { label: string; run(): void };
}

/** What editing controls use to talk to the server and to the user. */
export interface Actions {
  /** Sends an op as the current editor. */
  send(op: HumanOp): Promise<SendResult>;
  /** Sends a one-click op; problems are reported through the notice area. */
  quick(op: HumanOp, done?: (item: BoardItem) => void): Promise<void>;
  notify(notice: Notice): void;
}

const LOAD_MESSAGES = {
  notfound: '会議が見つからないか、リンクが無効です',
  error: '読み込みに失敗しました。通信状況を確認してください。',
};

function useStoreState(store: Store): ViewState {
  const [state, setState] = useState(store.getState());
  // No dependency list on purpose: re-subscribing after each render is cheap and always correct.
  useEffect(() => {
    const sync = (): void => setState(store.getState());
    // Effects run a frame after the render: whatever the store did in between (a fast first
    // answer of the API, the socket opening) was notified to nobody, so catch up before listening.
    sync();
    return store.subscribe(sync);
  });
  return state;
}

function NameControl({ name, onSave }: { name: string; onSave(name: string): void }): JSX.Element {
  const [editing, setEditing] = useState(name === '');
  const [draft, setDraft] = useState(name);
  if (!editing) {
    return (
      <button type="button" class="ghost" title="表示名を変更" onClick={() => setEditing(true)}>
        表示名: {name}
      </button>
    );
  }
  return (
    <form
      class="name-form"
      aria-label="表示名の設定"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(draft.trim());
        setEditing(false);
      }}
    >
      <label>
        表示名
        <input value={draft} placeholder="編集者として表示する名前" onInput={(event) => setDraft(event.currentTarget.value)} />
      </label>
      <button type="submit" disabled={draft.trim() === ''}>
        名前を保存
      </button>
    </form>
  );
}

/** "End the meeting" with an inline confirmation step. */
function EndControl({ onConfirm }: { onConfirm(): void }): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <button type="button" onClick={() => setConfirming(true)}>
        会議を終了
      </button>
    );
  }
  return (
    <div class="confirm" role="group" aria-label="会議の終了の確認">
      <span>会議を終了しますか？AIが最終まとめを行い、記録を締めます。</span>
      <button
        type="button"
        class="danger"
        onClick={() => {
          setConfirming(false);
          onConfirm();
        }}
      >
        終了する
      </button>
      <button type="button" onClick={() => setConfirming(false)}>
        キャンセル
      </button>
    </div>
  );
}

export function BoardPage({ env, api, store }: { env: Env; api: Api; store: Store }): JSX.Element {
  const view = useStoreState(store);
  const [notice, setNotice] = useState<Notice>();
  const [editor, setEditor] = useState(() => env.storage.getItem(EDITOR_KEY) ?? '');
  const { board, loadError } = view;

  if (!board) {
    return (
      <main class="landing">
        <h1>ライブ議事ボード</h1>
        <p role="status">{loadError ? LOAD_MESSAGES[loadError] : '読み込み中…'}</p>
        {loadError === 'error' && (
          <button type="button" onClick={() => void store.refresh()}>
            再試行
          </button>
        )}
      </main>
    );
  }

  const send = (op: HumanOp): Promise<SendResult> => store.sendOp(editor || ANONYMOUS, op);
  const actions: Actions = {
    send,
    notify: setNotice,
    async quick(op, done = () => {}) {
      const result = await send(op);
      if (result.status === 'ok') {
        if (result.item) done(result.item);
      } else {
        setNotice({
          text:
            result.status === 'conflict'
              ? '他の人が先に更新しました。最新の内容を確認して、もう一度お試しください。'
              : '保存できませんでした。もう一度お試しください。',
        });
      }
    },
  };
  const copy = (text: string, copied: string): Promise<void> =>
    env.clipboard.writeText(text).then(
      () => setNotice({ text: copied }),
      () => setNotice({ text: 'コピーできませんでした' }),
    );
  const endMeeting = (): Promise<void> =>
    api.endMeeting().then(
      () => setNotice({ text: '終了をリクエストしました。まもなく最終まとめが反映されます' }),
      () => setNotice({ text: '終了をリクエストできませんでした。もう一度お試しください。' }),
    );
  const saveName = (name: string): void => {
    env.storage.setItem(EDITOR_KEY, name);
    setEditor(name);
  };

  const undo = notice?.action;
  const canEdit = board.access === 'edit';
  const { done, total } = progress(board);
  const sectionProps = { board, fresh: view.fresh, canEdit, actions };

  return (
    <div class="page">
      <header class="top">
        <div class="title-row">
          <h1>{board.meeting.title}</h1>
          <span class="badge" data-status={board.meeting.status}>
            {board.meeting.status === 'live' ? 'LIVE' : '終了'}
          </span>
          <span class="conn" data-connected={view.connected}>
            {view.connected ? '接続中' : '再接続中'}
          </span>
          {!canEdit && <span class="badge">閲覧のみ</span>}
        </div>
        <div class="toolbar">
          {canEdit && <NameControl name={editor} onSave={saveName} />}
          {canEdit && board.meeting.status === 'live' && <EndControl onConfirm={() => void endMeeting()} />}
          <button type="button" onClick={() => void copy(env.location.href, 'リンクをコピーしました')}>
            リンクをコピー
          </button>
          <button type="button" onClick={() => void copy(toMarkdown(board), 'Markdownをコピーしました')}>
            Markdownをコピー
          </button>
        </div>
      </header>

      <div class="notice" role="status">
        {notice && (
          <>
            <span>{notice.text}</span>
            {undo && (
              <button
                type="button"
                onClick={() => {
                  undo.run();
                  setNotice(undefined);
                }}
              >
                {undo.label}
              </button>
            )}
            <button type="button" class="ghost" aria-label="通知を閉じる" onClick={() => setNotice(undefined)}>
              ×
            </button>
          </>
        )}
      </div>

      <main>
        <Summary meeting={board.meeting} canEdit={canEdit} actions={actions} />
        <Section kind="topic" {...sectionProps}>
          <div class="progress">
            <progress aria-label="進捗率" max={total} value={done} />
            <span>
              {done}/{total} 完了
            </span>
          </div>
        </Section>
        <div class="columns">
          <Section kind="decision" {...sectionProps} />
          <Section kind="open_question" {...sectionProps} />
          <Section kind="action_item" {...sectionProps} />
        </div>
        <Deleted board={board} canEdit={canEdit} actions={actions} />
        <Transcript api={api} />
      </main>
    </div>
  );
}
