import type { JSX } from 'preact';
import type { MapViewProps } from './ctx.js';

/** Stands in for the map canvas until `components/map/MapView.tsx` is mounted instead (see main.tsx). */
export function MapPlaceholder({ ctx }: MapViewProps): JSX.Element {
  return (
    <div class="state">
      <h2>マップ表示は準備中です</h2>
      <p>「{ctx.model.meeting.title}」の内容は、フォーカス表示とアウトライン表示で確認・編集できます。</p>
    </div>
  );
}
