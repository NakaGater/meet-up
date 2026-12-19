import type { Meta, StoryObj } from '@storybook/preact-vite';
import { useState } from 'preact/hooks';
import { Button } from './Button.js';
import { Dialog } from './Dialog.js';
import { TextField } from './Field.js';
import { Stack } from './Stack.js';

const meta: Meta = { title: 'UI/Dialog', component: Dialog, parameters: { layout: 'fullscreen' } };
export default meta;
type Story = StoryObj;

/** Open from the start: the focus is in the dialog, Tab stays inside, Esc and × call `onClose`. */
export const Open: Story = {
  args: {
    title: '表示名の変更',
    onClose: () => undefined,
    children: (
      <Stack gap={12}>
        <TextField id="story-dialog-name" label="表示名" value="田中 花子" />
        <Stack direction="row" gap={6}>
          <Button variant="primary">変更する</Button>
        </Stack>
      </Stack>
    ),
  },
};

function WithOpenerDemo() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>表示名を変更</Button>
      {open && (
        <Dialog title="表示名の変更" onClose={() => setOpen(false)}>
          <TextField id="story-dialog-opener-name" label="表示名" value="田中 花子" />
          <Stack direction="row" gap={6}>
            <Button variant="primary" onClick={() => setOpen(false)}>
              変更する
            </Button>
          </Stack>
        </Dialog>
      )}
    </>
  );
}

/** A button opens it: Esc or × closes it and the focus goes back to that button. */
export const WithOpener: Story = {
  name: 'ボタンから開く（フォーカスが戻る）',
  parameters: { layout: 'padded' },
  render: () => <WithOpenerDemo />,
};
