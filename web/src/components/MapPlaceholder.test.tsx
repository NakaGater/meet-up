// @vitest-environment jsdom
import { screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeSnapshot, renderBoard } from '../harness.test.kit.js';
import { MapPlaceholder } from './MapPlaceholder.js';

describe('MapPlaceholder', () => {
  it('says the map is not there yet and points to the other views', async () => {
    await renderBoard((ctx) => <MapPlaceholder ctx={ctx} />, makeSnapshot([], { title: '週次定例' }));
    expect(screen.getByRole('heading', { name: 'マップ表示は準備中です' })).toBeTruthy();
    expect(screen.getByText(/「週次定例」の内容は、フォーカス表示とアウトライン表示で/)).toBeTruthy();
  });
});
