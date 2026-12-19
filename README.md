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

### 実際の文字起こしで試す

手元の文字起こしファイル（Slack ハドルの書き出しと同じ形式）を、実時間より速く流してボードの見え方を確かめられます。

```sh
npm run dev -- --transcript 会議.txt [--speed 20] [--names 名前.json]
```

- 形式は 1 行 1 発言です。`[0:04:13] E01ABCDEFGH-R0ABCDEFGHI-U05ABCDEFG 発言の本文`（`[H:MM:SS]` か `[MM:SS]`、話者 ID は省略可、省略すると話者不明）。タイムスタンプのない行は直前の発言の続きとして扱い、空行・BOM・CRLF は無視します。5 MB まで。
- 話者は出てきた順に `話者A`、`話者B`… と表示します。`--names` に `{"U05ABCDEFG": "田中"}` のような JSON（話者 ID 全体、またはその末尾の `U…` 部分をキーにする）を渡すと、その名前で表示します。
- `--speed` は再生倍率です（0.1〜1000、既定 20。`1` で実時間）。30 秒を超える無言は、倍率で割ったあとも最長 5 秒に縮めます。会議名はファイル名（拡張子なし）です。
- 要約が既定の規則ベースの代用品だと、台本の言い回ししか拾えないので、実際の文字起こしではほとんど何も出ません。`ANTHROPIC_API_KEY`（または `LLM_PROVIDER=bedrock`）を設定すると Claude で要約しますが、**文字起こしの本文が LLM の提供元に送信されます**。機密の会議では使わないでください。Claude を使うときは本番と同じ間隔で要約するため、`--speed 1` が実際の動きに最も近く、倍率を上げると 1 回に処理する量が増えます。
- 進捗は件数だけを表示し、ファイルの内容（本文・話者 ID）は出力しません。`--demo`・`--demo-slack`・`NOTION_TOKEN` とは併用できません。

## 主なコマンド

| コマンド | 内容 |
| --- | --- |
| `npm run dev [-- --demo | --demo-slack | --transcript <file>]` | ローカルサーバー（模擬 Notion・模擬 Slack つき） |
| `npm test` | テスト（Vitest） |
| `npm run verify` | 型検査＋テスト（カバレッジ）＋画面のビルド＋受け入れシナリオ（Gherkin） |
| `npm run mutation` | ミューテーションテスト（Stryker） |
| `npm run bdd` | 受け入れシナリオ（Gherkin・Cucumber・Playwright。`npm run e2e` も同じ） |
| `cd infra && npm test` | インフラ（CDK）とコストモデルのテスト |
| `cd infra && npm run cost` | コスト試算 |
| `cd infra && npx cdk deploy --all -c budgetEmail=you@example.com --parameters MeetUpStack:OriginSecret=…` | AWS へのデプロイ（手順は `docs/guide.html`、`infra/README.md`） |
| `node scripts/docs-data.mjs --collect --bdd` | ドキュメントに表示する数値（`docs/assets/data.js`）の再生成 |
| `node docs-src/build.mjs` | ドキュメントの生成（`docs-src/` → `docs/*.html`。引用したテスト名の実在も検査） |
| `node docs-src/check.mjs` | ドキュメントのリンク・アンカー・廃止用語・スクリーンショットの参照と未使用ファイルの検査 |

## 本物の Notion 会議で確かめる（ローカル）

手元の `npm run dev` を本物の Notion API につなぎ、実際の Notion AI ミーティングノートで「文字起こしの読み取り → ボードの更新 → 終了時の結果欄の書き戻し」を確かめる手順です。**書き込みはすべて本物のページに行われる**ので、必ずテスト用の会議・ページで試してください。

1. Notion で内部インテグレーションを作ります（権限は「コンテンツを読み取る」「コンテンツを挿入」「コンテンツを更新」）。議事録のあるページ（またはその親ページ）で「接続」からそのインテグレーションを追加します。
2. 環境変数を設定します。`NOTION_TOKEN`（インテグレーションのシークレット）と、要約用に `ANTHROPIC_API_KEY`、または `LLM_PROVIDER=bedrock`（AWS の認証情報が環境にあること。リージョンは `BEDROCK_REGION`）。どちらもないと規則ベースの代用要約器になり、本物の会議からはほとんど何も出ません。**Claude を使うと文字起こしの本文が LLM の提供元に送信されます。**
   ```sh
   export NOTION_TOKEN=secret_xxx
   export NOTION_ONLY_PAGE=0123456789abcdef0123456789abcdef   # テストページの ID（複数はカンマか空白区切り）
   export ANTHROPIC_API_KEY=sk-ant-xxx
   npm run dev
   ```
   **`NOTION_ONLY_PAGE` は必須です**（`NOTION_TOKEN` があるのにどちらもないとサーバーは起動せず、終了コード 1 で理由を 1 行表示します）。ページ ID は、Notion でそのページを開いて「リンクをコピー」した URL の末尾にある 32 桁の英数字です（`https://www.notion.so/タイトル-0123456789abcdef0123456789abcdef` の `0123…cdef` の部分。ハイフン入りでも大文字でも構いません）。インテグレーションから見えるすべてのページを意図して対象にするときだけ、`NOTION_ONLY_PAGE` の代わりに `NOTION_ALL_PAGES=true` を指定します（両方あれば一覧が優先されます）。
   - **保証すること**：一覧にないページの会議ノートは検知されず、ボードもできず、そのページには何も書き込まれません（結果欄の書き込みは、一覧にないページなら呼び出し自体を拒否します）。アプリが作った覚えのないブロックを変更・削除することもありません（書き換え・削除するのは、このアプリが自分で書いたリンクの囲みだけです）。
   - **保証しないこと**：インテグレーションのトークン自体は、接続されたページをすべて読めます。**インテグレーションをテストページにだけ接続する**のが最初の防御線です（親ページに接続すると、その下のページはすべて見える範囲に入ります）。また一覧は「ページ直下」の会議ノートに対するものです。トグルや列の中など、親がページでないノートは一覧のページにあっても検知されません。
   起動時の表示に「pages: only N listed」（`NOTION_ALL_PAGES=true` のときは「pages: ALL visible to the integration」）、「sweep every 60 s; results write-back on; embed off」と要約器（Claude か代用か）が出ます。`NOTION_RESULTS_ENABLED=false` で結果欄の書き戻しを止め、`NOTION_EMBED_ENABLED=true` で埋め込みを足せます（本番と同じ読み方）。
3. 別のターミナルで `npm run probe:notion` を動かすと、文字起こしが録音中に読めるかを 1 行ずつ確認できます（上の節）。
4. Notion で AI ミーティングノートの録音を始めます。Notion の Webhook は localhost に届かないため、ローカルサーバーは起動直後と、その後 60 秒ごとに自分で巡回（本番の EventBridge と同じ）して会議を見つけます。したがって**検知まで最大 1 分**かかります。
5. ボードの URL は 2 か所に出ます。(a) `npm run dev` のターミナルに `Meeting detected. Open the board:` と URL（`http://localhost:8787/#/m/…`）が一度だけ表示されます。(b) Notion のページに書かれたリンクの囲み（callout）にも同じ URL があります。URL の鍵は再表示されないので、ターミナルの表示を控えてください。
6. 会議中はボードが更新されます。会議を終了すると、ボードの最終要約のあと、Notion のページに結果欄（最終要約・決定事項・未決事項・アクション）が書き込まれます。失敗時は 15 秒ごとに 1 時間まで書き直します。
7. 見るところ：ボードに論点が増えていくか、ページに結果欄が 1 つだけ現れるか、ターミナルに `sweep failed: …` や `writing the results to the page failed` が出ていないか（出力は種類のみで、会議の内容は出しません）。
8. 埋め込み（`NOTION_EMBED_ENABLED=true`）はローカルでは確かめられません。`https://www.notion.so` の中に `http://localhost` のボードを枠で入れるのは混在コンテンツになり、ブラウザが拒否します。**未検証が正常です**（AWS にデプロイして確認します）。

## 内部インテグレーションを作れないとき：OAuth でトークンを取る（ローカル）

ワークスペースで内部インテグレーションを作れない場合に、Notion の OAuth（公開コネクト）で手元のテスト用アクセストークンを取る小さなコマンドです。`127.0.0.1` だけで待ち受け、Notion からの戻りを 1 回だけ受け取り、**アクセストークンだけ**を `.notion-token`（モード 600、`.gitignore` 済み）に書きます。クライアントシークレット・認可コード・アクセストークン・リフレッシュトークンは、画面にもブラウザにも出しません。

1. Notion の「新規コネクト」ダイアログで **OAuth** を選び、リダイレクト URI に `http://localhost:8787/oauth/notion/callback` を登録します（1 文字でも違うと Notion が拒否します。コマンドも起動時に同じ URI を表示するので見比べてください）。
2. 作成後、そのコネクトの設定画面から **OAuth クライアント ID** と **OAuth クライアントシークレット** を控えます。
3. コマンドを実行します（シークレットをシェルの履歴に残さないよう `read -s` で入れます）。
   ```sh
   export NOTION_CLIENT_ID=<OAuth クライアント ID>
   read -rs NOTION_CLIENT_SECRET && export NOTION_CLIENT_SECRET   # 貼り付けて Enter（画面には出ません）
   npm run notion:oauth
   ```
   表示された URL をブラウザで開き、Notion のページ選択画面で**テスト用のページ 1 つだけ**を選んで許可します。ブラウザに「完了しました。このタブは閉じて構いません」と出れば、ターミナルにワークスペース名と次のコマンドが表示され、コマンドは終了します（終了コード 0）。
4. 続けて「本物の Notion 会議で確かめる（ローカル）」の手順 2 以降を、`NOTION_TOKEN` を次のようにして行います。
   ```sh
   export NOTION_TOKEN="$(cat .notion-token)"
   export NOTION_ONLY_PAGE=0123456789abcdef0123456789abcdef   # テストページの ID（必須）
   unset NOTION_CLIENT_SECRET
   ```
5. **テストが終わったら** `rm .notion-token` でファイルを消し、Notion 側でそのコネクトを削除（または接続を解除）してください。

- オプション：`--port`（既定 8787。変えるときは Notion に登録するリダイレクト URI も同じポートにします）、`--out`（既定 `.notion-token`）、`--timeout-minutes`（既定 10。過ぎると終了コード 1）。`NOTION_CLIENT_ID` か `NOTION_CLIENT_SECRET` がないと案内を出して終了コード 2 で終わります。
- 失敗の表示は種類だけです：Notion が認可を返さなかったとき（例 `access_denied`）はそのコード、トークンの取得に失敗したときは HTTP ステータスと Notion のエラーコード（例 `HTTP 401、エラー invalid_client`）。どの場合も終了コード 1 で、`state` は 1 回限りなのでもう一度実行します。
- 出力先がシンボリックリンクなら書き込みません。既存のファイルは消してから、所有者だけが読める新しいファイルとして作り直します。
- リフレッシュトークンが返された場合は、その旨と有効期間（応答にあれば）だけを表示します。値は保存しません。期限が切れたらもう一度実行してください。
- ブラウザが `localhost` につながらない（IPv6 の `::1` に行ってしまう）ときは、アドレスバーの `localhost` を `127.0.0.1` に書き換えて開き直してください。
- **未検証のこと**（このコマンドは本物の Notion に対して一度も試せていません）：
  - Notion が `http://localhost…` のリダイレクト URI を受け付けるかどうか。受け付けない場合、このコマンドは使えません。
  - 設定画面の項目名（「OAuth クライアント ID」「OAuth クライアントシークレット」など）の正確な表記。
  - 認可 URL・トークン取得の仕様（`owner=user`、Basic 認証、応答の `access_token`・`workspace_name`・`refresh_token`・`expires_in`）は記憶に基づいており、現在の Notion の仕様と照合していません。
- **このトークンでできること**：ページ選択画面で選んだページ（とその配下）に対して、コネクトに与えた権限で読み書きできます。`NOTION_ONLY_PAGE` はアプリ側の絞り込みで、トークン自体の範囲は選んだページで決まります。だからテスト用のページ 1 つだけを選んでください（親ページを選ぶと、その下のページがすべて範囲に入ります）。

## Notion の文字起こしが会議中に読めるかを確かめる

Notion AI 議事録の文字起こしが、録音中に公開 API から読めるか（読めるなら実時間からどれだけ遅れるか）を、実際の Notion API で調べる小さなコマンドです。

```sh
NOTION_TOKEN=secret_xxx NOTION_ONLY_PAGE=0123456789abcdef0123456789abcdef npm run probe:notion -- --interval 10 --minutes 30
```

- `NOTION_TOKEN` が必要です（本番と同じ連携で、対象のページを共有しておきます）。未設定なら案内を出して終了します。
- `NOTION_ONLY_PAGE`（見てよいページの ID。ページ URL の末尾の 32 桁。取り方は上の節）も必須です（`npm run dev` と同じ規則）。ないと何も読まずに終了します。インテグレーションから見えるすべてのページを意図して対象にするときだけ `NOTION_ALL_PAGES=true` にします。一覧があると、そのページの会議ノートだけを対象にし、`--block` に一覧にないページのブロックを指定すると読まずに「見つかりません」と表示します。ただしトークン自体は接続されたページすべてを読めるため、インテグレーションをテストページにだけ接続するのが最初の防御線です。
- 調べたい会議の録音を始めてから実行してください。`--interval` は確認の間隔（秒、既定 10）、`--minutes` は観測する長さ（分、既定 30）、`--block <ID>` は指定のブロックだけを見ます。`--block` なしでは毎回の確認で、録音中（`in_progress`）の会議ノートのうち最後に動いたものを追い、録音中のものがなければ追っているブロック（最初は最新）を見続けます。別のブロックに切り替えたときは 1 行表示し、文字数などの集計はそこからやり直します。Ctrl-C でいつでも止められ、その時点のまとめが出ます。
- 本番と同じアダプターで、最近の議事録ブロックの一覧と、その文字起こしを読みます。
- 出力は 1 回の確認につき 1 行です: `10:00:10 01234567 状態=in_progress セグメント=2 文字数=40 変化=+40`（時刻、ブロック ID の先頭 8 文字、API が返す状態、セグメント数、合計文字数、前回からの増減）。API エラーは 1 行にして続けます。文字起こしの本文・タイトル・話者は一切出力しません。
- 最後に、録音中（`in_progress`）に文字数が増えたか、増えた間隔の中央値と最大（確認間隔の精度）、最初に文字が現れるまでの時間、判定（`会議中に読める` / `会議終了後にしか読めない` / `判定できない（理由）`）を出します。
- 見方: 録音中に文字数が増えれば、文字起こしは会議中に読めます。増加の間隔が、実時間に対する遅れの目安です。会議が終わってから初めて文字が出たなら、会議中は読めません。録音中の会議で、増加を見られる長さだけ実行してください。

## 文字起こしの形を調べる（マイクかシステム音声かの記録）

Notion が AI 議事録のブロックをどんな形で返すか（たとえば「マイクかシステム音声か」がどのフィールドに入っているか）を、**本文・題名・人名を一切出さずに**確かめる小さなコマンドです。文字列は長さだけに置き換え、`type` やフィールド名、`microphone` のような enum 風の短い単語だけを残します。

```sh
NOTION_TOKEN=secret_xxx NOTION_ONLY_PAGE=0123456789abcdef0123456789abcdef npm run shape:notion
```

- `NOTION_TOKEN` と `NOTION_ONLY_PAGE` が必須です（`NOTION_ALL_PAGES` には対応しません）。ないと何も読まずに終了コード 1 で終わります。一覧のページ直下にある `meeting_notes` ブロックと、その中が指す文字起こし・要約などのブロック（深さ 4、300 ブロック、40 リクエストまで）だけを読みます。`--block <ID>` で 1 つに絞れます（一覧のページ直下のブロックに限ります）。
- 出力は、伏せ字にした JSON の形ごとに「何個あったか」を多い順（最大 30 種類）に並べ、最後に合計を 1 行出します。最初の行にあるとおり、そのまま共有して構いません。エラーは HTTP ステータスと Notion の `code` だけを出します。
- 伏せ字の規則: ID は `<id>`、日時は `<time>`、URL は `<url>`、`plain_text` などの本文系は `<str 文字数>`（「話者名: 」のような前置きがありそうなら `<str 12 prefix:yes>`）。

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
| `features/` | 受け入れシナリオ（Gherkin。`steps/` はステップ定義、`support/` は World と部品） |
| `bdd/` | シナリオの実行（`run.mjs`）と、その相手のローカルサーバー（`server.ts`） |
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
