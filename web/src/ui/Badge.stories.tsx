import type { Meta, StoryObj } from '@storybook/preact-vite';
import { CheckIcon, LockIcon } from '../components/icons.js';
import { Badge } from './Badge.js';
import { Stack } from './Stack.js';

const meta: Meta = { title: 'UI/Badge', component: Badge };
export default meta;
type Story = StoryObj;

export const Tones: Story = {
  render: () => (
    <Stack direction="row" wrap gap={8} align="center">
      <Badge tone="warning">要確認</Badge>
      <Badge tone="success">
        {CheckIcon}確認済み
      </Badge>
      <Badge tone="danger">未回答</Badge>
      <Badge tone="neutral" title="手動で編集済み（AI は上書きしません）">
        {LockIcon}
        <span class="sr">編集済み</span>
      </Badge>
    </Stack>
  ),
};
