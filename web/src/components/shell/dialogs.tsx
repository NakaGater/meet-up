/** The dialogs opened from the top bar: share (link, re-issue, delete), rename, keyboard help. */
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { ViewProps } from '../ctx.js';
import { CopyIcon } from '../icons.js';
import { Dialog } from './Dialog.js';
import { NameForm } from './NameForm.js';
import { Button } from '../../ui/Button.js';
import { ConfirmGroup } from '../../ui/ConfirmGroup.js';
import { TextField } from '../../ui/Field.js';
import { Stack } from '../../ui/Stack.js';
import { t } from '../../i18n/lang.js';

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
    if (ok) store.notify(t().share.historyCleared);
  };
  return (
    <Dialog title={t().share.title} onClose={close}>
      <p>{t().share.intro}</p>
      <TextField id="share-link" label={t().share.link} readOnly value={ui.link} />
      <Stack direction="row" wrap align="center" gap={6} class="row">
        <Button variant="primary" onClick={ui.copyLink}>
          {CopyIcon}
          {t().share.copyLink}
        </Button>
        {!confirming && (
          <Button onClick={() => setConfirming(true)}>
            {t().share.reissue}
          </Button>
        )}
      </Stack>
      {confirming && (
        <ConfirmGroup label={t().share.reissueConfirm} confirmLabel={t().share.reissueYes} confirmVariant="danger" onConfirm={() => void reissue()} onCancel={() => setConfirming(false)}>
          <p>{t().share.reissueWarning}</p>
        </ConfirmGroup>
      )}
      <section class="danger" aria-label={t().share.danger}>
        <h3>{t().share.clearHistory}</h3>
        <p>{t().share.clearHistoryText}</p>
        {!clearing && (
          <Button variant="danger" onClick={() => setClearing(true)}>
            {t().share.clearHistory}
          </Button>
        )}
        {clearing && (
          <ConfirmGroup label={t().share.clearHistoryConfirm} confirmLabel={t().share.clearHistoryYes} onConfirm={() => void clearHistory()} onCancel={() => setClearing(false)}>
            <p>{t().share.clearHistoryQuestion}</p>
          </ConfirmGroup>
        )}
        <h3>{t().share.deleteHeading}</h3>
        <p>{t().share.deleteText}</p>
        <TextField id="delete-title" label={t().share.deleteType(model.meeting.title)} autocomplete="off" value={typed} onInput={(event) => setTyped((event.target as HTMLInputElement).value)} />
        <Button variant="danger-solid" disabled={typed !== model.meeting.title} onClick={() => void store.deleteMeeting()}>
          {t().share.deleteYes}
        </Button>
      </section>
    </Dialog>
  );
}

export function NameDialog({ ctx, ui }: ViewProps): JSX.Element {
  return (
    <Dialog title={t().common.rename} onClose={() => ui.openDialog('')}>
      <NameForm title={t().common.rename} initial={ctx.model.me} submitLabel={t().share.renameSubmit} onSubmit={ui.rename} />
    </Dialog>
  );
}

export function HelpDialog({ ui }: ViewProps): JSX.Element {
  const words = t().help;
  return (
    <Dialog title={t().top.shortcuts} onClose={() => ui.openDialog('')}>
      <div class="hgrid">
        <section>
          <h3>{words.views}</h3>
          <dl>
            <dt>
              <kbd>M</kbd> <kbd>F</kbd> <kbd>O</kbd>
            </dt>
            <dd>{words.viewKeys}</dd>
            <dt>
              <kbd>I</kbd> <kbd>T</kbd>
            </dt>
            <dd>{words.panelKeys}</dd>
            <dt>
              <kbd>G</kbd>
            </dt>
            <dd>{words.catchupKey}</dd>
            <dt>
              <kbd>D</kbd>
            </dt>
            <dd>{words.themeKey}</dd>
            <dt>
              <kbd>?</kbd>
            </dt>
            <dd>{words.helpKey}</dd>
            <dt>
              <kbd>Esc</kbd>
            </dt>
            <dd>{words.escKey}</dd>
          </dl>
        </section>
        <section>
          <h3>{words.editing}</h3>
          <dl>
            <dt>
              <kbd>Enter</kbd> / {words.click}
            </dt>
            <dd>{words.selectKey}</dd>
            <dt>{words.doubleClick}</dt>
            <dd>{words.editText}</dd>
            <dt>
              <kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>
            </dt>
            <dd>{words.undoKeys}</dd>
          </dl>
        </section>
        <section>
          <h3>{words.timeline}</h3>
          <dl>
            <dt>
              <kbd>←</kbd> <kbd>→</kbd>
            </dt>
            <dd>{words.stepKeys}</dd>
            <dt>
              <kbd>Home</kbd> / <kbd>End</kbd>
            </dt>
            <dd>{words.endKeys}</dd>
          </dl>
        </section>
      </div>
    </Dialog>
  );
}
