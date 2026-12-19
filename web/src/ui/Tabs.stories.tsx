import type { Meta, StoryObj } from '@storybook/preact-vite';
import { useState } from 'preact/hooks';
import { XIcon } from './icons.js';
import { IconButton } from './IconButton.js';
import { TabList, TabPanel } from './Tabs.js';

const meta: Meta = { title: 'UI/Tabs', component: TabList };
export default meta;
type Story = StoryObj;

const TABS = [
  { id: 'inbox', label: '要確認' },
  { id: 'transcript', label: '文字起こし' },
  { id: 'catchup', label: 'ここまで' },
] as const;
const BODY = { inbox: '3 件の要確認があります。', transcript: '発話を選ぶと、そこから作られたカードが選択されます。', catchup: '参加が遅れた人のための要点です。' };

export const SidePanel: Story = {
  render: () => {
    const [selected, setSelected] = useState<(typeof TABS)[number]['id']>('inbox');
    return (
      <div style={{ maxWidth: '360px', border: '1px solid var(--c-border)', background: 'var(--c-surface)' }}>
        <TabList idPrefix="story" tabs={TABS} selected={selected} onSelect={(id) => setSelected(id as typeof selected)} after={<IconButton label="パネルを閉じる">{XIcon}</IconButton>} />
        <TabPanel class="pbody" idPrefix="story" id={selected}>
          <p>{BODY[selected]}</p>
        </TabPanel>
      </div>
    );
  },
};
