import type { Meta, StoryObj } from '@storybook/preact-vite';
import { useState } from 'preact/hooks';
import { CheckIcon, CopyIcon, DotsIcon, RedoIcon, UndoIcon } from '../components/icons.js';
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

function Choices({ label, lang }: { label: string; lang: 'ja' | 'en' }) {
  return (
    <div style={{ minHeight: '200px', minWidth: '260px', display: 'flex', justifyContent: 'flex-end' }}>
      <MenuButton label={label} icon={DotsIcon} open onOpenChange={() => undefined}>
        {(close) => (
          <>
            {([['ja', '日本語'], ['en', 'English']] as const).map(([value, name]) => (
              <MenuItem key={value} lang={value} checked={value === lang} onClick={close}>
                <span class="mcheck">{value === lang && CheckIcon}</span>
                {name}
              </MenuItem>
            ))}
          </>
        )}
      </MenuButton>
    </div>
  );
}

/** Entries that are one choice of several (the board's language switch). */
export const Choice: Story = { render: () => <Choices label="その他の操作" lang="ja" /> };
export const ChoiceInEnglish: Story = { render: () => <Choices label="More actions" lang="en" /> };
