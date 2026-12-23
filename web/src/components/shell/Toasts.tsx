import type { JSX } from 'preact';
import type { Notice } from '../../state.js';
import type { Ctx } from '../ctx.js';
import { XIcon } from '../icons.js';
import { IconButton } from '../../ui/IconButton.js';
import { t } from '../../i18n/lang.js';

function Lane({ ctx, role, tone }: { ctx: Ctx; role: 'status' | 'alert'; tone: Notice['tone'] }): JSX.Element {
  const { store } = ctx;
  const undo = (id: number): void => {
    store.closeNotice(id);
    void store.undo();
  };
  return (
    <div role={role}>
      {store
        .getState()
        .notices.filter((notice) => notice.tone === tone)
        .map((notice) => (
          <div class="toast" data-tone={tone} key={notice.id}>
            <span>{notice.text}</span>
            {notice.undo && (
              <button type="button" onClick={() => undo(notice.id)}>
                {t().common.undo}
              </button>
            )}
            <IconButton label={t().toast.close} onClick={() => store.closeNotice(notice.id)}>
              {XIcon}
            </IconButton>
          </div>
        ))}
    </div>
  );
}

/** Short-lived messages: ordinary ones are announced politely (role=status), conflicts and failures at once (role=alert). */
export function Toasts({ ctx }: { ctx: Ctx }): JSX.Element {
  return (
    <div class="toasts">
      <Lane ctx={ctx} role="status" tone="info" />
      <Lane ctx={ctx} role="alert" tone="alert" />
    </div>
  );
}
