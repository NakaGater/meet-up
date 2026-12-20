import type { JSX } from 'preact';
import { PANEL_LABEL, THEME_LABEL, VIEW_HINT, VIEW_LABEL } from '../../labels.js';
import { VIEWS } from '../../route.js';
import { clockAt } from '../../time.js';
import { useStoreState } from '../../hooks.js';
import type { PresenceStore } from '../../presence.js';
import { Avatar } from '../cards/parts.js';
import type { ViewProps } from '../ctx.js';
import { ClockIcon, FocusIcon, HelpIcon, InboxIcon, ListIcon, MapIcon, MoonIcon, ShareIcon, SparkIcon, SunIcon, SystemIcon, TextIcon } from '../icons.js';
import { MoreMenu } from './MoreMenu.js';
import { ToolbarButton } from '../../ui/IconButton.js';
import { Wordmark } from '../../ui/Wordmark.js';

// Stryker disable next-line ObjectLiteral: decorative, aria-hidden icons — every button also carries its name in words.
const VIEW_ICON = { map: MapIcon, focus: FocusIcon, outline: ListIcon } as const;
// Stryker disable next-line ObjectLiteral: decorative, aria-hidden icons — the button's label names the scheme.
const THEME_ICON = { system: SystemIcon, light: SunIcon, dark: MoonIcon } as const;

const STATUS = { live: 'LIVE', ended: '終了' } as const;

/** Shown next to the title while the live connection is down (the board keeps refreshing by polling). */
function connection(connected: boolean, realtime: 'on' | 'full'): string {
  return connected || realtime === 'full' ? '' : '再接続中…';
}

/** The participants: this user, then everybody else (subscribed to the presence store, so only this list re-renders when people come and go). */
function Avatars({ me, presence }: { me: string; presence: PresenceStore }): JSX.Element {
  const peers = useStoreState(presence);
  return (
    <ul class="avatars" aria-label="参加者">
      <li>
        <Avatar name={me} />
      </li>
      {peers.map((peer) => (
        <li key={peer.peer}>
          <Avatar name={peer.name} />
        </li>
      ))}
    </ul>
  );
}

export function TopBar({ ctx, ui }: ViewProps): JSX.Element {
  const { store, model } = ctx;
  const state = store.getState();
  const { meeting } = model;
  return (
    <header class="top">
      <div class="tl-left">
        <Wordmark markOnly />
        <h1>{meeting.title}</h1>
        <span class="livepill" data-status={meeting.status}>
          <i class="dot" />
          {STATUS[meeting.status]}
        </span>
        <span class="elapsed" title="会議の経過時間">
          {ClockIcon}
          {clockAt(meeting.createdAt, meeting.endedAt || model.now)}
        </span>
        <span class="conn" role="status">
          {connection(state.connected, state.realtime)}
        </span>
      </div>
      <nav class="vsw" aria-label="表示の切り替え">
        {VIEWS.map((view) => (
          <button type="button" key={view} title={VIEW_HINT[view]} aria-current={view === ui.view ? 'page' : 'false'} onClick={() => ui.setView(view)}>
            {VIEW_ICON[view]}
            <span>{VIEW_LABEL[view]}</span>
          </button>
        ))}
      </nav>
      <div class="tl-right">
        <Avatars me={model.me} presence={store.presence} />
        <ToolbarButton label="共有" title="共有リンク" onClick={() => ui.openDialog('share')}>
          {ShareIcon}
          <span>共有</span>
        </ToolbarButton>
        <ToolbarButton label={PANEL_LABEL.catchup} title="ここまでの要点（G）" aria-pressed={state.panel === 'catchup'} onClick={() => store.togglePanel('catchup')}>
          {SparkIcon}
          <span>要点</span>
        </ToolbarButton>
        <ToolbarButton label={`${PANEL_LABEL.inbox} ${model.nudges.length} 件`} title="要確認（I）" aria-pressed={state.panel === 'inbox'} onClick={() => store.togglePanel('inbox')}>
          {InboxIcon}
          <span>{PANEL_LABEL.inbox}</span>
          <em class="n">{model.nudges.length || ''}</em>
        </ToolbarButton>
        <ToolbarButton iconOnly label={PANEL_LABEL.transcript} title="文字起こし（T）" aria-pressed={state.panel === 'transcript'} onClick={() => store.togglePanel('transcript')}>
          {TextIcon}
        </ToolbarButton>
        <ToolbarButton iconOnly label={`配色：${THEME_LABEL[ui.theme]}`} data-hide-phone title="配色を切り替え（D）" onClick={ui.cycleTheme}>
          {THEME_ICON[ui.theme]}
        </ToolbarButton>
        <ToolbarButton iconOnly label="キーボードショートカット" data-hide-phone title="キーボードショートカット（?）" onClick={() => ui.openDialog('help')}>
          {HelpIcon}
        </ToolbarButton>
        <MoreMenu ctx={ctx} ui={ui} />
      </div>
    </header>
  );
}
