import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useMount } from '../../hooks.js';
import type { ViewProps } from '../ctx.js';
import { CopyIcon, DotsIcon, RedoIcon, UndoIcon, UserIcon } from '../icons.js';
import { stepFocus } from './focus.js';

const STEP = new Map([
  ['ArrowDown', 1],
  ['ArrowUp', -1],
]);

/**
 * The ⋯ menu: undo / redo, Markdown copy, rename, end the meeting (asked twice, inline). Opens with the
 * focus on the first entry; ↑ ↓ move; Esc or picking an entry closes it and returns the focus to the button;
 * a click or the focus going elsewhere closes it too.
 */
export function MoreMenu({ ctx, ui }: ViewProps): JSX.Element {
  const { store, model } = ctx;
  const state = store.getState();
  const [mode, setMode] = useState<'closed' | 'open' | 'confirm'>('closed');
  const wrap = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const menu = (wrap.current as HTMLElement).querySelector('[role="menu"]');
    if (menu) stepFocus(menu, 1);
  }, [mode]);
  const closeIfOutside = (target: EventTarget | null): void => {
    if (!(wrap.current as HTMLElement).contains(target as Node)) setMode('closed');
  };
  // A click anywhere else, or the focus moving elsewhere, puts the menu away.
  useMount(() => {
    const listen = (event: MouseEvent): void => closeIfOutside(event.target);
    document.addEventListener('mousedown', listen);
    return () => document.removeEventListener('mousedown', listen);
  });
  const close = (): void => {
    setMode('closed');
    (toggle.current as HTMLElement).focus();
  };
  const pick = (action: () => void) => (): void => {
    close();
    action();
  };
  const end = async (): Promise<void> => {
    close();
    if (await store.endMeeting()) store.notify('会議を終了しました。まもなく AI の更新が止まります');
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const step = STEP.get(event.key);
    if (event.key === 'Escape') close();
    if (step) {
      event.preventDefault();
      stepFocus(event.currentTarget as Element, step);
    }
  };
  return (
    <div class="menuwrap" ref={wrap} onFocusOut={(event) => event.relatedTarget && closeIfOutside(event.relatedTarget)}>
      <button
        type="button"
        class="tbtn"
        data-icon
        ref={toggle}
        aria-label="その他の操作"
        title="その他の操作"
        aria-haspopup="menu"
        aria-expanded={mode !== 'closed'}
        onClick={() => setMode(mode === 'closed' ? 'open' : 'closed')}
      >
        {DotsIcon}
      </button>
      {mode === 'open' && (
        <div class="menu" role="menu" aria-label="その他の操作" onKeyDown={onKeyDown}>
          <button type="button" role="menuitem" disabled={!state.canUndo} onClick={pick(() => void store.undo())}>
            {UndoIcon}
            元に戻す
          </button>
          <button type="button" role="menuitem" disabled={!state.canRedo} onClick={pick(() => void store.redo())}>
            {RedoIcon}
            やり直す
          </button>
          <hr />
          <button type="button" role="menuitem" onClick={pick(ui.copyMarkdown)}>
            {CopyIcon}
            Markdown をコピー
          </button>
          <button type="button" role="menuitem" onClick={pick(() => ui.openDialog('name'))}>
            {UserIcon}
            表示名の変更
          </button>
          <hr />
          <button type="button" role="menuitem" disabled={model.meeting.status === 'ended'} onClick={() => setMode('confirm')}>
            会議を終了
          </button>
        </div>
      )}
      {mode === 'confirm' && (
        <div class="menu" role="menu" aria-label="会議の終了の確認" onKeyDown={onKeyDown}>
          <p class="confirm">会議を終了すると、AI による更新が止まります。終了しますか？</p>
          <button type="button" role="menuitem" onClick={() => void end()}>
            終了する
          </button>
          <button type="button" role="menuitem" onClick={close}>
            キャンセル
          </button>
        </div>
      )}
    </div>
  );
}
