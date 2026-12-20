import type { Meta, StoryObj } from '@storybook/preact-vite';
import type { JSX } from 'preact';
import tokensCss from '../../../tokens.css?raw';
import { colorOf, contrast, mix, parseTokens, resolveToken, shareOf, toHex, type Theme } from '../tokens.js';

const meta: Meta = { title: '基礎/色' } satisfies Meta;
export default meta;
type Story = StoryObj;

const all = parseTokens(tokensCss);
const THEMES: Record<string, Theme> = { light: 'light', dark: 'dark' };
const themeOf = (value: unknown): Theme => THEMES[String(value)] ?? 'light';

const SURFACES = [
  ['--c-bg', '背景（紙）'],
  ['--c-canvas', 'キャンバス'],
  ['--c-surface', '面'],
  ['--c-surface-sunken', 'くぼんだ面'],
  ['--c-surface-raised', '浮いた面'],
] as const;
const TEXT = [
  ['--c-text', '本文'],
  ['--c-text-secondary', '補助の文字'],
  ['--c-muted', '控えめな文字'],
] as const;
const ROLES = [
  ['--c-accent', '強調・決定'],
  ['--c-danger', '危険・反対'],
  ['--c-success', '成功・賛成'],
  ['--c-warning', '注意・要確認'],
  ['--c-live', 'ライブ'],
  ['--c-focus', 'フォーカスリング'],
] as const;
const KINDS = [
  ['--kind-issue', '論点'],
  ['--kind-pro', '賛成'],
  ['--kind-con', '懸念'],
  ['--kind-decision', '決定'],
  ['--kind-open', '未解決'],
  ['--kind-action', 'やること'],
  ['--kind-fact', '事実'],
  ['--kind-parking', '保留'],
  ['--kind-note', 'メモ'],
] as const;

const grade = (ratio: number, need: number): string => (ratio >= need ? `${ratio.toFixed(2)}:1　適合（${need}:1）` : `${ratio.toFixed(2)}:1　不適合（${need}:1 未満）`);

function Swatch({ name, label, theme }: { name: string; label: string; theme: Theme }): JSX.Element {
  const value = resolveToken(all[theme], name);
  return (
    <li class="fnd-swatch">
      <span class="fnd-chip" aria-hidden="true" style={{ background: `var(${name})` }} />
      <span>
        <b>{label}</b>
        <code>{name}</code>
        <code>{value}</code>
      </span>
    </li>
  );
}

function Pair({ text, bg, theme, need = 4.5, note }: { text: string; bg: string | readonly [string, string]; theme: Theme; need?: number; note?: string }): JSX.Element {
  const t = all[theme];
  const back = typeof bg === 'string' ? colorOf(t, bg) : mix(colorOf(t, bg[0]), colorOf(t, '--c-surface'), shareOf(t, '--tint'));
  const fg = colorOf(t, text);
  const ratio = contrast(fg, back);
  return (
    <tr>
      <td>
        <code>{text}</code>
      </td>
      <td>{typeof bg === 'string' ? <code>{bg}</code> : <>カード（<code>{bg[0]}</code> の色付き）</>}</td>
      <td>
        {need === 3 ? (
          <span class="fnd-box" aria-hidden="true" style={{ borderColor: toHex(fg), background: toHex(back), borderWidth: '2px' }} />
        ) : (
          <span class="fnd-sample" style={{ color: toHex(fg), background: toHex(back) }}>
            あいう Abc
          </span>
        )}
      </td>
      <td>
        {grade(ratio, need)}
        {note ? `（${note}）` : ''}
      </td>
    </tr>
  );
}

export const Palette: Story = {
  name: '色の一覧',
  render: (_args, context) => {
    const theme = themeOf(context.globals.theme);
    const Group = ({ title, items }: { title: string; items: ReadonlyArray<readonly [string, string]> }) => (
      <section>
        <h2>{title}</h2>
        <ul class="fnd-swatches">
          {items.map(([name, label]) => (
            <Swatch key={name} name={name} label={label} theme={theme} />
          ))}
        </ul>
      </section>
    );
    return (
      <div class="fnd">
        <h1>色（{theme === 'dark' ? 'ダーク' : 'ライト'}）</h1>
        <p>色は意味を運ぶためだけに使います。値の出どころは <code>web/tokens.css</code> だけです。</p>
        <Group title="面" items={SURFACES} />
        <Group title="文字" items={TEXT} />
        <Group title="役割" items={ROLES} />
        <Group title="カードの種類（ボードの語彙）" items={KINDS} />
      </div>
    );
  },
};

export const Contrast: Story = {
  name: 'コントラスト比（WCAG 2.2 AA）',
  render: (_args, context) => {
    const theme = themeOf(context.globals.theme);
    return (
      <div class="fnd">
        <h1>コントラスト比（{theme === 'dark' ? 'ダーク' : 'ライト'}）</h1>
        <p>通常の文字は 4.5:1、フォーカスリングと入力欄の枠は 3:1 以上。同じ表を <code>tokens.test.ts</code> が両方の配色で検査します。</p>
        <table class="fnd-table">
          <caption>文字と背景の組み合わせ</caption>
          <thead>
            <tr>
              <th scope="col">文字</th>
              <th scope="col">背景</th>
              <th scope="col">見本</th>
              <th scope="col">比</th>
            </tr>
          </thead>
          <tbody>
            {TEXT.flatMap(([text]) => SURFACES.map(([surface]) => <Pair key={`${text}${surface}`} text={text} bg={surface} theme={theme} />))}
            {ROLES.filter(([name]) => name !== '--c-focus').map(([role]) => (
              <Pair key={role} text={role} bg="--c-surface" theme={theme} />
            ))}
            {KINDS.map(([kind]) => (
              <Pair key={kind} text={kind} bg={[kind, '--c-surface']} theme={theme} />
            ))}
            {KINDS.map(([kind]) => (
              <Pair key={`muted${kind}`} text="--c-muted" bg={[kind, '--c-surface']} theme={theme} />
            ))}
            <Pair text="--c-on-accent" bg="--c-accent" theme={theme} />
            <Pair text="--c-on-accent" bg="--c-danger" theme={theme} />
            <Pair text="--c-on-live" bg="--c-live" theme={theme} />
            <Pair text="--c-focus" bg="--c-surface" theme={theme} need={3} note="フォーカスリング" />
            <Pair text="--c-border-control" bg="--c-surface-sunken" theme={theme} need={3} note="入力欄の枠" />
          </tbody>
        </table>
      </div>
    );
  },
};
