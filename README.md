# meet-up

Notion の AI ミーティングノートの開始を自動検知し、議論の進行を「議題 → 論点 → 選択肢 → 賛否の根拠」の地図（仮決定・未決・アクション・要約つき）としてリアルタイムに構造化し、リンクを知る人が共有・編集できる Web ボードとして配信するシステムです。決定を確定できるのは人だけで、リンクは会議ごとに 1 つです（閲覧専用リンクはありません）。任意で Slack のハドルも入力元にできますが、本物の Slack では一度も動かしておらず、文字起こしは Slack の AI ハドルノートがあるときだけ、終了後にしか現れない可能性があります。AWS のサーバーレス構成で動き、会議がないあいだの費用はほぼゼロです。

**ドキュメント（仕様・設計・手引きの唯一の正）は [`docs/index.html`](docs/index.html) をブラウザで開くか、GitHub Pages（<https://nakagater.github.io/meet-up/>）で読めます。** Pages は `docs/` を push のたびに自動公開します（`.github/workflows/pages.yml`。初回だけリポジトリの Settings → Pages → Source を「GitHub Actions」に設定してください）。 まず「朝いちばんに読む」を読むと、できていること・未検証のこと・次にやることが分かります。

> 注意：本物の Notion・Claude・AWS に対しては一度も実行していません（AWS へのデプロイはまだです）。特に「Notion が録音中の文字起こしを API で返すか」は未検証です（`docs/quality.html` の「既知のギャップ」）。

## 3 分で試す

Node.js 22 以上が必要です。AWS・Notion・LLM の契約は不要です。

```sh
npm ci
npm run dev -- --demo
```

ターミナルに表示されるボードの URL（と、この実行だけの管理者キー） をブラウザで開くと、台本どおりの模擬会議が流れ、ボードが更新されていきます（要約は LLM ではなく規則ベースの代用品です）。

Slack ハドルを会議の入力元として試すには `npm run dev -- --demo-slack` を使います（模擬 Slack が、署名つきのイベント配信と Web API の両方を演じます）。Slack 連携は本番では既定で無効で、`-c slackTeamId=T… -c slackAppId=A…` を付けてデプロイしたときだけ有効になります（手順は `infra/README.md` の「Slack huddles」）。本物の Slack に対しては未検証で、前提にしている仕様は `src/adapters/slack-http.ts` の冒頭に一覧があります。

## 主なコマンド

| コマンド | 内容 |
| --- | --- |
| `npm run dev [-- --demo | --demo-slack]` | ローカルサーバー（模擬 Notion・模擬 Slack つき） |
| `npm test` | テスト（Vitest） |
| `npm run verify` | 型検査＋テスト（カバレッジ）＋画面のビルド＋ E2E |
| `npm run mutation` | ミューテーションテスト（Stryker） |
| `npm run e2e` | ブラウザ通しテスト（Playwright） |
| `cd infra && npm test` | インフラ（CDK）とコストモデルのテスト |
| `cd infra && npm run cost` | コスト試算 |
| `cd infra && npx cdk deploy --all -c budgetEmail=you@example.com --parameters MeetUpStack:OriginSecret=…` | AWS へのデプロイ（手順は `docs/guide.html`、`infra/README.md`） |
| `node scripts/docs-data.mjs --collect --e2e` | ドキュメントに表示する数値（`docs/assets/data.js`）の再生成 |
| `node docs-src/build.mjs` | ドキュメントの生成（`docs-src/` → `docs/*.html`。引用したテスト名の実在も検査） |
| `node docs-src/check.mjs` | ドキュメントのリンク・アンカー・廃止用語・スクリーンショットの参照と未使用ファイルの検査 |

## 構成

| 場所 | 内容 |
| --- | --- |
| `src/core/` | 業務ルール（純粋な関数と型） |
| `src/app/` | ユースケース、HTTP の経路表、設定値 |
| `src/adapters/` | DynamoDB・SQS・SSM・API Gateway・Notion・Slack・Claude との接続 |
| `src/handlers/` | AWS Lambda の入口（http / ws / tick / sweep） |
| `src/local/` | ローカルサーバー、模擬 Notion、模擬 Slack、デモ用の要約器 |
| `web/` | ボードの画面（マップ・フォーカス・アウトライン） |
| `infra/` | AWS の構成定義（CDK）、コスト計算 |
| `extension/` | Chrome 拡張（任意・実験的） |
| `e2e/` | ブラウザ通しテスト |
| `docs-src/` | ドキュメントの原稿（`pages/`）、図（`defs.mjs`）、ビルド・検査スクリプト |
| `docs/` | ドキュメント（生成された HTML。直接は編集しない）、コストモデル |

## ドキュメント

| ページ | 内容 |
| --- | --- |
| [`docs/index.html`](docs/index.html) | 入口、現状の要約、用語集 |
| [`docs/spec.html`](docs/spec.html) | 仕様と受け入れ基準（テストとの対応つき） |
| [`docs/architecture.html`](docs/architecture.html) | 設計、設計判断、障害時の挙動 |
| [`docs/security.html`](docs/security.html) | 脅威モデル、監査の結果、秘密の扱い、未検証事項 |
| [`docs/api.html`](docs/api.html) | API・データ形式・設定のリファレンス |
| [`docs/guide.html`](docs/guide.html) | 試す・使う（参加者向け）・デプロイして運用する（運用者向け） |
| [`docs/quality.html`](docs/quality.html) | テスト結果、ミューテーションテスト、テストの質の独立監査、E2E と CI、未検証事項 |
| [`docs/cost.html`](docs/cost.html) | コスト試算（WAF は既定で有効で月 11 米ドルの固定費。外し方と代償も記載） |
| [`docs/worklog.html`](docs/worklog.html) | 作業の経緯と、自律的に下した判断 |
