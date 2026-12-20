import type { Meta, StoryObj } from '@storybook/preact-vite';
import { CopyIcon, HelpIcon, ShareIcon, XIcon } from '../components/icons.js';
import { IconButton, ToolbarButton } from './IconButton.js';
import { Stack } from './Stack.js';

const meta: Meta = { title: 'UI/IconButton', component: IconButton, args: { label: '閉じる', children: XIcon } };
export default meta;
type Story = StoryObj;

export const Close: Story = {};

export const Disabled: Story = { args: { disabled: true } };

export const Toolbar: Story = {
  name: 'ToolbarButton（上部バーのボタン）',
  render: () => (
    <Stack direction="row" gap={4} align="center">
      <ToolbarButton label="共有">
        {ShareIcon}
        <span>共有</span>
      </ToolbarButton>
      <ToolbarButton label="コピー" iconOnly>
        {CopyIcon}
      </ToolbarButton>
      <ToolbarButton label="キーボードショートカット" iconOnly aria-pressed>
        {HelpIcon}
      </ToolbarButton>
      <ToolbarButton label="使えない操作" iconOnly disabled>
        {CopyIcon}
      </ToolbarButton>
    </Stack>
  ),
};
