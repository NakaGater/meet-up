import type { Meta, StoryObj } from '@storybook/preact-vite';
import { Link } from './Link.js';

const meta: Meta = { title: 'UI/Link', component: Link };
export default meta;
type Story = StoryObj;

export const InText: Story = {
  render: () => (
    <p>
      詳しくは <Link {...{ href: '#guide' }}>使い方</Link> と、<Link external {...{ href: 'https://www.notion.so/example' }}>Notion のページ</Link>（新しいタブで開きます）を見てください。
    </p>
  ),
};
