import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { MenuButton, MenuItem, MenuSeparator } from '../../ui/Menu.js';
import type { ViewProps } from '../ctx.js';
import { CopyIcon, DotsIcon, RedoIcon, UndoIcon, UserIcon } from '../icons.js';

/**
 * The ⋯ menu: undo / redo, Markdown copy, rename, end the meeting (asked twice, inline). Opens with the
 * focus on the first entry; ↑ ↓ move; Esc or picking an entry closes it and returns the focus to the button;
 * a click or the focus going elsewhere closes it too (all of that is the design system's MenuButton).
 */
export function MoreMenu({ ctx, ui }: ViewProps): JSX.Element {
  const { store, model } = ctx;
  const state = store.getState();
  const [mode, setMode] = useState<'closed' | 'open' | 'confirm'>('closed');
  return (
    <MenuButton
      label="その他の操作"
      menuLabel={mode === 'confirm' ? '会議の終了の確認' : 'その他の操作'}
      icon={DotsIcon}
      open={mode !== 'closed'}
      onOpenChange={(open) => setMode(open ? 'open' : 'closed')}
    >
      {(close) => {
        const pick = (action: () => void) => (): void => {
          close();
          action();
        };
        const end = async (): Promise<void> => {
          close();
          if (await store.endMeeting()) store.notify('会議を終了しました。まもなく AI の更新が止まります');
        };
        return mode === 'open' ? (
          <>
            <MenuItem disabled={!state.canUndo} onClick={pick(() => void store.undo())}>
              {UndoIcon}
              元に戻す
            </MenuItem>
            <MenuItem disabled={!state.canRedo} onClick={pick(() => void store.redo())}>
              {RedoIcon}
              やり直す
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={pick(ui.copyMarkdown)}>
              {CopyIcon}
              Markdown をコピー
            </MenuItem>
            <MenuItem onClick={pick(() => ui.openDialog('name'))}>
              {UserIcon}
              表示名の変更
            </MenuItem>
            <MenuSeparator />
            <MenuItem disabled={model.meeting.status === 'ended'} onClick={() => setMode('confirm')}>
              会議を終了
            </MenuItem>
          </>
        ) : (
          <>
            <p class="confirm">会議を終了すると、AI による更新が止まります。終了しますか？</p>
            <MenuItem onClick={() => void end()}>終了する</MenuItem>
            <MenuItem onClick={close}>キャンセル</MenuItem>
          </>
        );
      }}
    </MenuButton>
  );
}
