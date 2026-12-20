import type { Meta, StoryObj } from '@storybook/preact-vite';
import { Spinner } from './Spinner.js';
import { Stack } from './Stack.js';

const meta: Meta = { title: 'UI/Spinner', component: Spinner };
export default meta;
type Story = StoryObj;

export const Standalone: Story = {
  render: () => (
    <Stack direction="row" gap={8} align="center">
      <Spinner />
      <span aria-hidden="true">読み込み中…</span>
    </Stack>
  ),
};
