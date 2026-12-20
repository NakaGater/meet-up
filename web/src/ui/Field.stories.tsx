import type { Meta, StoryObj } from '@storybook/preact-vite';
import { Checkbox, Field, Input, Select, SelectField, TextArea, TextAreaField, TextField } from './Field.js';
import { Stack } from './Stack.js';

const meta: Meta = { title: 'UI/Field', component: TextField, args: { label: '表示名', id: 'story-name' }, decorators: [(Story) => <div style={{ maxWidth: '420px' }}><Story /></div>] };
export default meta;
type Story = StoryObj;

export const Default: Story = { args: { value: '田中 花子', autocomplete: 'nickname' } };

export const WithHint: Story = { args: { hint: 'ほかの参加者に、アバターや編集者名として表示されます。' } };

export const WithError: Story = { args: { value: '', error: '表示名を入力してください。', hint: '20 文字まで' } };

export const Disabled: Story = { args: { value: '変更できません', disabled: true } };

export const ReadOnly: Story = { args: { label: '会議のリンク', id: 'story-link', value: 'https://example.com/#/m/abc', readOnly: true } };

export const HiddenLabel: Story = { name: 'ラベルを隠す（読み上げには残る）', args: { label: '内容', hideLabel: true, placeholder: '追加する内容' } };

export const Multiline: Story = {
  render: () => <TextAreaField id="story-summary" label="要約" hint="保存すると、AI はこの要約を書き換えなくなります。" rows={4} value={'決定：来期の予算は据え置き。\n宿題：田中さんが見積もりを再確認。'} />,
};

export const Dropdown: Story = {
  name: 'Select',
  render: () => (
    <SelectField id="story-kind" label="種類" error={undefined}>
      <option value="pro">賛成</option>
      <option value="con">懸念</option>
      <option value="action_item">やること</option>
    </SelectField>
  ),
};

export const Checkboxes: Story = {
  render: () => (
    <Stack gap={4}>
      <Checkbox label="完了" checked />
      <Checkbox label="未完了" />
      <Checkbox label="変更できない" disabled />
    </Stack>
  ),
};

/** The bare controls and the frame, for a layout the ready-made fields do not fit (a label above a row of input and button). */
export const Bare: Story = {
  render: () => (
    <Stack gap={12}>
      <Input aria-label="内容" value="名前だけの入力欄" />
      <TextArea aria-label="メモ" rows={2} value={'行を\n分ける'} />
      <Select aria-label="種類">
        <option>賛成</option>
        <option>懸念</option>
      </Select>
      <Field id="story-frame" label="枠だけ使う" hint="ラベル・ヒント・エラーが入力欄と結びつきます。" error="入力が長すぎます。">
        {(control) => <Input {...control} value={"x".repeat(30)} />}
      </Field>
    </Stack>
  ),
};
