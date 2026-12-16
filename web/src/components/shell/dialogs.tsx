/** The dialogs opened from the top bar: share (link, re-issue, delete), rename, keyboard help. */
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { ViewProps } from '../ctx.js';
import { CopyIcon } from '../icons.js';
import { Dialog } from './Dialog.js';
import { NameForm } from './NameForm.js';

export function ShareDialog({ ctx, ui }: ViewProps): JSX.Element {
  const { store, model } = ctx;
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  const [clearing, setClearing] = useState(false);
  const close = (): void => ui.openDialog('');
  const reissue = async (): Promise<void> => {
    const hash = await store.rotateKeys();
    setConfirming(false);
    if (hash) ui.navigate(hash);
  };
  const clearHistory = async (): Promise<void> => {
    const ok = await store.clearHistory();
    setClearing(false);
    if (ok) store.notify('履歴を消去しました');
  };
  return (
    <Dialog title="共有" onClose={close}>
      <p>このリンクを知っている人は、誰でもこのボードを見て編集できます。参加してほしい人にだけ渡してください。</p>
      <div class="field">
        <label for="share-link">会議のリンク</label>
        <input id="share-link" type="text" readOnly value={ui.link} />
      </div>
      <div class="row">
        <button type="button" class="btn" data-tone="primary" onClick={ui.copyLink}>
          {CopyIcon}
          リンクをコピー
        </button>
        {!confirming && (
          <button type="button" class="btn" onClick={() => setConfirming(true)}>
            リンクを再発行
          </button>
        )}
      </div>
      {confirming && (
        <div role="group" aria-label="リンクの再発行の確認">
          <p>再発行すると、いまのリンクは全員使えなくなります。新しいリンクを配り直す必要があります。</p>
          <div class="row">
            <button type="button" class="btn" data-tone="danger" onClick={() => void reissue()}>
              再発行する
            </button>
            <button type="button" class="btn" onClick={() => setConfirming(false)}>
              やめる
            </button>
          </div>
        </div>
      )}
      <section class="danger" aria-label="危険な操作">
        <h3>履歴を消去</h3>
        <p>議論の流れ（タイムラインでさかのぼれる記録）だけを消去します。ボードと文字起こしはそのまま残ります。元に戻せません。</p>
        {!clearing && (
          <button type="button" class="btn" data-tone="danger" onClick={() => setClearing(true)}>
            履歴を消去
          </button>
        )}
        {clearing && (
          <div role="group" aria-label="履歴の消去の確認">
            <p>タイムラインでさかのぼれなくなります。消去しますか？</p>
            <div class="row">
              <button type="button" class="btn" data-tone="danger-solid" onClick={() => void clearHistory()}>
                消去する
              </button>
              <button type="button" class="btn" onClick={() => setClearing(false)}>
                やめる
              </button>
            </div>
          </div>
        )}
        <h3>会議データを完全に削除</h3>
        <p>ボード・文字起こし・履歴をすべて消去します。元に戻せません。</p>
        <div class="field">
          <label for="delete-title">確認のため、会議名「{model.meeting.title}」を入力</label>
          <input id="delete-title" type="text" autocomplete="off" value={typed} onInput={(event) => setTyped((event.target as HTMLInputElement).value)} />
        </div>
        <button type="button" class="btn" data-tone="danger-solid" disabled={typed !== model.meeting.title} onClick={() => void store.deleteMeeting()}>
          完全に削除する
        </button>
      </section>
    </Dialog>
  );
}

export function NameDialog({ ctx, ui }: ViewProps): JSX.Element {
  return (
    <Dialog title="表示名の変更" onClose={() => ui.openDialog('')}>
      <NameForm title="表示名の変更" initial={ctx.model.me} submitLabel="変更する" onSubmit={ui.rename} />
    </Dialog>
  );
}

export function HelpDialog({ ui }: ViewProps): JSX.Element {
  return (
    <Dialog title="キーボードショートカット" onClose={() => ui.openDialog('')}>
      <div class="hgrid">
        <section>
          <h3>表示</h3>
          <dl>
            <dt>
              <kbd>M</kbd> <kbd>F</kbd> <kbd>O</kbd>
            </dt>
            <dd>マップ / フォーカス / アウトライン</dd>
            <dt>
              <kbd>I</kbd> <kbd>T</kbd>
            </dt>
            <dd>要確認 / 文字起こしパネル</dd>
            <dt>
              <kbd>G</kbd>
            </dt>
            <dd>ここまでの要点パネル</dd>
            <dt>
              <kbd>D</kbd>
            </dt>
            <dd>配色（システム / ライト / ダーク）</dd>
            <dt>
              <kbd>?</kbd>
            </dt>
            <dd>この一覧</dd>
            <dt>
              <kbd>Esc</kbd>
            </dt>
            <dd>ダイアログ・メニュー・編集を閉じる</dd>
          </dl>
        </section>
        <section>
          <h3>編集</h3>
          <dl>
            <dt>
              <kbd>Enter</kbd> / クリック
            </dt>
            <dd>カードを選択（操作ボタンを表示）</dd>
            <dt>ダブルクリック</dt>
            <dd>文言を編集</dd>
            <dt>
              <kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>
            </dt>
            <dd>元に戻す / やり直す</dd>
          </dl>
        </section>
        <section>
          <h3>タイムライン</h3>
          <dl>
            <dt>
              <kbd>←</kbd> <kbd>→</kbd>
            </dt>
            <dd>1 つ前 / 次の変更時点へ</dd>
            <dt>
              <kbd>Home</kbd> / <kbd>End</kbd>
            </dt>
            <dd>最初へ / ライブに戻る</dd>
          </dl>
        </section>
      </div>
    </Dialog>
  );
}
