import { box, zone, arrow, svgDoc, seq } from './diagrams.mjs';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const D = {};

/* ---------------- context ---------------- */
{
  const p = 'ctx';
  D.context = svgDoc(p, 980, 300, 'システムコンテキスト図', '参加者は Notion で AI ミーティングノートを録音し、meet-up が Notion から文字起こしを取得して Claude で構造化し、ブラウザのボードへリアルタイム配信する。', [
    box(20, 110, 170, 70, '会議の参加者', 'ブラウザで Notion と\nボードを開く', 'ext'),
    box(280, 20, 200, 70, 'Notion', 'AI ミーティングノート\n（録音・文字起こし）', 'ext'),
    box(400, 150, 220, 90, 'meet-up', '検知 → 取得 → 要約 →\n配信・編集', 'core'),
    box(760, 20, 200, 70, 'Claude Haiku 5.5', 'Amazon Bedrock 経由\n（または Anthropic API）', 'ext'),
    box(760, 190, 200, 70, 'ライブ議事ボード', 'Web ページ（SPA）\n共有リンクで開く', 'ok'),
    arrow(p, [[105, 110], [105, 55], [280, 55]], '① 録音を開始', { lx: 190, ly: 46 }),
    arrow(p, [[400, 90], [460, 150]], '② Webhook / 定期巡回で検知\n③ 文字起こしをポーリング', { lx: 330, ly: 118 }),
    arrow(p, [[560, 150], [560, 55], [760, 55]], '④ 新しい発話を要約', { lx: 660, ly: 46, seg: 1 }),
    arrow(p, [[620, 215], [760, 215]], '⑤ 差分を push', { acc: true }),
    arrow(p, [[190, 160], [400, 195]], '⑥ 閲覧・修正・共有', { both: true, lx: 290, ly: 200 }),
    arrow(p, [[510, 150], [480, 90]], 'ボードのリンクを\nページに書き込む', { dash: true, lx: 600, ly: 112 }),
  ]);
}

/* ---------------- hexagonal ---------------- */
{
  const p = 'hex';
  const list = (x, y, items) => items.map((t, i) => `<text x="${x}" y="${y + i * 17}" class="sub">${esc(t)}</text>`).join('');
  D.hex = svgDoc(p, 1040, 470, 'ヘキサゴナル構造（層と依存の向き）', '入口（handlers と local サーバー）が app のユースケースを呼び、app は core の純粋関数と ports のインターフェースだけに依存する。adapters と local が ports を実装する。', [
    zone(10, 10, 220, 450, '入口（駆動側）'),
    box(25, 40, 190, 150, 'src/handlers', 'Lambda エントリーポイント', ''),
    list(40, 130, ['http.ts  ← API Gateway HTTP', 'ws.ts  ← WebSocket', 'tick.ts ← SQS / sweep.ts ← 定期']),
    box(25, 210, 190, 110, 'src/local/server.ts', 'ローカル開発サーバー\n(node:http + ws)', ''),
    box(25, 340, 190, 100, 'bootstrap.ts / main.ts', '組み立て（依存の注入）\n実装を選んで createApp へ', 'why'),
    zone(270, 10, 240, 450, 'src/app（ユースケース）'),
    box(285, 40, 210, 60, 'http.ts / ws.ts', 'route()・wsConnect()', ''),
    box(285, 120, 210, 320, 'app.ts  createApp(deps, config)', '', 'core'),
    list(298, 190, ['handleWebhook / detectPage', 'sweep / ensureMeetingForBlock', 'createMeetingManually', 'tick（取得→差分→要約→終了）', 'getSnapshot / getTranscript', 'applyOp（人の編集）', 'ingestSegments / endMeeting', 'connect / disconnect', 'setupInfo', '', '共通: transact()（楽観ロック再試行）', '       broadcast()（patch 配信）']),
    zone(550, 10, 220, 450, 'src/core（純粋ドメイン・I/O なし）'),
    box(565, 40, 190, 50, 'types.ts', 'データ型（契約）', 'ok'),
    box(565, 100, 190, 50, 'board.ts', 'AI / 人の編集ルール', 'ok'),
    box(565, 160, 190, 50, 'transcript.ts', '差分・要約判定・終了判定', 'ok'),
    box(565, 220, 190, 50, 'notion.ts', 'Notion ペイロード解析・署名', 'ok'),
    box(565, 280, 190, 50, 'prompt.ts', 'プロンプト・ツールスキーマ', 'ok'),
    box(565, 340, 190, 50, 'auth.ts / wire.ts', '鍵の照合・配信用の形', 'ok'),
    box(565, 400, 190, 50, 'ports.ts', 'I/O のインターフェース', 'why'),
    zone(810, 10, 220, 450, 'ports の実装（被駆動側）'),
    box(825, 40, 190, 230, 'src/adapters', '本番用', ''),
    list(838, 100, ['dynamo.ts   DynamoDB', 'apigw.ts    WebSocket 配信', 'sqs.ts      tick の予約', 'ssm.ts      秘密情報', 'notion-http.ts  Notion API', 'claude.ts   Claude', 'system.ts   時計・乱数・ログ']),
    box(825, 290, 190, 150, 'src/local', 'オフライン用', ''),
    list(838, 350, ['memory.ts  インメモリ実装', '  + FakeNotion（模擬 Notion）', 'demo-summarizer.ts', '  （LLM なしの規則ベース）']),
    arrow(p, [[215, 70], [285, 70]], ''),
    arrow(p, [[390, 100], [390, 120]], ''),
    arrow(p, [[495, 200], [565, 125]], '純粋関数を\n呼ぶ', { lx: 528, ly: 190 }),
    arrow(p, [[495, 425], [565, 425]], '依存', { lx: 530, ly: 416 }),
    arrow(p, [[825, 240], [755, 415]], '実装', { dash: true, lx: 800, ly: 330 }),
    arrow(p, [[825, 425], [755, 430]], '実装', { dash: true, lx: 792, ly: 446 }),
    arrow(p, [[120, 340], [120, 320]], '', { dash: true }),
  ]);
}

/* ---------------- deployment ---------------- */
{
  const p = 'dep';
  D.deploy = svgDoc(p, 1100, 600, 'AWS デプロイ構成図', 'ブラウザと Notion Webhook は CloudFront に入り、静的ファイルは S3、API は API Gateway HTTP API 経由で http Lambda に届く。WebSocket はブラウザから API Gateway に直接つながる。SQS の遅延キューが tick Lambda を繰り返し起動し、EventBridge が sweep Lambda を 1 分ごとに起動する。状態は DynamoDB の 1 テーブルに保存する。', [
    zone(200, 10, 890, 580, 'AWS アカウント（スタック MeetUpStack、既定リージョン ap-northeast-1）'),
    box(20, 40, 150, 50, 'Notion', 'Webhook 送信元', 'ext'),
    box(20, 110, 150, 60, 'ブラウザ', '参加者のボード画面', 'ext'),
    box(20, 280, 150, 60, 'Chrome 拡張', '任意・実験的\nAPI へ文字起こしを push', 'ext'),
    box(20, 440, 150, 60, 'Notion API', 'api.notion.com', 'ext'),
    box(230, 40, 150, 130, 'CloudFront', 'HTTPS 終端\nPriceClass_200', ''),
    box(430, 36, 160, 50, 'S3 バケット', 'SPA（非公開・OAC）', ''),
    box(430, 110, 160, 56, 'HTTP API', '/api/* /webhooks/notion\nスロットル 20rps', ''),
    box(640, 110, 150, 56, 'http Lambda', '256MB / 15 秒', 'core'),
    box(430, 205, 160, 56, 'WebSocket API', 'ステージ prod\n$connect / $disconnect', ''),
    box(640, 205, 150, 56, 'ws Lambda', '256MB / 10 秒', 'core'),
    box(430, 330, 160, 44, 'EventBridge', 'rate(1 minute)', ''),
    box(430, 410, 160, 56, 'sweep Lambda', '256MB / 30 秒', 'core'),
    box(640, 310, 150, 56, 'SQS tick キュー', '遅延キュー\n可視性 150 秒', 'why'),
    box(640, 410, 150, 56, 'tick Lambda', '512MB / 120 秒', 'core'),
    box(870, 36, 200, 56, 'SSM Parameter Store', '/meet-up/* SecureString\n全 Lambda が起動時に読む', ''),
    box(870, 190, 200, 70, 'DynamoDB', '単一テーブル・オンデマンド\n全 Lambda が読み書き', 'ok'),
    box(870, 312, 200, 50, 'SQS DLQ', '3 回失敗した tick', 'warn'),
    box(870, 408, 200, 60, 'Amazon Bedrock', 'Claude Haiku 5.5\n（tick からのみ）', 'ext'),
    box(230, 520, 200, 44, 'CloudWatch Logs', '関数ごと・2 週間保持', ''),
    box(450, 520, 200, 44, 'AWS Budgets', '任意（budgetEmail 指定時）', ''),
    arrow(p, [[170, 65], [230, 65]], 'Webhook'),
    arrow(p, [[170, 140], [230, 140]], 'HTTPS'),
    arrow(p, [[380, 61], [430, 61]], ''),
    arrow(p, [[380, 138], [430, 138]], ''),
    arrow(p, [[590, 138], [640, 138]], ''),
    arrow(p, [[95, 170], [95, 233], [430, 233]], 'wss://（直接接続）', { seg: 1, lx: 300, ly: 226, acc: true, both: true }),
    arrow(p, [[590, 233], [640, 233]], ''),
    arrow(p, [[510, 374], [510, 410]], ''),
    arrow(p, [[715, 366], [715, 410]], 'tick 起動 / 次回分を投入', { both: true, lx: 715, ly: 394 }),
    arrow(p, [[640, 152], [616, 152], [616, 338], [640, 338]], '初回\ntick', { seg: 1, lx: 598, ly: 290 }),
    arrow(p, [[790, 337], [870, 337]], ''),
    arrow(p, [[790, 438], [870, 438]], '要約'),
    arrow(p, [[790, 128], [960, 128], [960, 190]], '', {}),
    arrow(p, [[790, 233], [870, 233]], ''),
    arrow(p, [[775, 410], [775, 388], [960, 388], [960, 362]], '', { dash: true }),
    arrow(p, [[960, 312], [960, 260]], '', {}),
    arrow(p, [[715, 466], [715, 490], [95, 490], [95, 500]], 'Notion API 呼び出し（http・tick・sweep から。検知／文字起こし取得／リンク書き込み）', { seg: 1, lx: 420, ly: 484 }),
  ]).replace('<path class="ln dash" d="M775 410L775 388L960 388L960 362"', '<path class="ln" d="M775 410L775 388L840 388L840 240L870 240"');
}

/* ---------------- data model ---------------- */
{
  const p = 'dm';
  const entity = (x, y, w, title, rows, cls = '') => {
    const h = 30 + rows.length * 17 + 8;
    return `<rect class="box ${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/><text class="ttl" x="${x + 12}" y="${y + 20}">${esc(title)}</text><line class="ln" x1="${x}" y1="${y + 28}" x2="${x + w}" y2="${y + 28}"/>` +
      rows.map((r, i) => `<text class="sub" x="${x + 12}" y="${y + 46 + i * 17}">${esc(r)}</text>`).join('');
  };
  D.datamodel = svgDoc(p, 1040, 520, 'データモデル図', '1 つの会議（Meeting）が、多数のボード項目（BoardItem）、文字起こしセグメント（TranscriptSegment）、WebSocket 接続を持つ。ソースキーの行が Notion ブロックと会議を 1 対 1 に結びつける。', [
    entity(380, 20, 280, 'Meeting（会議）  M#<id> / META', ['id, title, status: live | ended', 'source: notion{pageId, blockId} | push', 'editKeyHash, viewKeyHash（SHA-256）', 'summary, summaryLocked', 'revision（画面に見える変更ごとに +1）', 'writeCount（保存のたびに +1 = 楽観ロック）', 'lastSeq, summarizedSeq, itemCounter', 'tickSeq, tickClaimedAt, endRequested', 'summarizeFailures, sourceEndedAt', 'createdAt, updatedAt, endedAt', 'lastTranscriptAt, lastSummarizedAt'], 'core'),
    entity(20, 20, 280, 'BoardItem（項目）  ITEM#<itemId>', ['id（i1, i2, …）, order', 'kind: topic | decision |', '      open_question | action_item', 'text, detail, status, owner, due', 'topicId（親トピック）', 'origin: ai | human', 'lockedFields[]（人が編集した欄）', 'deleted（墓標）, version', 'updatedAt, updatedBy'], 'ok'),
    entity(740, 20, 280, 'TranscriptSegment  SEG#<seq 8桁>', ['seq（保存順の通し番号）', 'sourceId（Notion は <ブロックid>:<連番>）', 'speaker, text', '', '同じ sourceId の文面が変わると', '新しい seq で追記される（最新が有効）'], ''),
    entity(20, 330, 280, 'ソース束縛  SRC#<sourceKey> / META', ['sourceKey = notion:<blockId>', 'meetingId', '', '同じ Notion ブロックから会議が', '二重に作られないことを保証'], 'why'),
    entity(380, 330, 280, '接続  M#<id>/CONN#<c> と CONN#<c>/META', ['connectionId, meetingId', 'ttl（24 時間後に自動削除）', '', '会議 → 接続一覧（配信先）と', '接続 → 会議（切断時の逆引き）の 2 行'], ''),
    entity(740, 330, 280, '設定  CFG#<key> / META', ['key = notion.verificationToken', 'value', '', 'Notion Webhook の検証トークン', '（最初の 1 回だけ。管理者が消去可）'], 'warn'),
    arrow(p, [[380, 110], [300, 110]], '1 : 多'),
    arrow(p, [[660, 80], [740, 80]], '1 : 多'),
    arrow(p, [[160, 330], [160, 310], [420, 310], [420, 262]], '1 : 1（Notion 由来の会議のみ）', { seg: 1, lx: 290, ly: 303 }),
    arrow(p, [[520, 330], [520, 262]], '1 : 多', { lx: 548, ly: 300 }),
  ]);
}

/* ---------------- meeting state machine ---------------- */
{
  const p = 'sm1';
  D.meetingState = svgDoc(p, 980, 330, '会議のライフサイクル（状態遷移図）', '会議は検知時に live で作成され、tick を繰り返し、5 つの終了条件のいずれかで ended になる。ended は終端状態で、tick は止まるが人の編集は引き続き可能。', [
    box(20, 120, 180, 80, '（会議なし）', 'Notion ブロックが\nnot_started / 未検知', 'ext'),
    box(330, 110, 220, 100, 'live（進行中）', 'tick が 15 秒ごとに自己再投入\n文字起こし取得・要約・配信', 'core'),
    box(760, 110, 200, 100, 'ended（終了）', '終端。tick は停止\n編集・閲覧は引き続き可能\n文字起こし push は 409', 'ok'),
    arrow(p, [[200, 160], [330, 160]], '', {}),
    `<text class="sub" x="265" y="60" text-anchor="middle">作成の条件</text>`,
    `<text class="sub" x="265" y="78" text-anchor="middle">・ブロックが録音中</text>`,
    `<text class="sub" x="265" y="94" text-anchor="middle">・終了後 30 分以内</text>`,
    `<text class="sub" x="265" y="110" text-anchor="middle">・POST /api/meetings</text>`,
    arrow(p, [[550, 160], [760, 160]], '', { acc: true }),
    `<text class="sub" x="655" y="10" text-anchor="middle">終了の条件（いずれか）</text>`,
    `<text class="sub" x="655" y="26" text-anchor="middle">a. Notion の録音終了後、文字起こしが</text>`,
    `<text class="sub" x="655" y="42" text-anchor="middle">落ち着いた（60 秒以上・新着なし）</text>`,
    `<text class="sub" x="655" y="58" text-anchor="middle">b. Notion の録音終了から 15 分</text>`,
    `<text class="sub" x="655" y="74" text-anchor="middle">c. 作成から 4 時間経過</text>`,
    `<text class="sub" x="655" y="90" text-anchor="middle">d. 30 分増えない（録音中を除く）</text>`,
    `<text class="sub" x="655" y="106" text-anchor="middle">e. POST …/end（編集キー）</text>`,
    `<text class="sub" x="655" y="182" text-anchor="middle">最終要約、または締めの呼び出し</text>`,
    `<text class="sub" x="655" y="198" text-anchor="middle">（final）でボードを締めて終了</text>`,
    `<path class="ln" d="M400 210 C 380 280, 500 280, 480 212" marker-end="url(#${p}-a)"/>`,
    `<text class="sub" x="440" y="290" text-anchor="middle">継続：次の tick を 15 秒後に予約</text>`,
    `<text class="sub" x="440" y="306" text-anchor="middle">（Notion 読み取り失敗・要約失敗でも継続）</text>`,
  ]);
}

/* ---------------- item state machine ---------------- */
{
  const p = 'sm2';
  D.itemState = svgDoc(p, 980, 420, '項目のロックと墓標のライフサイクル（状態遷移図）', '項目は AI 管理、人がロック、削除済み（墓標）の 3 状態を持つ。人が編集した欄はロックされ AI は上書きできない。削除は墓標として残り、AI は復活させられない。', [
    box(40, 150, 230, 100, 'AI 管理', 'lockedFields = [ ]\nAI が更新・削除できる\n（origin=human は AI 削除不可）', 'core'),
    box(380, 150, 230, 100, '人がロック', 'lockedFields ≠ [ ]\nロックされた欄は AI 更新不可\nAI は項目を削除できない', 'why'),
    box(720, 150, 230, 100, '削除済み（墓標）', 'deleted = true（行は残る）\nAI: 更新・削除は not_found\n同じ文面の再追加は duplicate', 'warn'),
    arrow(p, [[155, 60], [155, 150]], 'AI が add', { lx: 110, ly: 105 }),
    arrow(p, [[495, 60], [495, 150]], '人が add（入力した欄がロック）', { lx: 495, ly: 52 }),
    arrow(p, [[270, 180], [380, 180]], '人が update', { lx: 325, ly: 172 }),
    arrow(p, [[380, 225], [270, 225]], '人が unlock\n（全欄を返す）', { lx: 325, ly: 250 }),
    arrow(p, [[610, 180], [720, 180]], '人が delete', { lx: 665, ly: 172 }),
    arrow(p, [[720, 225], [610, 225]], '人が restore\n（ロックは保持）', { lx: 665, ly: 250 }),
    `<path class="ln" d="M155 250 L155 340 L835 340 L835 252" marker-end="url(#${p}-a)"/>`,
    `<rect class="lbl-bg" x="330" y="326" width="330" height="18"/><text class="sub" x="495" y="340" text-anchor="middle">AI が remove（origin=ai かつロックなしのときだけ）/ 人が delete</text>`,
    `<path class="ln dash" d="M790 150 L790 100 L200 100 L200 148" marker-end="url(#${p}-a)"/>`,
    `<rect class="lbl-bg" x="530" y="88" width="230" height="18"/><text class="sub" x="645" y="102" text-anchor="middle">人が restore（ロックなしだった項目）</text>`,
    `<text class="sub" x="495" y="385" text-anchor="middle">どの遷移でも version が +1 され、updatedBy に編集者名（AI の場合は「AI」）が記録される。</text>`,
    `<text class="sub" x="495" y="403" text-anchor="middle">人の update / delete / restore / unlock は baseVersion が現在の version と一致しないと conflict になる。</text>`,
  ]);
}

/* ---------------- sequences ---------------- */
D.seqDetect = seq('sq1', 'シーケンス図：会議の自動検知', 'Notion の Webhook を受けた http Lambda が署名を検証し、ページ内の meeting_notes ブロックを調べ、会議を作成してボードのリンクを Notion に書き込み、最初の tick を予約する。Webhook が届かない場合は 1 分ごとの sweep が同じ処理をする。', [
  { id: 'n', label: 'Notion', sub: 'API / Webhook', cls: 'ext' },
  { id: 'h', label: 'http Lambda', sub: 'handleWebhook', cls: 'core' },
  { id: 's', label: 'sweep Lambda', sub: '1 分ごと', cls: 'core' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
  { id: 'q', label: 'SQS tick キュー', cls: 'why' },
], [
  { note: '参加者が AI ミーティングノートの録音を開始', at: 'n' },
  { f: 'n', t: 'h', text: 'POST /webhooks/notion\npage.content_updated + X-Notion-Signature' },
  { f: 'h', t: 'd', text: '保存済み検証トークンを取得' },
  { f: 'h', t: 'h', text: 'HMAC-SHA256 で署名を検証\n（不一致なら 401）' },
  { f: 'h', t: 'n', text: 'GET /v1/blocks/{pageId}/children、GET /v1/blocks/{pageId}、\nGET /v1/blocks/{Webhook が名指ししたブロック}' },
  { f: 'n', t: 'h', text: 'meeting_notes ブロック（録音中）', dash: true },
  { f: 'h', t: 'd', text: 'SRC#notion:<blockId> を検索 → なし' },
  { f: 'h', t: 'd', text: '会議行 + SRC 行を条件付きトランザクションで作成' },
  { f: 'h', t: 'n', text: 'PATCH children：「ライブ議事ボード」\nコールアウト（編集リンクと閲覧専用リンク）を追記' },
  { f: 'h', t: 'q', text: '最初の tick を投入（遅延 0 秒）', acc: true },
  { frag: '保険：Webhook が届かなかった場合（EventBridge が 1 分ごとに起動）' },
  { gap: 14 },
  { f: 's', t: 'd', text: '進行中の会議の一覧（LIVE）を読み、tick が止まった会議を探す' },
  { f: 's', t: 'q', text: '止まった会議の tick を再投入（遅延 0 秒）', acc: true },
  { f: 's', t: 'n', text: 'POST /v1/blocks/meeting_notes/query {limit: 20}' },
  { f: 's', t: 'd', text: '各ブロックに同じ判定（SRC 行があれば何もしない）' },
  { f: 's', t: 'q', text: '新規作成した会議だけ tick を投入', acc: true },
  { endfrag: true },
], { colW: 196 });

D.seqTick = seq('sq2', 'シーケンス図：tick と要約のループ', 'SQS のメッセージで起動した tick Lambda が Notion から文字起こしを取得して差分を保存し、条件を満たせば Claude に要約させ、結果を最新のボードに適用して WebSocket で配信し、次の tick を 15 秒後に予約する。tick には通し番号があり、会議が待っている番号だけが処理される。', [
  { id: 'q', label: 'SQS tick キュー', cls: 'why' },
  { id: 't', label: 'tick Lambda', sub: 'app.tick()', cls: 'core' },
  { id: 'n', label: 'Notion API', cls: 'ext' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
  { id: 'c', label: 'Claude', sub: 'Bedrock', cls: 'ext' },
  { id: 'b', label: 'ブラウザ', sub: 'WebSocket 経由', cls: 'ext' },
], [
  { f: 'q', t: 't', text: '{meetingId, seq}' },
  { f: 't', t: 'd', text: 'tick を確保：seq が tickSeq と一致なら tickSeq+1 を commit\n（重複・古い番号・ended は何もせず終了）' },
  { f: 't', t: 'n', text: 'ブロックと文字起こしの子ブロックを取得' },
  { f: 't', t: 't', text: 'diffTranscript：新規・変更分だけ抽出' },
  { f: 't', t: 'd', text: 'commit（lastSeq 等）→ セグメント保存' },
  { f: 't', t: 't', text: 'lifecycleDecision / shouldSummarize' },
  { frag: '要約の条件を満たしたとき（400 文字以上、または 45 秒経過、または最終回）。1 回に最大 12,000 文字' },
  { gap: 14 },
  { f: 't', t: 'c', text: 'messages.create（update_board ツールを強制）' },
  { f: 'c', t: 't', text: 'tool_use {summary, ops[]}', dash: true },
  { f: 't', t: 'd', text: '最新のボードを再読込 → applyAiResult →\ncommit（writeCount 一致が条件、最大 5 回再試行）' },
  { f: 't', t: 'b', text: 'BoardPatch（revision +1、変更項目のみ）', acc: true },
  { endfrag: true },
  { f: 't', t: 'q', text: '継続なら次の tick を投入（遅延 15 秒、seq = 新しい tickSeq）', acc: true },
  { note: '終了判定のときは status=ended を保存して配信し、次の tick は投入しない', at: 't', to: 'd' },
], { colW: 176 });

D.seqEdit = seq('sq3', 'シーケンス図：人の編集と競合', '参加者 A の更新が成功して全員に配信された後、古い版を基準にした参加者 B の更新は 409 conflict で拒否され、B は現在の内容を確認して再保存する。', [
  { id: 'a', label: '参加者 A', sub: 'ブラウザ', cls: 'ext' },
  { id: 'b', label: '参加者 B', sub: 'ブラウザ', cls: 'ext' },
  { id: 'h', label: 'http Lambda', sub: 'applyOp', cls: 'core' },
  { id: 'd', label: 'DynamoDB', cls: 'ok' },
], [
  { note: 'A も B も項目 i3（version 2）を表示している', at: 'a', to: 'b' },
  { f: 'a', t: 'h', text: 'POST …/ops {op:"update", id:"i3", baseVersion:2, fields:{text}}' },
  { f: 'h', t: 'd', text: '読込 → applyHumanOp → commit' },
  { f: 'h', t: 'a', text: '200 {outcome:{ok:true, item（version 3）}}', dash: true },
  { f: 'h', t: 'b', text: 'WebSocket：BoardPatch（i3 version 3）', acc: true },
  { note: 'B は編集フォームを開いたまま。下書きは上書きされず、\n基準 version は開いた時点の 2 のまま', at: 'b' },
  { f: 'b', t: 'h', text: 'POST …/ops {op:"update", id:"i3", baseVersion:2, …}' },
  { f: 'h', t: 'b', text: '409 {outcome:{ok:false, reason:"conflict", current（version 3）}}', dash: true },
  { note: '「他の人が先に更新しました。現在の内容: …」を表示し、\n基準 version を 3 に進める（下書きは保持）', at: 'b' },
  { f: 'b', t: 'h', text: 'もう一度「保存」：baseVersion:3' },
  { f: 'h', t: 'd', text: 'commit' },
  { f: 'h', t: 'b', text: '200 ok（version 4）→ 全接続へ BoardPatch', dash: true },
], { colW: 245 });

D.seqReconnect = seq('sq4', 'シーケンス図：切断と再接続', 'WebSocket が切れるとブラウザは指数バックオフで再接続し、切断中は 20 秒ごとにスナップショットを取得する。再接続時と revision の飛びを検知したときはスナップショットを取り直して追いつく。', [
  { id: 'b', label: 'ブラウザ', sub: 'store / realtime', cls: 'ext' },
  { id: 'w', label: 'WebSocket API', cls: '' },
  { id: 'h', label: 'HTTP API', sub: 'GET /api/meetings/{id}', cls: 'core' },
], [
  { f: 'w', t: 'b', text: 'BoardPatch（revision 7）', acc: true },
  { note: '回線が切れる（close）→ 画面は「再接続中」', at: 'b', to: 'w' },
  { f: 'b', t: 'b', text: '1 秒 → 2 秒 → 4 秒 → 8 秒 → 15 秒（上限）\nの間隔で再接続を試みる' },
  { f: 'b', t: 'h', text: '切断中は 20 秒ごとにスナップショット取得（保険のポーリング）' },
  { note: 'この間にサーバー側は revision 8、9 に進む（patch は届かない）', at: 'w', to: 'h' },
  { f: 'b', t: 'w', text: '再接続：wss://…?meetingId=…&key=…' },
  { f: 'w', t: 'b', text: 'open →「接続中」', dash: true },
  { f: 'b', t: 'h', text: '接続のたびにスナップショットを取り直す' },
  { f: 'h', t: 'b', text: 'BoardSnapshot（revision 9）で置き換え', dash: true },
  { frag: 'revision の飛びを検知した場合' },
  { gap: 14 },
  { f: 'w', t: 'b', text: 'BoardPatch（revision 12、手元は 10）', acc: true },
  { f: 'b', t: 'b', text: 'patch は適用しつつ「飛び」と判定' },
  { f: 'b', t: 'h', text: 'スナップショットを取り直して欠落分を補う' },
  { endfrag: true },
], { colW: 300 });

export default D;
