import type { Meta, StoryObj } from '@storybook/preact-vite';
import tokensCss from '../../../tokens.css?raw';
import { parseTokens, resolveToken } from '../tokens.js';

const meta: Meta = { title: '基礎/余白・角・影・動き' } satisfies Meta;
export default meta;
type Story = StoryObj;

const tokens = parseTokens(tokensCss).light;
const names = (prefix: string): string[] => [...tokens.keys()].filter((name) => name.startsWith(prefix));

const Table = ({ caption, rows, sample }: { caption: string; rows: string[]; sample(name: string): preact.JSX.Element }) => (
  <table class="fnd-table">
    <caption>{caption}</caption>
    <thead>
      <tr>
        <th scope="col">トークン</th>
        <th scope="col">値</th>
        <th scope="col">見本</th>
      </tr>
    </thead>
    <tbody>
      {rows.map((name) => (
        <tr key={name}>
          <td>
            <code>{name}</code>
          </td>
          <td>
            <code>{resolveToken(tokens, name)}</code>
          </td>
          <td>{sample(name)}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

export const Scales: Story = {
  name: '余白・角・影・動き・重なり',
  render: () => (
    <div class="fnd">
      <h1>余白・角・影・動き・重なり・画面幅</h1>
      <Table caption="余白" rows={names('--sp-')} sample={(name) => <span class="fnd-bar" aria-hidden="true" style={{ width: `var(${name})` }} />} />
      <Table caption="角の丸み" rows={names('--r-')} sample={(name) => <span class="fnd-box" aria-hidden="true" style={{ borderRadius: `var(${name})` }} />} />
      <Table caption="影" rows={names('--shadow-')} sample={(name) => <span class="fnd-box" aria-hidden="true" style={{ boxShadow: `var(${name})` }} />} />
      <Table caption="動きの長さ" rows={names('--dur-')} sample={() => <span>prefers-reduced-motion では 0.001s に縮みます</span>} />
      <Table caption="重なり" rows={names('--z-')} sample={() => <span>—</span>} />
      <Table caption="画面幅の境目（メディアクエリでは変数が使えないため、styles.css が同じ値を書き、テストが一致を確かめます）" rows={names('--bp-')} sample={() => <span>—</span>} />
      <Table caption="操作できる大きさ" rows={['--target-min', '--control-h', '--control-h-lg']} sample={(name) => <span class="fnd-box" aria-hidden="true" style={{ width: `var(${name})`, height: `var(${name})` }} />} />
    </div>
  ),
};
