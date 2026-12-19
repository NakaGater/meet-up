import type { Meta, StoryObj } from '@storybook/preact-vite';
import tokensCss from '../../../tokens.css?raw';
import { parseTokens, resolveToken } from '../tokens.js';

const meta: Meta = { title: '基礎/文字' } satisfies Meta;
export default meta;
type Story = StoryObj;

const tokens = parseTokens(tokensCss).light;
const SIZES = ['2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl', 'display', 'headline'] as const;
const WEIGHTS = ['regular', 'medium', 'semibold', 'bold', 'heavy'] as const;

export const Scale: Story = {
  name: '文字サイズと太さ',
  render: () => (
    <div class="fnd">
      <h1>文字</h1>
      <p>本文は 14px（<code>--fs-md</code>）。日本語はヒラギノ・Noto Sans JP を先に使います（<code>--font-sans</code>）。</p>
      <table class="fnd-table">
        <caption>文字サイズ</caption>
        <thead>
          <tr>
            <th scope="col">トークン</th>
            <th scope="col">値</th>
            <th scope="col">見本</th>
          </tr>
        </thead>
        <tbody>
          {SIZES.map((size) => (
            <tr key={size}>
              <td>
                <code>--fs-{size}</code>
              </td>
              <td>
                <code>{resolveToken(tokens, `--fs-${size}`)}</code>
              </td>
              <td style={{ fontSize: `var(--fs-${size})` }}>会議の流れを、そのまま構造にする</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table class="fnd-table">
        <caption>文字の太さ</caption>
        <thead>
          <tr>
            <th scope="col">トークン</th>
            <th scope="col">値</th>
            <th scope="col">見本</th>
          </tr>
        </thead>
        <tbody>
          {WEIGHTS.map((weight) => (
            <tr key={weight}>
              <td>
                <code>--fw-{weight}</code>
              </td>
              <td>
                <code>{resolveToken(tokens, `--fw-${weight}`)}</code>
              </td>
              <td style={{ fontWeight: `var(--fw-${weight})` }}>決定：来期の予算は据え置き</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ),
};
