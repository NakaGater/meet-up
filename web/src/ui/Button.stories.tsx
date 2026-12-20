import type { Meta, StoryObj } from '@storybook/preact-vite';
import { PlusIcon } from '../components/icons.js';
import { Button, ButtonLink, type ButtonVariant } from './Button.js';
import { Stack } from './Stack.js';

const VARIANTS: ButtonVariant[] = ['primary', 'secondary', 'accent', 'danger', 'danger-solid', 'ghost'];
const LABEL: Record<ButtonVariant, string> = { primary: '保存', secondary: 'キャンセル', accent: 'これで決定', danger: '登録を外す', 'danger-solid': '完全に削除する', ghost: '追加' };

const meta: Meta = {
  title: 'UI/Button',
  component: Button,
  args: { children: '保存', variant: 'primary', size: 'md' },
  argTypes: { variant: { control: 'select', options: VARIANTS }, size: { control: 'inline-radio', options: ['sm', 'md', 'lg'] } },
};
export default meta;
type Story = StoryObj;

export const Playground: Story = {};

export const Variants: Story = {
  render: () => (
    <Stack direction="row" wrap gap={12} align="center">
      {VARIANTS.map((variant) => (
        <Button key={variant} variant={variant}>
          {LABEL[variant]}
        </Button>
      ))}
    </Stack>
  ),
};

export const Sizes: Story = {
  render: () => (
    <Stack direction="row" wrap gap={12} align="center">
      <Button variant="primary" size="sm">
        小さい
      </Button>
      <Button variant="primary">ふつう</Button>
      <Button variant="primary" size="lg">
        大きい
      </Button>
    </Stack>
  ),
};

export const States: Story = {
  render: () => (
    <Stack gap={12}>
      {VARIANTS.map((variant) => (
        <Stack key={variant} direction="row" wrap gap={12} align="center">
          <Button variant={variant}>{LABEL[variant]}</Button>
          <Button variant={variant} disabled>
            {LABEL[variant]}（無効）
          </Button>
          <Button variant={variant} loading>
            送信中
          </Button>
        </Stack>
      ))}
    </Stack>
  ),
};

export const WithIcon: Story = {
  render: () => (
    <Button variant="ghost">
      {PlusIcon}
      追加
    </Button>
  ),
};

export const AsLink: Story = {
  name: 'ButtonLink（リンクをボタンの見た目で）',
  render: () => (
    <Stack direction="row" wrap gap={12} align="center">
      <ButtonLink variant="primary" {...{ href: '#signin' }}>
        サインイン
      </ButtonLink>
      <ButtonLink {...{ href: '#more' }}>接続し直す</ButtonLink>
    </Stack>
  ),
};
