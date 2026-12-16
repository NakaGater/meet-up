/** 「ここまでの要点」: a compact digest of the board for someone who just joined. Every line jumps to its card. */
import type { JSX } from 'preact';
import type { ViewProps } from '../ctx.js';
import { digest, isEmpty, type DigestEntry } from './digest.js';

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
            <button type="button" title="このカードへ移動" onClick={() => ui.jump(entry.id)}>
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
        <b>まだ要点はありません</b>
        <p>議論が進むと、ここに決まったことや残っている宿題がまとまります。</p>
      </div>
    );
  }
  return (
    <div class="catchup">
      {value.topic && (
        <section class="cu" aria-label="いまの議題">
          <h3>いまの議題</h3>
          <p>{value.topic}</p>
        </section>
      )}
      {value.summary && (
        <section class="cu" aria-label="全体の要約">
          <h3>全体の要約</h3>
          <p class="gist">{value.summary}</p>
        </section>
      )}
      <Section title="決定したこと" entries={value.decided} ui={ui} />
      <Section title="仮決定" entries={value.tentative} ui={ui} />
      <Section title="未決の問い" entries={value.questions} ui={ui} />
      <Section title="アクション" entries={value.actions} ui={ui} />
      {value.nextUp && (
        <section class="cu" aria-label="次に決めるべきこと">
          <h3>次に決めるべきこと</h3>
          <p>{value.nextUp}</p>
        </section>
      )}
    </div>
  );
}
