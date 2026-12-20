import type { Meta, StoryObj } from '@storybook/preact-vite';
import { Button } from './Button.js';
import { Stack, type Space } from './Stack.js';

const meta: Meta = { title: 'UI/Stack', component: Stack };
export default meta;
type Story = StoryObj;

const GAPS: Space[] = [2, 4, 6, 8, 12, 16, 20, 24, 32];

export const Gaps: Story = {
  render: () => (
    <Stack gap={16}>
      {GAPS.map((gap) => (
        <Stack key={gap} direction="row" gap={gap} align="center">
          <span>{gap}px</span>
          <Button size="sm">一つ目</Button>
          <Button size="sm">二つ目</Button>
        </Stack>
      ))}
    </Stack>
  ),
};

export const Directions: Story = {
  render: () => (
    <Stack gap={12}>
      <Stack direction="row" wrap align="center">
        <Button>横に並ぶ</Button>
        <Button>折り返す</Button>
      </Stack>
      <Stack as="ul" gap={4} align="start">
        <li>縦に並ぶ（リスト）</li>
        <li>二つ目</li>
      </Stack>
    </Stack>
  ),
};
