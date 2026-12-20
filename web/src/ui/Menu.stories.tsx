import type { Meta, StoryObj } from '@storybook/preact-vite';
import { useState } from 'preact/hooks';
import { CopyIcon, DotsIcon, RedoIcon, UndoIcon } from '../components/icons.js';
import { MenuButton, MenuItem, MenuSeparator } from './Menu.js';

const meta: Meta = { title: 'UI/Menu', component: MenuButton, parameters: { layout: 'centered' } };
export default meta;
type Story = StoryObj;

function Demo({ startOpen }: { startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <div style={{ minHeight: '240px', minWidth: '260px', display: 'flex', justifyContent: 'flex-end' }}>
      <MenuButton label="その他の操作" icon={DotsIcon} open={open} onOpenChange={setOpen}>
        {(close) => (
          <>
            <MenuItem onClick={close}>
              {UndoIcon}
              元に戻す
            </MenuItem>
            <MenuItem disabled>
              {RedoIcon}
              やり直す
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={close}>
              {CopyIcon}
              Markdown をコピー
            </MenuItem>
          </>
        )}
      </MenuButton>
    </div>
  );
}

export const Closed: Story = { render: () => <Demo startOpen={false} /> };
export const Open: Story = { render: () => <Demo startOpen /> };
