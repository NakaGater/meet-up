import type { Meta, StoryObj } from '@storybook/preact-vite';
import { useState } from 'preact/hooks';
import { Button } from './Button.js';
import { ConfirmGroup } from './ConfirmGroup.js';
import { Stack } from './Stack.js';

const noop = (): void => undefined;
const meta: Meta = { title: 'UI/ConfirmGroup', component: ConfirmGroup };
export default meta;
type Story = StoryObj;

export const Variants: Story = {
  render: () => (
    <Stack gap={16}>
      <ConfirmGroup label="履歴の消去の確認" confirmLabel="消去する" onConfirm={noop} onCancel={noop}>
        <p>タイムラインでさかのぼれなくなります。消去しますか？</p>
      </ConfirmGroup>
      <ConfirmGroup label="リンクの再発行の確認" confirmLabel="再発行する" confirmVariant="danger" onConfirm={noop} onCancel={noop}>
        <p>再発行すると、いまのリンクは全員使えなくなります。</p>
      </ConfirmGroup>
      <ConfirmGroup label="登録を外す確認" framed confirmLabel="外す" onConfirm={noop} onCancel={noop}>
        <p>このページの登録を外しますか？ Notion のページ自体は変わりません。</p>
      </ConfirmGroup>
      <ConfirmGroup label="処理中" framed busy confirmLabel="外す" onConfirm={noop} onCancel={noop}>
        <p>処理しています。</p>
      </ConfirmGroup>
    </Stack>
  ),
};

/** Two steps: the first press asks, the second does it. */
export const TwoStep: Story = {
  name: '二段階（押すと確認が出る）',
  render: () => {
    const [asking, setAsking] = useState(false);
    const [done, setDone] = useState(false);
    if (done) return <p role="status">削除しました。</p>;
    return asking ? (
      <ConfirmGroup label="アカウントの削除の確認" framed confirmLabel="削除する" onConfirm={() => setDone(true)} onCancel={() => setAsking(false)}>
        <p>アカウントを削除しますか？ 元に戻せません。</p>
      </ConfirmGroup>
    ) : (
      <Button variant="danger" onClick={() => setAsking(true)}>
        アカウントを削除
      </Button>
    );
  },
};
