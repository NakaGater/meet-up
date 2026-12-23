import type { JSX } from 'preact';
import { useKeepAtEnd, useMount, useReveal } from '../../hooks.js';
import { PANEL_LABEL } from '../../labels.js';
import type { PanelName } from '../../state.js';
import { Avatar } from '../cards/parts.js';
import type { ViewProps } from '../ctx.js';
import { CheckIcon, XIcon } from '../icons.js';
import { CatchUp } from '../catchup/CatchUp.js';
import { cardsCiting, citedSegments, selectedEvidence } from './evidence.js';
import { NudgeList } from './NudgeList.js';
import { IconButton } from '../../ui/IconButton.js';
import { Button } from '../../ui/Button.js';
import { TabList, TabPanel } from '../../ui/Tabs.js';
import { t } from '../../i18n/lang.js';

/** 要確認: everything the AI wants a human to look at, plus facilitation hints. */
export function Inbox({ ctx, ui }: ViewProps): JSX.Element {
  const { nudges } = ctx.model;
  if (nudges.length === 0) {
    return (
      <div class="pempty">
        {CheckIcon}
        <b>{t().panel.emptyTitle}</b>
        <p>{t().panel.emptyText}</p>
      </div>
    );
  }
  return <NudgeList nudges={nudges} ctx={ctx} ui={ui} />;
}

/** The utterances, once loaded: the ones behind the selected cards are highlighted and scrolled into view. */
function Segments({ ctx }: Pick<ViewProps, 'ctx'>): JSX.Element {
  const { model, store } = ctx;
  const segments = store.getState().transcript;
  const evidence = selectedEvidence(model);
  const cited = citedSegments(model);
  const list = useReveal<HTMLOListElement>(segments.find((segment) => evidence.has(segment.sourceId))?.sourceId);
  useKeepAtEnd(list, '.pbody', segments.length);
  return (
    <>
      <p class="tl-note">{segments.length === 0 ? t().panel.silent : null}</p>
      <ol class="tr" ref={list}>
        {segments.map((segment) => (
          <li key={segment.seq}>
            <button type="button" data-id={segment.sourceId} aria-current={evidence.has(segment.sourceId)} onClick={() => store.select(cardsCiting(model, segment.sourceId))}>
              <Avatar name={segment.speaker} />
              <span>
                <b>{segment.speaker || t().card.unknownSpeaker}</b>
                {cited.has(segment.sourceId) && <i class="used" title={t().panel.cited} />}
                {segment.text}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}

/** 文字起こし: loaded when the panel opens and followed by the store while it is open; 「更新」 fetches what was said since at once. */
export function Transcript({ ctx }: ViewProps): JSX.Element {
  const { store } = ctx;
  const status = store.getState().transcriptStatus;
  useMount(() => void store.loadTranscript());
  return (
    <>
      <p class="plead">
        {t().panel.intro}
        <Button onClick={() => void store.loadTranscript()}>
          {t().panel.refresh}
        </Button>
      </p>
      <p class="tl-note" role="status">
        {status === 'loading' && t().common.loading}
        {status === 'error' && t().panel.transcriptError}
      </p>
      {status === 'ready' && <Segments ctx={ctx} />}
    </>
  );
}

const BODY = { inbox: Inbox, transcript: Transcript, catchup: CatchUp } as const;
const TABS = Object.keys(PANEL_LABEL) as Array<keyof typeof PANEL_LABEL>;

export function Panel({ ctx, ui, panel }: ViewProps & { panel: Exclude<PanelName, ''> }): JSX.Element {
  const { store } = ctx;
  const Body = BODY[panel];
  return (
    <aside class="panel" aria-label={t().panel.label}>
      <TabList
        idPrefix="panel"
        tabs={TABS.map((name) => ({ id: name, label: PANEL_LABEL[name] }))}
        selected={panel}
        onSelect={(name) => store.setPanel(name)}
        after={
          <IconButton label={t().panel.close} title={t().panel.close} onClick={() => store.setPanel('')}>
            {XIcon}
          </IconButton>
        }
      />
      <TabPanel class="pbody" idPrefix="panel" id={panel}>
        <Body key={panel} ctx={ctx} ui={ui} />
      </TabPanel>
    </aside>
  );
}
