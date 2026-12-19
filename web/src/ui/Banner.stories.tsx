import type { Meta, StoryObj } from '@storybook/preact-vite';
import { Banner, Notice } from './Banner.js';
import { Button } from './Button.js';
import { Stack } from './Stack.js';

const meta: Meta = { title: 'UI/Banner', component: Banner };
export default meta;
type Story = StoryObj;

export const Tones: Story = {
  render: () => (
    <div>
      <Banner tone="info">再接続しています…</Banner>
      <Banner tone="warning">AI による自動更新は、利用上限に達したため止まっています。手作業での編集は続けられます。</Banner>
      <Banner tone="danger" role="alert">
        保存できませんでした。通信状況を確認してください。
        <Button>もう一度試す</Button>
      </Banner>
      <Banner tone="inverse">
        過去の時点を表示中
        <Button>ライブに戻る</Button>
      </Banner>
    </div>
  ),
};

export const Notices: Story = {
  name: 'Notice（セクション内のメッセージ）',
  render: () => (
    <Stack gap={8}>
      <Notice tone="danger" role="alert">このページは、いまの Notion 接続では読み取れませんでした。</Notice>
      <Notice tone="warning" role="status">今月の利用上限に近づいています。</Notice>
      <Notice tone="success" role="status">コピーしました。</Notice>
      <Notice tone="info">登録したページはまだありません。</Notice>
    </Stack>
  ),
};
