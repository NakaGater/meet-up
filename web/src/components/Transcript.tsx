import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { TranscriptSegment } from '../../../src/core/types.js';
import type { Api } from '../api.js';

type View = 'closed' | 'loading' | 'error' | TranscriptSegment[];

const MESSAGES = {
  loading: '読み込み中…',
  error: '文字起こしを取得できませんでした',
};

/** Collapsible transcript; fetched each time the panel is opened. */
export function Transcript({ api }: { api: Api }): JSX.Element {
  const [view, setView] = useState<View>('closed');

  const toggle = (): void => {
    if (view !== 'closed') return setView('closed');
    setView('loading');
    void api.getTranscript().then(setView, () => setView('error'));
  };

  return (
    <section class="card transcript" aria-label="文字起こし">
      <button type="button" class="ghost" aria-expanded={view !== 'closed'} onClick={toggle}>
        文字起こしを表示
      </button>
      {typeof view !== 'string' ? (
        <>
          <ol class="segments">
            {view.map((segment) => (
              <li key={segment.seq}>
                <span class="speaker">{segment.speaker}</span>
                <span>{segment.text}</span>
              </li>
            ))}
          </ol>
          {view.length === 0 && <p class="empty">まだ文字起こしがありません</p>}
        </>
      ) : (
        view !== 'closed' && <p role="status">{MESSAGES[view]}</p>
      )}
    </section>
  );
}
