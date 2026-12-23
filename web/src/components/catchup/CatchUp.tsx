/** 「ここまでの要点」: a compact digest of the board for someone who just joined. Every line jumps to its card. */
import type { JSX } from 'preact';
import type { ViewProps } from '../ctx.js';
import { digest, isEmpty, type DigestEntry } from './digest.js';
import { t } from '../../i18n/lang.js';

function Section({ title, entries, ui }: { title: string; entries: DigestEntry[]; ui: ViewProps['ui'] }): JSX.Element | null {
  if (entries.length === 0) return null;
  return (
    <section class="cu" aria-label={title}>
      <h3>
        {title}
        <em>{entries.length}</em>
      </h3>
      <ul>
        {entries.map((entry) => (
          <li key={entry.id}>
            <button type="button" title={t().common.jump} onClick={() => ui.jump(entry.id)}>
              <b>{entry.text}</b>
              <span>{entry.note}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CatchUp({ ctx, ui }: ViewProps): JSX.Element {
  const { model } = ctx;
  const value = digest(model.meeting, model.items);
  if (isEmpty(value)) {
    return (
      <div class="pempty">
        <b>{t().catchup.emptyTitle}</b>
        <p>{t().catchup.emptyText}</p>
      </div>
    );
  }
  return (
    <div class="catchup">
      {value.topic && (
        <section class="cu" aria-label={t().catchup.topic}>
          <h3>{t().catchup.topic}</h3>
          <p>{value.topic}</p>
        </section>
      )}
      {value.summary && (
        <section class="cu" aria-label={t().common.summary}>
          <h3>{t().common.summary}</h3>
          <p class="gist">{value.summary}</p>
        </section>
      )}
      <Section title={t().catchup.decided} entries={value.decided} ui={ui} />
      <Section title={t().catchup.tentative} entries={value.tentative} ui={ui} />
      <Section title={t().catchup.questions} entries={value.questions} ui={ui} />
      <Section title={t().catchup.actions} entries={value.actions} ui={ui} />
      {value.nextUp && (
        <section class="cu" aria-label={t().common.nextUp}>
          <h3>{t().common.nextUp}</h3>
          <p>{value.nextUp}</p>
        </section>
      )}
    </div>
  );
}
