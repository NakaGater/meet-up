import type { Meta, StoryObj } from '@storybook/preact-vite';
import { BOARD_NAME, PRODUCT_NAME } from '../brand.js';
import { Wordmark } from '../Wordmark.js';

const meta: Meta = { title: '基礎/ブランド' } satisfies Meta;
export default meta;
type Story = StoryObj;

export const Name: Story = {
  name: '名前とロゴ',
  render: () => (
    <div class="fnd">
      <h1>名前とロゴ</h1>
      <p>
        サービス名はまだ決まっていません。名前とロゴは <code>web/src/ui/brand.json</code> と <code>Wordmark</code> の 1 か所だけにあり、名前を変えるのはこの 1 ファイルの変更です。
      </p>
      <p>
        いまの名前：<strong>{PRODUCT_NAME}</strong>　／　ボードの呼び名：<strong>{BOARD_NAME}</strong>
      </p>
      <Wordmark />
    </div>
  ),
};
