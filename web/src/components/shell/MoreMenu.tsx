import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { MenuButton, MenuItem, MenuSeparator } from '../../ui/Menu.js';
import type { ViewProps } from '../ctx.js';
import { CheckIcon, CopyIcon, DotsIcon, RedoIcon, UndoIcon, UserIcon } from '../icons.js';
import { LANGUAGES, t } from '../../i18n/lang.js';

type LanguageProps = NonNullable<ViewProps['ui']['language']> & { pick(action: () => void): () => void };

/** 日本語 / English, each named in itself; the one in use is checked. */
function LanguageItems({ current, choose, pick }: LanguageProps): JSX.Element {
  return (
    <>
      <MenuSeparator />
      {LANGUAGES.map(([lang, name]) => (
        <MenuItem key={lang} lang={lang} checked={lang === current} onClick={pick(() => choose(lang))}>
          <span class="mcheck">{lang === current && CheckIcon}</span>
          {name}
        </MenuItem>
      ))}
    </>
  );
}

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
      label={t().menu.label}
      menuLabel={mode === 'confirm' ? t().menu.endConfirmLabel : t().menu.label}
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
          if (await store.endMeeting()) store.notify(t().menu.endedNotice);
        };
        return mode === 'open' ? (
          <>
            <MenuItem disabled={!state.canUndo} onClick={pick(() => void store.undo())}>
              {UndoIcon}
              {t().common.undo}
            </MenuItem>
            <MenuItem disabled={!state.canRedo} onClick={pick(() => void store.redo())}>
              {RedoIcon}
              {t().common.redo}
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={pick(ui.copyMarkdown)}>
              {CopyIcon}
              {t().common.copyMarkdown}
            </MenuItem>
            <MenuItem onClick={pick(() => ui.openDialog('name'))}>
              {UserIcon}
              {t().common.rename}
            </MenuItem>
            <MenuSeparator />
            <MenuItem disabled={model.meeting.status === 'ended'} onClick={() => setMode('confirm')}>
              {t().menu.end}
            </MenuItem>
            {ui.language && <LanguageItems {...ui.language} pick={pick} />}
          </>
        ) : (
          <>
            <p class="confirm">{t().menu.endQuestion}</p>
            <MenuItem onClick={() => void end()}>{t().menu.endYes}</MenuItem>
            <MenuItem onClick={close}>{t().common.cancel}</MenuItem>
          </>
        );
      }}
    </MenuButton>
  );
}
