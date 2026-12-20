import type { Meta, StoryObj } from '@storybook/preact-vite';
import { PRODUCT_NAME } from './brand.js';
import { Stack } from './Stack.js';
import { Wordmark } from './Wordmark.js';

const meta: Meta = { title: 'UI/Wordmark', component: Wordmark };
export default meta;
type Story = StoryObj;

export const Variants: Story = {
  render: () => (
    <Stack gap={16}>
      <Wordmark />
      <Stack direction="row" gap={8} align="center">
        <Wordmark markOnly />
        <span>{PRODUCT_NAME}（マークだけ。名前は隣の文字が伝える）</span>
      </Stack>
    </Stack>
  ),
};
