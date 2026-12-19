// Inline SVG diagrams of the documentation (v2). Helpers live in diagrams.mjs. Referenced from the page sources with
// {{fig:name|caption|class}}; build.mjs expands them. Edit here, then `npm run docs:build`.
import { box, zone, arrow, svgDoc, seq } from './diagrams.mjs';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const D = {};
const txt = (x, y, s, anchor = 'middle', cls = 'sub') => `<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;

/* ---------------- context ---------------- */
{
  const p = 'ctx';
  D.context = svgDoc(p, 1000, 400, 'システムコンテキスト図', '参加者は Notion で AI ミーティングノートを録音する。meet-up は Notion から文字起こしを取得して Claude で議論の地図に構造化し、リンクを知っている参加者のブラウザへリアルタイムに配信する。Chrome 拡張は文字起こしを直接送る任意の経路。Slack のハドルは、既定で無効の第 2 の入力元で、署名つきのイベントで会議を検知し、Web API で文字起こしを読み、リンクをハドルのスレッドに返信する。', [
    box(20, 120, 180, 76, '会議の参加者', 'Notion で録音し、\nボードをブラウザで開く', 'ext'),
    box(300, 20, 210, 70, 'Notion', 'AI ミーティングノート\n（録音・文字起こし）', 'ext'),
    box(400, 150, 230, 100, 'meet-up', '検知 → 取得 → 構造化 →\n配信・編集・再生\n（リンクの持ち主だけが入れる）', 'core'),
    box(770, 20, 210, 70, 'Claude Haiku 5.5', 'Amazon Bedrock 経由\n（または Anthropic API）', 'ext'),
    box(770, 200, 210, 76, 'ライブ議事ボード', 'マップ・フォーカス・\nアウトライン（Web ページ）', 'ok'),
    box(20, 250, 180, 60, 'Chrome 拡張（任意）', '文字起こしを直接 push', 'ext'),
    arrow(p, [[110, 120], [110, 55], [300, 55]], '① 録音を開始', { lx: 200, ly: 46 }),
    arrow(p, [[410, 90], [470, 150]], '② Webhook／定期巡回で検知\n③ 文字起こしを取得', { lx: 350, ly: 125 }),
    arrow(p, [[570, 150], [570, 55], [770, 55]], '④ 新しい発話を構造化', { lx: 670, ly: 46, seg: 1 }),
    arrow(p, [[630, 225], [770, 225]], '⑤ 差分を配信', { acc: true }),
    arrow(p, [[200, 170], [400, 200]], '⑥ 見る・直す・確認する', { both: true, lx: 295, ly: 205 }),
    arrow(p, [[200, 280], [400, 235]], 'push トークンで送信', { dash: true, lx: 290, ly: 275 }),
    arrow(p, [[500, 150], [470, 92]], 'リンクを\nページに書き込む', { dash: true, lx: 580, ly: 118, seg: 0 }),
    box(400, 320, 230, 64, 'Slack ハドル（任意）', '署名つきイベントで検知\nWeb API で文字起こしを読む', 'ext'),
    arrow(p, [[515, 320], [515, 250]], '検知・文字起こし\nリンクをスレッドに返信', { dash: true, both: true, lx: 640, ly: 290 }),
  ]);
}

/* ---------------- hexagonal ---------------- */
{
  const p = 'hex';
  const top = (x, y, w, h, t, sub) => `<rect class="box" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/><text class="ttl" x="${x + w / 2}" y="${y + 22}" text-anchor="middle">${esc(t)}</text><text class="sub" x="${x + w / 2}" y="${y + 40}" text-anchor="middle">${esc(sub)}</text>`;
  const list = (x, y, items) => items.map((t, i) => `<text x="${x}" y="${y + i * 17}" class="sub">${esc(t)}</text>`).join('');
  D.hex = svgDoc(p, 1060, 500, 'ヘキサゴナル構造（層と依存の向き）', '入口（handlers と local サーバー、web の画面）が app のユースケースを呼び、app は core の純粋関数と ports のインターフェースだけに依存する。adapters と local が ports を実装する。web は core の型と純粋関数だけを読む。', [
    zone(10, 10, 220, 480, '入口（駆動側）'),
    top(25, 40, 190, 130, 'src/handlers', 'Lambda エントリーポイント'),
    list(36, 100, ['http.ts ← HTTP API', 'ws.ts ← WebSocket 3 ルート', 'tick.ts ← SQS', 'sweep.ts ← EventBridge']),
    box(25, 190, 190, 90, 'src/local/server.ts', 'ローカル開発サーバー\n(node:http + ws)', ''),
    box(25, 300, 190, 80, 'web/（単一ページの画面）', 'core の型・純粋関数を\nそのまま使う', 'ext'),
    box(25, 400, 190, 76, 'bootstrap.ts / main.ts', '組み立て（依存の注入）', 'why'),
    zone(260, 10, 250, 480, 'src/app（ユースケース）'),
    box(275, 40, 220, 56, 'http.ts / ws.ts', '経路表 route() ・ フレーム検証', ''),
    top(275, 110, 220, 370, 'app.ts  createApp(deps, config)', '組み立て → meetings/ sources/ accounts/'),
    list(288, 170, ['handleWebhook / armWebhook', 'handleSlackEvent（Slack ハドル）', 'detectPage / sweep（鎖の復旧）', 'createMeetingManually', 'tick（取得→差分→予約→要約→終了）', 'getSnapshot / getTranscript / getEvents', 'applyOp（人の編集） / clearHistory', 'ingestSegments / endMeeting', 'rotateKeys / deleteMeeting', 'wsMessage（auth・presence）', 'push トークン・setupInfo', '', '共通: meetings/kernel.ts tryTransact()', '  楽観ロック・AI リース・書込み制限', '入力元: sources/（登録簿）', '  notion.ts / slack.ts']),
    zone(540, 10, 230, 480, 'src/core（純粋・I/O なし）'),
    box(555, 36, 200, 44, 'types.ts / ports.ts', 'データ型・I/O の契約', 'why'),
    box(555, 88, 200, 44, 'board.ts / text.ts', '編集ルール・文字の衛生', 'ok'),
    box(555, 140, 200, 44, 'view.ts / nudges.ts', '木・要確認ヒント・書き出し', 'ok'),
    box(555, 192, 200, 44, 'replay.ts / wire.ts', '再生・配信用の形', 'ok'),
    box(555, 244, 200, 44, 'transcript.ts', '差分・要約と終了の判断', 'ok'),
    box(555, 296, 200, 44, 'prompt.ts', 'プロンプト・ツール・解析', 'ok'),
    box(555, 348, 200, 44, 'notion.ts / auth.ts', 'Webhook 解析・鍵の照合', 'ok'),
    box(555, 400, 200, 44, 'slack.ts', 'Slack の署名・ペイロード解析', 'ok'),
    zone(800, 10, 250, 480, 'ports の実装（被駆動側）'),
    top(815, 40, 220, 250, 'src/adapters', '本番用'),
    list(828, 104, ['dynamo.ts   DynamoDB（1 テーブル）', 'apigw.ts    WebSocket 配信', 'sqs.ts      tick の予約', 'ssm.ts      秘密情報（関数ごと）', 'notion-http.ts  Notion API', 'slack-http.ts   Slack Web API', 'claude.ts   Claude（Bedrock/直販）', 'system.ts   時計・乱数・ログ']),
    top(815, 310, 220, 160, 'src/local', 'オフライン用'),
    list(828, 372, ['memory.ts  インメモリ実装', '  + FakeNotion（模擬 Notion）', 'demo-summarizer.ts', '  （LLM なしの規則ベース）']),
    arrow(p, [[215, 70], [275, 70]], ''),
    arrow(p, [[385, 96], [385, 110]], ''),
    arrow(p, [[495, 200], [555, 110]], '純粋関数を\n呼ぶ', { lx: 530, ly: 190 }),
    arrow(p, [[495, 440], [555, 330]], '依存', { lx: 520, ly: 420 }),
    arrow(p, [[815, 200], [755, 330]], '実装', { dash: true, lx: 800, ly: 290 }),
    arrow(p, [[815, 430], [755, 360]], '実装', { dash: true, lx: 790, ly: 420 }),
  ]);
}

/* ---------------- deployment ---------------- */
{
  const p = 'dep';
  D.deploy = svgDoc(p, 1100, 700, 'AWS デプロイ構成図', 'ブラウザ・Notion の Webhook・Chrome 拡張はすべて CloudFront の 1 つのドメインに入る（AWS WAF が前段）。静的ファイルは S3、/api と /webhooks は HTTP API、/ws は WebSocket API に転送され、CloudFront が秘密ヘッダーを付ける。SQS の遅延キューが tick Lambda を繰り返し起動し、EventBridge が sweep Lambda を 1 分ごとに起動する。状態は DynamoDB の 1 テーブル。', [
    zone(200, 10, 890, 620, 'AWS アカウント（MeetUpStack: ap-northeast-1 ほか ／ MeetUpWafStack: us-east-1）'),
    box(20, 40, 150, 56, 'Notion', 'Webhook 送信元\n（秘密のパスへ POST）', 'ext'),
    box(20, 130, 150, 60, 'ブラウザ', 'https:// と wss://\n同じドメイン', 'ext'),
    box(20, 215, 150, 60, 'Chrome 拡張', '任意・実験的\npush トークンで送信', 'ext'),
    box(20, 540, 150, 60, 'Notion API', 'api.notion.com', 'ext'),
    box(20, 300, 150, 56, 'Slack（任意）', 'Events API の送信元\n（署名つき POST）', 'ext'),
    box(20, 620, 150, 56, 'Slack Web API', 'slack.com/api', 'ext'),
    box(225, 36, 160, 46, 'AWS WAF', 'Web ACL（既定で有効）', 'warn'),
    box(225, 105, 160, 170, 'CloudFront', 'PriceClass_200\nセキュリティヘッダー\n/api/* /webhooks/* /ws\n→ 秘密ヘッダー\nx-origin-verify を付与', ''),
    box(440, 36, 160, 50, 'S3 バケット', 'SPA（非公開・OAC）', ''),
    box(440, 110, 160, 56, 'HTTP API', '3 つの流量クラス\nアクセスログ', ''),
    box(650, 110, 150, 56, 'http Lambda', '256MB / 15 秒', 'core'),
    box(440, 205, 160, 56, 'WebSocket API', 'ステージ prod\n$connect $disconnect $default', ''),
    box(650, 205, 150, 56, 'ws Lambda', '256MB / 10 秒', 'core'),
    box(440, 340, 160, 44, 'EventBridge', 'rate(1 minute)', ''),
    box(440, 415, 160, 56, 'sweep Lambda', '256MB / 30 秒', 'core'),
    box(650, 320, 150, 56, 'SQS tick キュー', '遅延キュー\n可視性 210 秒', 'why'),
    box(650, 415, 150, 56, 'tick Lambda', '512MB / 180 秒', 'core'),
    box(880, 36, 195, 60, 'SSM Parameter Store', 'SecureString\n関数ごとに必要な分だけ', ''),
    box(880, 190, 195, 76, 'DynamoDB', '単一テーブル・PITR・\n削除保護・TTL', 'ok'),
    box(880, 320, 195, 50, 'SQS DLQ', '3 回失敗した tick', 'warn'),
    box(880, 415, 195, 60, 'Amazon Bedrock', 'Claude Haiku 5.5\n（tick からのみ）', 'ext'),
    box(225, 520, 270, 52, 'CloudWatch ログ・アラーム', '→ SNS メール（alarmEmail）', ''),
    box(520, 520, 230, 52, 'AWS Budgets', '任意（budgetEmail 指定時）', ''),
    arrow(p, [[170, 68], [225, 150]], 'Webhook'),
    arrow(p, [[170, 160], [225, 190]], '', { both: true }),
    arrow(p, [[170, 245], [225, 235]], ''),
    arrow(p, [[305, 82], [305, 105]], ''),
    arrow(p, [[385, 125], [440, 61]], ''),
    arrow(p, [[385, 150], [440, 138]], ''),
    arrow(p, [[385, 230], [440, 233]], 'wss', { acc: true, both: true }),
    arrow(p, [[600, 138], [650, 138]], ''),
    arrow(p, [[600, 233], [650, 233]], ''),
    arrow(p, [[800, 138], [840, 138], [840, 215], [880, 215]], ''),
    arrow(p, [[800, 233], [880, 233]], ''),
    arrow(p, [[520, 384], [520, 415]], ''),
    arrow(p, [[600, 443], [625, 443], [625, 348], [650, 348]], 'tick を投入', { seg: 1, lx: 612, ly: 395 }),
    arrow(p, [[725, 376], [725, 415]], '', { both: true }),
    arrow(p, [[800, 348], [880, 348]], '3 回失敗'),
    arrow(p, [[800, 443], [880, 443]], '構造化'),
    arrow(p, [[800, 425], [850, 425], [850, 250], [880, 250]], ''),
    arrow(p, [[800, 120], [840, 120], [840, 66], [880, 66]], '', { dash: true }),
    arrow(p, [[725, 471], [725, 500], [95, 500], [95, 540]], 'Notion API（http・tick・sweep）', { seg: 1, lx: 400, ly: 494 }),
    arrow(p, [[170, 328], [225, 262]], '/webhooks/slack/events'),
    arrow(p, [[760, 471], [760, 650], [170, 650]], 'Slack Web API（http・tick。Slack 有効時のみ）', { seg: 1, lx: 470, ly: 644 }),
  ]);
}

/* ---------------- discussion-map model ---------------- */
{
  const p = 'km';
  D.kinds = svgDoc(p, 1000, 440, '議論の地図のカード（種類と親子関係）', '議題の下に論点、論点の下に選択肢、選択肢の下に賛成の根拠と懸念が並ぶ。前提・リスク・未決・アクション・パーキング・付箋は議題か論点の下に置ける。関係（link）は 2 枚のカードを結ぶ線で、カードではない。決定は論点の状態である。', [
    box(20, 20, 200, 60, '議題 topic', '状態: pending / active / done\n予定時間・累計時間', 'core'),
    box(20, 120, 240, 70, '論点 issue', '問い。状態: diverging →\nconverging → tentative →\ndecided / deferred', 'why'),
    box(20, 230, 200, 60, '選択肢 option', '状態: open / rejected /\nwithdrawn（採用は論点側）', 'ok'),
    box(20, 330, 200, 50, '賛成の根拠 pro', '選択肢または論点の下', 'ok'),
    box(250, 330, 200, 50, '懸念・反対 con', '選択肢または論点の下', 'warn'),
    box(480, 120, 260, 110, '議題か論点の下に置けるカード', '前提・事実 fact ／ リスク risk\n未決 open_question ／ アクション action_item\nパーキング parking ／ 付箋 note（人だけ）', ''),
    box(780, 120, 200, 110, '関係 link（線）', 'opposes 対立 ／ supports 支持\nblocks 先に必要 ／ leads 発展\nanswers 回答', 'ext'),
    box(500, 270, 480, 110, '論点が持つ「決定」の情報', 'optionMode: xor（どれか 1 つ）／ any（両立可）\nchosen（採用した選択肢）・rationale（理由）\nrejectedEvidence（人が「まだ」と答えた根拠）\nreconsider（確定済みの決定への再検討の提案）・revisits（戻った回数）', 'core'),
    arrow(p, [[120, 80], [120, 120]], ''),
    arrow(p, [[120, 190], [120, 230]], ''),
    arrow(p, [[70, 290], [70, 330]], ''),
    arrow(p, [[170, 290], [300, 330]], ''),
    arrow(p, [[260, 155], [480, 165]], '論点の下にも置ける', { lx: 370, ly: 150, dash: true }),
    arrow(p, [[740, 175], [780, 175]], '', { both: true, dash: true }),
    arrow(p, [[220, 160], [500, 300]], '', { dash: true }),
  ]);
}

/* ---------------- data model ---------------- */
{
  const p = 'dm';
  const entity = (x, y, w, title, rows, cls = '') => {
    const h = 30 + rows.length * 17 + 8;
    return `<rect class="box ${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/><text class="ttl" x="${x + 12}" y="${y + 20}">${esc(title)}</text><line class="ln" x1="${x}" y1="${y + 28}" x2="${x + w}" y2="${y + 28}"/>` +
      rows.map((r, i) => `<text class="sub" x="${x + 12}" y="${y + 46 + i * 17}">${esc(r)}</text>`).join('');
  };
  D.datamodel = svgDoc(p, 1080, 640, 'データモデル図（DynamoDB 1 テーブル）', '1 つの会議（M#<id>）のパーティションに、META・ITEM・SEG・EVT・CONN・SRC の行が入る。ソースキー・接続・設定・稼働中の索引は別のパーティションにある。', [
    entity(20, 20, 320, 'M#<id> / META  ＝ Meeting', ['id, title, status: live | ended', 'source: notion{…} | slack{…} | push', 'editKeyHash（SHA-256。鍵は 1 つ）', 'summary, summaryLocked, nextUp', 'revision（画面に見える変更で +1）', 'writeCount（保存のたびに +1 ＝ 楽観ロック）', 'llmCalls（LLM 呼び出しの予約数）', 'aiLockUntil（AI の書込みリース）', 'opWindowStart / opWindowCount', 'eventCount, historyClearedAt', 'tickSeq, tickClaimedAt, endRequested', 'lastSeq, summarizedSeq, itemCounter', 'summarizeFailures, sourceEndedAt', 'calloutBlockIds（Notion の囲み／Slack の返信の ts）', 'linkPendingSince, rotatedAt（リンクの書き込み）', 'transcriptFileId, threadSearchedTs（Slack）'], 'core'),
    entity(380, 20, 320, 'M#<id> / ITEM#<itemId>  ＝ BoardItem', ['id（i1, i2, …）, order, kind, text, detail', 'status, owner, due, parentId', 'optionMode, axis, chosen[], rationale', 'rejectedReason, speaker, plannedMinutes', 'from, to, linkType（関係の線）', 'evidence[≤5], confidence, confirmedBy', 'rejectedEvidence[≤20], reconsider, revisits', 'activeSeconds, activeSince, pos, reactions', 'origin: ai | human, lockedFields[]', 'deleted（墓標）, version, updatedBy'], 'ok'),
    entity(740, 20, 320, 'M#<id> / SEG#<seq 8桁>  ＝ 発話', ['seq（保存順）, sourceId', 'speaker, text', '同じ sourceId の文面が変わると', '新しい seq で追記（最新が有効）'], ''),
    entity(740, 160, 320, 'M#<id> / EVT#<revision 8桁>', ['再生用の変更記録（BoardEvent）', '変更項目・meeting 差分・removed[]', '同じトランザクションで保存', '動かす・スタンプだけの変更は保存しない'], 'why'),
    entity(380, 250, 320, 'M#<id> / CONN#<c> ・ SRC#<key>', ['接続の一覧（配信先）。TTL 24 時間', '会議が作った Notion ブロックへの', '戻り印（削除時にまとめて消す）'], ''),
    entity(20, 360, 320, 'CONN#<c> / META ・ UNAUTH#<c> / META', ['接続 → 会議の逆引き（peer, name）', '認証前のメッセージ回数（最大 3）', 'どちらも TTL で自動削除'], ''),
    entity(380, 370, 320, 'SRC#<sourceKey> / META', ['sourceKey = notion:<blockId> ・ slack:<ch>-<ts>', 'meetingId（1 つのブロックから', '会議が二重に作られない保証。Slack も同じ）'], 'why'),
    entity(740, 300, 320, 'LIVE / <meetingId>', ['稼働中の会議の索引', '鎖の復旧（sweep）が読む', 'ended で行を削除'], ''),
    entity(380, 480, 680, 'CFG / <key>  ＝ 設定ストア（値または原子的カウンター）', ['notion.verificationToken ・ notion.handshakeArmedUntil ・ notion.webhookPathHash（秘密パスのハッシュ）', 'whk:<eventId>（Webhook の重複排除 48h） ・ push:<id>（push トークン: ハッシュ・ラベル）', 'pushuse:<id> ・ pushcount:<id>:<日>（1 日の作成数）', 'deleted-source:<key>（削除した会議のブロック／ハドルを再検知しない墓標。内容は持たない）', 'slk:<eventId>（Slack の配信の重複排除 1 時間。Slack 有効時のみ）'], 'warn'),
    arrow(p, [[340, 80], [380, 80]], '1 : 多'),
    arrow(p, [[700, 70], [740, 70]], '1 : 多'),
    arrow(p, [[160, 20], [160, 6], [900, 6], [900, 20]], '', { dash: true }),
  ]);
}

/* ---------------- meeting state machine ---------------- */
{
  const p = 'sm1';
  D.meetingState = svgDoc(p, 980, 360, '会議のライフサイクル（状態遷移図）', '会議は検知時に live で作られ、tick を繰り返し、終了条件のいずれかで最後の整理（final pass）をして ended になる。ended は終端で、tick は止まるが人の編集は続けられる。', [
    box(20, 130, 180, 80, '（会議なし）', 'Notion ブロックが\n未検知／録音前', 'ext'),
    box(330, 120, 220, 100, 'live（進行中）', 'tick が 15 秒ごとに自己再投入\n取得・要約・配信', 'core'),
    box(760, 120, 200, 100, 'ended（終了）', '終端。tick は停止\n編集・復元・削除は可能\n文字起こしの push は 409', 'ok'),
    arrow(p, [[200, 170], [330, 170]], '', {}),
    txt(265, 60, '作成の条件（いずれか）'),
    txt(265, 78, '・ブロック／ハドルが進行中'),
    txt(265, 94, '・終了から 30 分以内'),
    txt(265, 110, '・管理者の手動／push'),
    arrow(p, [[550, 170], [760, 170]], '', { acc: true }),
    txt(655, 14, '終了の条件（いずれか）'),
    txt(655, 32, 'a. Notion の録音／Slack のハドルの終了後、'),
    txt(655, 48, '   文字起こしが落ち着いた（60 秒以上、新着なし）'),
    txt(655, 64, 'b. 録音／ハドルの終了から 15 分'),
    txt(655, 80, 'c. 作成から 4 時間'),
    txt(655, 96, 'd. 30 分、新しい発話なし（録音中を除く）'),
    txt(655, 112, 'e. 参加者が「会議を終了」（POST …/end）'),
    txt(655, 200, '最終整理: 残りを要約（最大 5 回）→'),
    txt(655, 216, '締めの 1 回 → 状態を ended に'),
    `<path class="ln" d="M400 220 C 380 290, 500 290, 480 222" marker-end="url(#${p}-a)"/>`,
    txt(440, 312, '継続：次の tick を 15 秒後に予約'),
    txt(440, 330, '（取得・要約が失敗しても継続。LLM 予算が尽きても継続）'),
  ]);
}

/* ---------------- issue state machine ---------------- */
{
  const p = 'sm2';
  D.issueState = svgDoc(p, 1000, 400, '論点の状態（決定は「状態」である）', '論点は発散中から収束中を経て、AI の「仮決定」になる。確定できるのは人だけ。人が「まだ」と答えると収束中に戻り、その根拠は AI に再提案されない。確定済みの決定に対し、AI は変更ではなく再検討の提案だけを書く。', [
    box(20, 130, 150, 70, 'diverging', '発散中', ''),
    box(230, 130, 150, 70, 'converging', '収束中', ''),
    box(440, 130, 170, 70, 'tentative', '仮決定（AI が提案）\n「要確認」に出る', 'why'),
    box(700, 130, 180, 70, 'decided', '決定（人が確定）\n状態・採用・理由をロック', 'ok'),
    box(440, 290, 170, 56, 'deferred', '持ち越し（最終整理）', ''),
    arrow(p, [[170, 165], [230, 165]], ''),
    arrow(p, [[380, 165], [440, 165]], 'AI が\n収束を検知', { lx: 410, ly: 150 }),
    arrow(p, [[610, 165], [700, 165]], '人が\n「確定」', { acc: true, lx: 655, ly: 150 }),
    `<path class="ln" d="M525 130 C 480 60, 330 60, 305 128" marker-end="url(#${p}-a)"/>`,
    txt(410, 56, '人が「まだ」→ 収束中へ。根拠は rejectedEvidence に記録'),
    `<path class="ln dash" d="M790 200 C 790 250, 560 250, 520 202" marker-end="url(#${p}-a)"/>`,
    txt(690, 262, '人が状態を変える／AI の「再検討」を受けて戻す'),
    `<path class="ln dash" d="M180 130 C 180 80, 75 80, 75 128" marker-end="url(#${p}-a)"/>`,
    txt(130, 74, '議論が戻る → revisits +1', 'middle'),
    arrow(p, [[525, 200], [525, 290]], '決まらずに終了', { dash: true, lx: 585, ly: 250 }),
    txt(500, 380, 'AI は decided にできない（要求しても tentative に直る）。確定済みの論点の変更は skip し、reconsider の文だけを書ける。'),
  ]);
}

/* ---------------- item lock / tombstone ---------------- */
{
  const p = 'sm3';
  D.itemState = svgDoc(p, 980, 440, 'カードのロックと墓標（状態遷移図）', 'カードは AI 管理、人がロック、削除済み（墓標）の 3 状態を持つ。人が編集した欄はロックされ AI は上書きできない。削除は墓標として残り、AI は復活させられない。墓標は 300 件を超えると古いものから本当に消える。', [
    box(40, 150, 230, 100, 'AI 管理', 'lockedFields = [ ]\nAI が更新・削除できる\n（人が作ったカードは AI 削除不可）', 'core'),
    box(380, 150, 230, 100, '人がロック', 'lockedFields ≠ [ ]\nロックされた欄は AI 更新不可\nAI はカードを削除できない', 'why'),
    box(720, 150, 230, 100, '削除済み（墓標）', 'deleted = true（行は残る）\n配下のカードも非表示\nAI の同文再追加は duplicate', 'warn'),
    arrow(p, [[155, 60], [155, 150]], 'AI が add', { lx: 110, ly: 105 }),
    arrow(p, [[495, 60], [495, 150]], '人が add（入れた欄がロック）', { lx: 495, ly: 52 }),
    arrow(p, [[270, 180], [380, 180]], '人が update', { lx: 325, ly: 172 }),
    arrow(p, [[380, 225], [270, 225]], '人が unlock', { lx: 325, ly: 250 }),
    arrow(p, [[610, 180], [720, 180]], '人が delete', { lx: 665, ly: 172 }),
    arrow(p, [[720, 225], [610, 225]], '人が restore', { lx: 665, ly: 250 }),
    `<path class="ln" d="M155 250 L155 340 L835 340 L835 252" marker-end="url(#${p}-a)"/>`,
    `<rect class="lbl-bg" x="330" y="326" width="330" height="18"/>${txt(495, 340, 'AI が remove（AI 製・ロックなし・確定なしだけ。1 回に 5 件まで）')}`,
    `<path class="ln dash" d="M835 150 L835 100 L930 100 L930 330 L860 330" marker-end="url(#${p}-a)"/>`,
    txt(880, 92, '墓標が 300 件超 → 古い順に完全削除'),
    txt(495, 395, '内容を変える操作は version を +1 し、updatedBy に編集者名（AI は「AI」）を記録する。'),
    txt(495, 413, '人の update / delete / restore / unlock / confirm / reject は baseVersion が現在と違うと conflict。動かす・スタンプは version を変えない。'),
  ]);
}

/* ---------------- sequences ---------------- */
D.seqDetect = seq('sq1', 'シーケンス図：会議の自動検知（Webhook）', '管理者が webhook-arm で秘密のパスの URL を作り、Notion の購読を登録する。以降は Notion の page.content_updated を http Lambda が署名と日時で検証し、ページ内の録音中ブロックから会議を作ってボードのリンクを書き込み、最初の tick を予約する。', [
  { id: 'a', label: '管理者', sub: '初回のみ', cls: 'ext' },
  { id: 'n', label: 'Notion', sub: 'API / Webhook', cls: 'ext' },
  { id: 'h', label: 'http Lambda', sub: 'handleWebhook', cls: 'core' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
  { id: 'q', label: 'SQS tick キュー', cls: 'why' },
], [
  { frag: '初回設定（運用手引き §3）' },
  { gap: 6 },
  { f: 'a', t: 'h', text: 'POST /api/admin/webhook-arm' },
  { f: 'h', t: 'd', text: 'パスのハッシュ保存・旧トークン削除・10 分の窓を開く' },
  { f: 'h', t: 'a', text: '{webhookUrl（秘密のパス）, armedUntil} は 1 度だけ', dash: true },
  { f: 'a', t: 'n', text: 'Notion に購読を登録（URL を入力）' },
  { f: 'n', t: 'h', text: 'POST …/webhooks/notion/<秘密> {verification_token}' },
  { f: 'h', t: 'd', text: '窓の内側で、トークン未保存のときだけ保存（窓を閉じる）' },
  { endfrag: true },
  { note: '参加者が AI ミーティングノートの録音を開始', at: 'n' },
  { f: 'n', t: 'h', text: 'POST …/webhooks/notion/<秘密>\npage.content_updated + X-Notion-Signature' },
  { f: 'h', t: 'd', text: '秘密のパス（ハッシュ照合）→ 署名 → 日時（48 時間以内）\n→ イベント ID の重複排除（setIfAbsent）' },
  { f: 'h', t: 'n', text: 'ページ直下・ページ自身・Webhook が名指しした\nブロックから meeting_notes を探す' },
  { f: 'n', t: 'h', text: '録音中のブロック', dash: true },
  { f: 'h', t: 'd', text: 'SRC#notion:<blockId> を確認 → なければ会議＋SRC を\n条件付きトランザクションで作成' },
  { f: 'h', t: 'n', text: '「ライブ議事ボード」囲み（リンク 1 つ）を追記' },
  { f: 'h', t: 'q', text: '最初の tick を投入（遅延 0 秒）', acc: true },
], { colW: 200 });

D.seqSweep = seq('sq1b', 'シーケンス図：定期巡回による検知と鎖の復旧', 'Webhook が届かなかったときの保険。EventBridge が 1 分ごとに sweep Lambda を起動し、まず止まった tick の鎖を直し、次に Notion の最近のミーティングノートから会議の取りこぼしを拾う。', [
  { id: 'e', label: 'EventBridge', sub: '1 分ごと', cls: '' },
  { id: 's', label: 'sweep Lambda', sub: 'app.sweep()', cls: 'core' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
  { id: 'q', label: 'SQS tick キュー', cls: 'why' },
  { id: 'n', label: 'Notion API', cls: 'ext' },
], [
  { f: 'e', t: 's', text: '起動' },
  { f: 's', t: 'd', text: 'LIVE 索引 → 各会議の tickClaimedAt を確認' },
  { f: 's', t: 'q', text: '15 秒＋300 秒以上止まっている鎖の tick を再投入\n（健全な鎖とは重複として collapse）', acc: true },
  { note: 'ここまでは Notion に依存しない', at: 's', to: 'd' },
  { f: 's', t: 'n', text: 'POST /v1/blocks/meeting_notes/query {limit: 20}' },
  { f: 's', t: 'd', text: '各ブロックを判定（録音中、または 30 分以内に終了、\nSRC 行なし、削除の墓標なし）' },
  { f: 's', t: 'n', text: '新規の会議にリンクを書き込み' },
  { f: 's', t: 'q', text: '新規の会議の最初の tick を投入', acc: true },
], { colW: 190 });

D.seqSlack = seq('sq1c', 'シーケンス図：Slack ハドルの検知と文字起こしの取得', 'Slack を有効にしたときだけ。ハドルが始まると Slack が署名つきのイベントを http Lambda に送る。署名・ワークスペースとアプリ・重複・上限を確かめてから会議を作り、最初の tick を予約したあとで、ボードのリンクをハドルのスレッドに返信する。以降は既存の tick が Web API でスレッドと文字起こしのファイルを読み、ハドルの終了を見て会議を終える。', [
  { id: 's', label: 'Slack', sub: 'Events API / Web API', cls: 'ext' },
  { id: 'h', label: 'http Lambda', sub: 'handleSlackEvent', cls: 'core' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
  { id: 'q', label: 'SQS tick キュー', cls: 'why' },
  { id: 't', label: 'tick Lambda', sub: 'app.tick()', cls: 'core' },
], [
  { note: 'ハドルが始まる（ボットが入っているチャンネル）', at: 's' },
  { f: 's', t: 'h', text: 'POST /webhooks/slack/events\nX-Slack-Signature, X-Slack-Request-Timestamp' },
  { f: 'h', t: 'h', text: '署名（HMAC、5 分以内）→ ワークスペースとアプリ → 重複（slk:<id>）\n→ 同時に動くハドルの上限（全体 20、チャンネルごと 3）' },
  { f: 'h', t: 'd', text: 'SRC#slack:<ch>-<ts> を確認 → なければ会議（source: slack）を\n条件付きトランザクションで作成。linkPendingSince を記録' },
  { f: 'h', t: 'q', text: '最初の tick を投入（リンクの返信より先）', acc: true },
  { f: 'h', t: 's', text: 'chat.postMessage（thread_ts = ハドル）\nボードのリンクを 1 回だけ試す（5 秒で打ち切り）' },
  { f: 'h', t: 'd', text: '返信の ts を calloutBlockIds に保存、linkPendingSince を空に', dash: true },
  { frag: '以降の tick（ハドルの最中と、終了後の猶予のあいだ）' },
  { gap: 6 },
  { f: 't', t: 'd', text: 'まだリンクが未投稿・書き換え待ちなら、先にリンクを書く（linkPendingSince）' },
  { f: 't', t: 's', text: 'conversations.replies（ハドルの状態とスレッド）' },
  { f: 't', t: 's', text: 'files.info（固定した文字起こしのファイル）、users.info（話者名）' },
  { f: 't', t: 'd', text: '差分のセグメントを保存 → 要約（Notion と同じ）' },
  { endfrag: true },
  { note: 'ハドルが終わると room の終了が読め、設定どおりの猶予のあとで会議が終了', at: 't', to: 'd' },
], { colW: 192 });

D.seqTick = seq('sq2', 'シーケンス図：tick と要約のループ', 'SQS のメッセージで起動した tick が、番号で自分の番だと確保してから文字起こしを取得・保存する。要約が必要なら LLM の呼び出しを先に予約（llmCalls+1 を保存）し、呼び出し、結果を AI リースの下で最新の盤面に適用して配信する。', [
  { id: 'q', label: 'SQS tick キュー', cls: 'why' },
  { id: 't', label: 'tick Lambda', sub: 'app.tick()', cls: 'core' },
  { id: 'n', label: 'Notion API', cls: 'ext' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
  { id: 'c', label: 'Claude', sub: 'Bedrock', cls: 'ext' },
  { id: 'b', label: 'ブラウザ', sub: 'WebSocket', cls: 'ext' },
], [
  { f: 'q', t: 't', text: '{meetingId, seq}' },
  { f: 't', t: 'd', text: '確保: seq == tickSeq なら tickSeq+1 を保存\n（重複・古い番号・ended は何もせず終了）' },
  { f: 't', t: 'n', text: '録音状態と文字起こしの子ブロックを取得' },
  { f: 't', t: 'd', text: '差分のセグメント保存（20,000 行・200 万文字まで）' },
  { f: 't', t: 't', text: '終了判定／要約の要否（400 文字 or 45 秒）' },
  { frag: '要約するとき（1 tick に 1 回。最終整理は最大 5 回）' },
  { gap: 6 },
  { f: 't', t: 'd', text: '① llmCalls+1 を先に保存（予約。上限 600）' },
  { f: 't', t: 'c', text: '② update_board（厳密なツール呼び出し、最大 8,000 出力トークン）' },
  { f: 'c', t: 't', text: 'tool_use {summary, nextUp, ops[]}', dash: true },
  { f: 't', t: 'd', text: '③ aiLockUntil = 今+3 秒（人の書込みは待たされる）' },
  { f: 't', t: 'd', text: '④ 最新の盤面を読み applyAiResult → 1 回のコミットで\n保存・リース解除・イベント記録' },
  { f: 't', t: 'b', text: 'BoardPatch（revision+1。purge した ID は removed）', acc: true },
  { endfrag: true },
  { f: 't', t: 'q', text: '継続なら次の tick（遅延 15 秒、seq = 新しい tickSeq）', acc: true },
  { note: '終了のときは status=ended を同じ patch で配信し、次の tick は投入しない', at: 't', to: 'd' },
], { colW: 176 });

D.seqRealtime = seq('sq5', 'シーケンス図：リアルタイム配信とプレゼンス', 'WebSocket は認証なしで接続でき、最初のメッセージで鍵を送る。認証できた接続だけが登録され、盤面の patch とほかの参加者のプレゼンスを受け取る。キーは URL に載らない。', [
  { id: 'b', label: 'ブラウザ A', sub: 'store / realtime', cls: 'ext' },
  { id: 'w', label: 'ws Lambda', sub: '$connect / $default', cls: 'core' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
  { id: 'o', label: 'ブラウザ B', sub: '同じ会議', cls: 'ext' },
], [
  { f: 'b', t: 'w', text: 'wss://<site>/ws（CloudFront 経由・認証情報なし）' },
  { f: 'w', t: 'b', text: '秘密ヘッダーを確認して接続を受理（何も登録しない）', dash: true },
  { f: 'b', t: 'w', text: '{type:"auth", meetingId, key, name}' },
  { f: 'w', t: 'd', text: '鍵のハッシュを照合 → 接続数 < 50 → 登録 → 再照合' },
  { f: 'w', t: 'b', text: '{type:"auth_ok", peer} ／ 失敗は auth_failed（invalid | full）して切断', dash: true },
  { f: 'b', t: 'w', text: '{type:"presence", cursor, selection}（512 バイトまで、5 回/秒まで）' },
  { f: 'w', t: 'o', text: 'PresenceMessage（peer, name）を中継。保存はしない', acc: true },
  { note: '誰かが編集／AI が更新するたび', at: 'w' },
  { f: 'w', t: 'b', text: 'BoardPatch {revision, items, meeting?, removed?}', acc: true },
  { f: 'w', t: 'o', text: 'BoardPatch（同じもの）', acc: true },
  { f: 'b', t: 'w', text: '{type:"ping"} を 4 分ごと（10 分の無通信切断を防ぐ）' },
], { colW: 230 });

D.seqEdit = seq('sq3', 'シーケンス図：人の編集と競合・書込み制限', '参加者 A の更新は成功して全員に配信される。古い版を基準にした B の更新は 409 conflict で拒否され、現在の内容が返る。1 秒に 20 件を超えると 429、AI が盤面を保存中なら最長 1.5 秒待って 503。どちらも Retry-After: 1。', [
  { id: 'a', label: '参加者 A', sub: 'ブラウザ', cls: 'ext' },
  { id: 'b', label: '参加者 B', sub: 'ブラウザ', cls: 'ext' },
  { id: 'h', label: 'http Lambda', sub: 'applyOp', cls: 'core' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
], [
  { note: 'A も B も i3（version 2）を表示している', at: 'a', to: 'b' },
  { f: 'a', t: 'h', text: 'POST …/ops {op:"update", id:"i3", baseVersion:2, fields}' },
  { f: 'h', t: 'd', text: '読込 → 制限・リースの確認 → applyHumanOp →\nコミット（writeCount 一致が条件）' },
  { f: 'h', t: 'a', text: '200 {outcome:{ok:true, item（version 3）}}', dash: true },
  { f: 'h', t: 'b', text: 'WebSocket：BoardPatch（i3 version 3）', acc: true },
  { f: 'b', t: 'h', text: 'POST …/ops {… baseVersion:2 …}' },
  { f: 'h', t: 'b', text: '409 {outcome:{ok:false, reason:"conflict", current}}', dash: true },
  { note: '現在の内容を見て、基準を version 3 に進めて再保存', at: 'b' },
  { frag: '混み合っているとき' },
  { gap: 6 },
  { f: 'b', t: 'h', text: '1 秒に 21 件目の書込み' },
  { f: 'h', t: 'b', text: '429 rate_limited  Retry-After: 1', dash: true },
  { f: 'b', t: 'h', text: 'AI が結果を保存中（aiLockUntil が未来）' },
  { f: 'h', t: 'b', text: '100ms 刻みで最長 1.5 秒待機 → 503 busy  Retry-After: 1', dash: true },
  { endfrag: true },
], { colW: 245 });

D.seqEnd = seq('sq6', 'シーケンス図：会議の終了', '終了は 2 通りで起きる。参加者が「会議を終了」を押すと、要求だけを記録して tick を起こす。Notion の録音終了・無発話・4 時間経過の場合は tick が自分で判断する。どちらも最後の整理（final pass）は tick が行い、ボードが締められて ended になる。', [
  { id: 'b', label: 'ブラウザ', sub: '「会議を終了」', cls: 'ext' },
  { id: 'h', label: 'http Lambda', sub: 'endMeeting', cls: 'core' },
  { id: 'q', label: 'SQS tick キュー', cls: 'why' },
  { id: 't', label: 'tick Lambda', sub: 'final pass', cls: 'core' },
  { id: 'c', label: 'Claude', cls: 'ext' },
], [
  { f: 'b', t: 'h', text: 'POST /api/meetings/{id}/end' },
  { f: 'h', t: 'h', text: 'endRequested = true を保存（冪等）' },
  { f: 'h', t: 'q', text: 'いまの seq の tick を投入（遅延 0 秒）', acc: true },
  { f: 'h', t: 'b', text: '200 {ok:true}', dash: true },
  { f: 'q', t: 't', text: 'tick（重複は dropped）' },
  { f: 't', t: 'c', text: '残りの文字起こしを要約（最大 5 回、失敗しても続行）' },
  { f: 't', t: 'c', text: '残りがなければ締めの 1 回（トピックを done、未決の論点を deferred、要約を結論に）' },
  { f: 't', t: 'b', text: 'status=ended・endedAt を保存し、最後の変更と同じ patch で配信', acc: true },
  { note: '以後 tick は予約されない。編集・復元・書き出し・削除は引き続き可能', at: 't' },
], { colW: 200 });

D.seqReconnect = seq('sq4', 'シーケンス図：切断と再接続', 'WebSocket が切れるとブラウザは指数バックオフ（1〜15 秒）で再接続し、切断中は 15 秒ごとにスナップショットを取り直す。接続できたら認証し直し、revision の飛びを見つけたら取り直す。', [
  { id: 'b', label: 'ブラウザ', sub: 'store / realtime', cls: 'ext' },
  { id: 'w', label: 'WebSocket', cls: '' },
  { id: 'h', label: 'HTTP API', sub: 'GET /api/meetings/{id}', cls: 'core' },
], [
  { f: 'w', t: 'b', text: 'BoardPatch（revision 7）', acc: true },
  { note: '回線が切れる → 画面は「再接続中…」', at: 'b', to: 'w' },
  { f: 'b', t: 'b', text: '1 → 2 → 4 → 8 → 15 秒（上限）の間隔で再接続を試みる' },
  { f: 'b', t: 'h', text: '切断中は 15 秒ごと（接続中は 60 秒ごと）にスナップショットを取得' },
  { note: 'この間にサーバーは revision 8、9 に進む', at: 'w', to: 'h' },
  { f: 'b', t: 'w', text: '再接続 → {type:"auth", …}' },
  { f: 'w', t: 'b', text: 'auth_ok →「接続中」', dash: true },
  { f: 'b', t: 'h', text: '接続のたびにスナップショットを取り直す' },
  { f: 'h', t: 'b', text: 'BoardSnapshot（revision 9）で置き換え', dash: true },
  { f: 'w', t: 'b', text: 'BoardPatch（revision 12、手元は 10）→ 飛びを検知して取り直す', acc: true },
], { colW: 300 });

/* ---------------- trust boundary (security page) ---------------- */
{
  const p = 'tb';
  D.trust = svgDoc(p, 1040, 400, '信頼の境界と入口', 'インターネット側のすべての入口は CloudFront（と WAF）を通る。リンクの持ち主は会議 1 件の読み書きができる。管理者キーは運用者だけが持ち、push トークンはボードを作ることしかできない。Notion の Webhook は秘密のパスと署名の両方が要る。', [
    zone(10, 10, 280, 380, '信頼しない世界'),
    box(25, 40, 250, 60, 'リンクを知らない人', 'API・WebSocket・Webhook を叩く\n（401/404/403/429 で止まる）', 'warn'),
    box(25, 120, 250, 60, 'リンクを知っている人', '会議 1 件を読み書きできる\n（見るだけの権限は無い）', ''),
    box(25, 200, 250, 60, 'Notion のページを読める人', 'ボードのリンクが見える\n＝ 編集できる', ''),
    box(25, 280, 250, 80, '文字起こし・カードの文字\nLLM の出力', 'すべて「データ」。検証・長さ制限・\n不可視文字の除去・プロンプト注入対策', 'warn'),
    zone(330, 10, 320, 380, 'エッジ（CloudFront + WAF）'),
    box(345, 40, 290, 50, '1 つのドメイン', '/ ・ /api/* ・ /webhooks/* ・ /ws', ''),
    box(345, 105, 290, 50, 'WAF', 'IP 別レート制限・既知の悪い入力を遮断', 'warn'),
    box(345, 170, 290, 50, 'セキュリティヘッダー', 'CSP・HSTS・nosniff・no-referrer', ''),
    box(345, 235, 290, 60, '秘密ヘッダー x-origin-verify', '付いていない要求は API が 403\n（execute-api を直接叩いても使えない）', 'why'),
    box(345, 310, 290, 60, 'API Gateway の流量クラス', 'API 200/s・Webhook 5/s・管理 1/s・WS 50/s', ''),
    zone(690, 10, 340, 380, 'アプリ（Lambda）と保管庫'),
    box(705, 40, 310, 56, '鍵は SHA-256 ハッシュだけ保存', '定数時間で照合。不明な会議と誤った鍵は同じ 404', 'ok'),
    box(705, 110, 310, 56, '管理者キー（SSM）', '運用者だけ。32 文字以上。拡張機能は持たない', 'ok'),
    box(705, 180, 310, 56, 'push トークン（失効できる）', 'ボードを作るだけ。1 日 20 件まで', 'ok'),
    box(705, 250, 310, 56, 'Webhook（Notion・Slack）', 'Notion：秘密のパス＋署名＋日時＋重複排除\nSlack：署名（5 分以内）＋ワークスペースとアプリ', 'ok'),
    box(705, 320, 310, 50, 'DynamoDB・SSM・Bedrock', '関数ごとの最小権限の IAM', 'ok'),
    arrow(p, [[275, 70], [345, 65]], ''),
    arrow(p, [[275, 150], [345, 70]], ''),
    arrow(p, [[635, 65], [705, 68]], ''),
  ]);
}

export default D;
