import type { Meta, StoryObj } from '@storybook/preact-vite';
import { Button } from './Button.js';
import { Card } from './Card.js';

const meta: Meta = { title: 'UI/Card', component: Card };
export default meta;
type Story = StoryObj;

export const Section: Story = {
  render: () => (
    <Card as="section" aria-labelledby="story-card">
      <h2 id="story-card">Notion との接続</h2>
      <p>状態：<strong>接続されています</strong></p>
      <Button>接続し直す</Button>
    </Card>
  ),
};
