import type { Meta, StoryObj } from '@storybook/preact-vite';
import { useState } from 'preact/hooks';
import { CheckIcon, ClockIcon, QuestionIcon, UserIcon, WarnIcon } from '../../components/icons.js';
import { Badge } from '../Badge.js';
import { Notice } from '../Banner.js';
import { Button, ButtonLink } from '../Button.js';
import { Card } from '../Card.js';
import { ConfirmGroup } from '../ConfirmGroup.js';
import { Dialog } from '../Dialog.js';
import { Input, TextField } from '../Field.js';
import { Stack } from '../Stack.js';

const meta: Meta = { title: '組み合わせの例', parameters: { layout: 'padded' } } satisfies Meta;
export default meta;
type Story = StoryObj;

const noop = (): void => undefined;

/** The board's cards: the kind sets the colour and the icon; the words say the same thing (colour is never the only carrier). */
export const BoardCards: Story = {
  name: 'ボードのカード',
  render: () => (
    <Stack gap={16} style={{ maxWidth: '420px' }}>
      <div class="card" data-kind="pro" data-layout="card">
        <div class="cb">
          <div class="kh">
            <span class="kl">賛成</span>
            <span class="badges">
              <Badge tone="success">
                {CheckIcon}確認済み
              </Badge>
            </span>
          </div>
          <p class="tx">導入すれば、議事録を書く時間が会議のあとにまるごと空く。</p>
          <div class="cf">
            <span class="who">
              <span class="av" data-name="田中" style={{ '--h': 210 }}>田</span>
              田中
            </span>
            <span class="tm">
              {ClockIcon}12:04
            </span>
          </div>
        </div>
      </div>
      <div class="card" data-kind="risk" data-layout="card">
        <div class="cb">
          <div class="kh">
            {WarnIcon}
            <span class="kl">懸念</span>
            <span class="badges">
              <Badge tone="danger">未回答</Badge>
            </span>
          </div>
          <p class="tx">録音の保存場所が社外のサービスになる。取引先の同意が必要では。</p>
          <div class="cf">
            <span class="who">
              <span class="av" data-name="鈴木" style={{ '--h': 20 }}>鈴</span>
              鈴木
            </span>
            <span class="tm">
              {ClockIcon}12:09
            </span>
          </div>
        </div>
      </div>
      <div class="card" data-kind="open_question" data-layout="card" data-confidence="low">
        <div class="cb">
          <div class="kh">
            {QuestionIcon}
            <span class="kl">未解決</span>
            <span class="badges">
              <Badge tone="warning">要確認</Badge>
            </span>
          </div>
          <p class="tx">契約書の更新日はいつか。</p>
          <div class="cf">
            <span class="meta">
              {UserIcon}
              担当未定
            </span>
          </div>
        </div>
      </div>
    </Stack>
  ),
};

/** A section of the account screen: a card, facts, a form, the danger zone. */
export const AccountSection: Story = {
  name: 'アカウント画面のセクション',
  render: () => {
    const [typed, setTyped] = useState('');
    const [asking, setAsking] = useState(false);
    return (
      <div class="acct" style={{ margin: 0 }}>
        <Card as="section" aria-labelledby="ex-pages">
          <h2 id="ex-pages">登録したページ</h2>
          <p>ここに登録した Notion ページで AI ミーティングノートを始めると、会議ボードが作られます。</p>
          <form class="acct-add" onSubmit={(event) => event.preventDefault()}>
            <label for="ex-page">Notion ページの URL または ID</label>
            <Stack direction="row" wrap align="center" gap={8}>
              <Input id="ex-page" autocomplete="off" value={typed} onInput={(event) => setTyped(event.currentTarget.value)} />
              <Button type="submit" variant="primary" disabled={typed.trim() === ''}>
                登録
              </Button>
            </Stack>
          </form>
          <Notice tone="danger" role="alert">このページは、いまの Notion 接続では読み取れませんでした。</Notice>
          <ul class="acct-list">
            <li>
              <div class="acct-item">
                <div class="acct-main">
                  <ButtonLink {...{ href: '#page' }}>Notion のページを開く</ButtonLink>
                  <span class="muted acct-id">0123456789abcdef</span>
                </div>
                <span class="muted">2026/12/01 に登録 ・ 読み取り担当：あなた</span>
                {!asking && (
                  <Button variant="danger" onClick={() => setAsking(true)}>
                    登録を外す
                  </Button>
                )}
              </div>
              {asking && (
                <ConfirmGroup label="登録を外す確認" framed confirmLabel="外す" onConfirm={() => setAsking(false)} onCancel={() => setAsking(false)}>
                  <p>このページの登録を外しますか？ Notion のページ自体は変わりません。</p>
                </ConfirmGroup>
              )}
            </li>
          </ul>
        </Card>
      </div>
    );
  },
};

/** A modal with a two-step confirmation inside (the share dialog's "delete everything"). */
export const ConfirmDialog: Story = {
  name: '確認ダイアログ',
  parameters: { layout: 'fullscreen' },
  render: () => (
    <Dialog title="共有" onClose={noop}>
      <p>このリンクを知っている人は、誰でもこのボードを見て編集できます。</p>
      <TextField id="ex-link" label="会議のリンク" readOnly value="https://example.com/#/m/0123/abc" />
      <ConfirmGroup label="リンクの再発行の確認" confirmLabel="再発行する" confirmVariant="danger" onConfirm={noop} onCancel={noop}>
        <p>再発行すると、いまのリンクは全員使えなくなります。新しいリンクを配り直す必要があります。</p>
      </ConfirmGroup>
    </Dialog>
  ),
};
