// Builds the documentation: docs-src/pages/*.html (page bodies) + docs-src/defs.mjs (inline SVG diagrams)
// -> docs/*.html (static, self-contained). Run: node docs-src/build.mjs  (npm run docs:build)
//
// Macros in page sources:
//   {{fig:name|caption|cls}}        a diagram from defs.mjs
//   {{T:test-file|name||name}}      a list of test names; {{t:test-file|name}} one inline
// Every cited test name must literally exist in the cited test file, otherwise the build fails.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import D from './defs.mjs';
import { fileURLToPath } from 'node:url';
const here = fileURLToPath(new URL('.', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const PAGES = [
  ['index', '入口', 'meet-up ドキュメント', 'Notion の AI ミーティングノートを自動検知し、議論の進行をリアルタイムに構造化して、共有・編集できる Web ボードとして配信するシステムの、仕様・設計・利用手引きの一式です。まずこのページの「朝いちばんに読む」をお読みください。'],
  ['spec', '仕様', '仕様（要求と振る舞い）', 'このシステムが「何をするか」を、利用者の視点と正確なルールの両方で定義します。各受け入れ基準には固定の ID を付け、それを証明するテストに対応づけています。'],
  ['ux', 'UX設計', 'UX 設計（次の版の提案）', 'ボードの項目と見せ方を作り直す提案です。会議に本当に必要な情報は何か、それをどう見せ、どう操作するかを、動くプロトタイプとともに示します。実装に必要な変更、段階的な計画、リスク、オーナーへの確認事項も扱います。'],
  ['architecture', '設計', 'アーキテクチャと設計', 'このシステムが「どう作られているか」と「なぜそう作ったか」を説明します。構造、AWS 構成、主要な設計判断の記録、データモデル、アルゴリズム、セキュリティ、障害時の挙動を扱います。'],
  ['api', 'API', 'API・イベント・データ リファレンス', 'HTTP エンドポイント、WebSocket、データ型、Notion Webhook、LLM ツールスキーマ、環境変数、DynamoDB の行形式を、コードと 1 対 1 で対応する形で網羅します。'],
  ['guide', '手引き', '利用の手引き', 'ローカルで試す手順、AWS への初回デプロイ、Notion の設定、会議参加者の日常の使い方、運用とトラブルシューティングを、上から順に実行できる形でまとめます。'],
  ['quality', '品質', '品質と検証', 'このシステムが仕様どおりに動くことを、何によって・どこまで確認したかを示します。数値はテスト実行結果から自動生成したデータを表示しています。未検証の前提も隠さず列挙します。'],
  ['cost', 'コスト', 'コスト試算', 'AWS と LLM の月額コストを、前提・単価・シナリオごとに試算します。数値は docs/cost-model.json とコスト計算プログラムの出力から表示しています。'],
  ['worklog', '作業記録', '作業記録', '一晩の作業をどう分担して進めたか、調査で分かったこと・分からなかったこと、自律的に下した判断とその理由、当初計画からの変更点、オーナーへの確認事項を記録します。'],
];
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const testCache = new Map();
const problems = [];
function testRef(file, name) {
  const path = `${repo}/${file}`;
  if (!testCache.has(file)) testCache.set(file, existsSync(path) ? readFileSync(path, 'utf8') : null);
  const src = testCache.get(file);
  if (src === null) problems.push(`missing test file ${file}`);
  else if (!src.includes(`'${name}'`) && !src.includes(`"${name}"`) && !src.includes('`' + name + '`')) problems.push(`test not found: ${file} :: ${name}`);
  return `<code class="wrap">${esc(name)}</code>`;
}
const LOGO = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="18" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M7 9h10M7 13h6M7 17h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

for (const [i, [name, navLabel, title, lead]] of PAGES.entries()) {
  const srcPath = `${here}pages/${name}.html`;
  if (!existsSync(srcPath)) { console.log('skip', name); continue; }
  let body = readFileSync(srcPath, 'utf8');
  body = body.replace(/\{\{fig:(\w+)\|([^}|]*)(?:\|(\w+))?\}\}/g, (_, key, caption, cls) => {
    if (!D[key]) problems.push(`unknown diagram ${key}`);
    return `<figure${cls ? ` class="${cls}"` : ''}><div class="frame">${D[key]}</div><figcaption>図：${caption}</figcaption></figure>`;
  });
  body = body.replace(/\{\{T:([^|}]+)\|([^}]+)\}\}/g, (_, file, names) => `<div class="tests"><code>${file.trim()}</code><ul>${names.split('||').map((n) => `<li>${testRef(file.trim(), n.trim())}</li>`).join('')}</ul></div>`);
  body = body.replace(/\{\{t:([^|}]+)\|([^}]+)\}\}/g, (_, file, n) => testRef(file.trim(), n.trim()));
  // headings -> toc
  const toc = [];
  body = body.replace(/<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/g, (_, level, id, inner) => {
    const text = inner.replace(/<[^>]+>/g, '');
    if (level === '2') toc.push({ id, text, children: [] });
    else if (toc.length) toc.at(-1).children.push({ id, text });
    return `<h${level} id="${id}">${inner}<a class="anchor" href="#${id}" aria-label="この見出しへのリンク">#</a></h${level}>`;
  });
  const tocHtml = `<ol>${toc.map((t) => `<li><a href="#${t.id}">${esc(t.text)}</a>${t.children.length ? `<ol>${t.children.map((c) => `<li><a href="#${c.id}">${esc(c.text)}</a></li>`).join('')}</ol>` : ''}</li>`).join('')}</ol>`;
  const nav = PAGES.map(([n, l]) => `<a href="${n}.html"${n === name ? ' aria-current="page"' : ''}>${l}</a>`).join('');
  const prev = PAGES[i - 1], next = PAGES[i + 1];
  const pager = `<nav class="pager" aria-label="前後のページ">${prev ? `<a class="prev" href="${prev[0]}.html"><span>← 前のページ</span>${prev[2]}</a>` : ''}${next ? `<a class="next" href="${next[0]}.html"><span>次のページ →</span>${next[2]}</a>` : ''}</nav>`;
  const crumbs = name === 'index' ? '<li aria-current="page">meet-up ドキュメント</li>' : `<li><a href="index.html">meet-up ドキュメント</a></li><li aria-current="page">${title}</li>`;
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}${name === 'index' ? '' : ' | meet-up ドキュメント'}</title>
<meta name="description" content="${esc(lead)}">
<link rel="stylesheet" href="assets/docs.css">
</head>
<body>
<a class="skip" href="#main">本文へ移動</a>
<header class="site-header">
<div class="inner">
<a class="brand" href="index.html">${LOGO}<span>meet-up</span></a>
<nav class="site-nav" aria-label="ドキュメント全体">${nav}</nav>
</div>
</header>
<div class="layout">
<details class="toc" open>
<summary>このページの目次</summary>
<nav aria-label="このページの目次">${tocHtml}</nav>
</details>
<main id="main">
<nav class="breadcrumbs" aria-label="パンくずリスト"><ol>${crumbs}</ol></nav>
<h1 class="page-title">${title}</h1>
<p class="lead">${lead}</p>
${body.trim()}
${pager}
</main>
</div>
<footer class="site-footer">meet-up ドキュメント ・ このドキュメント一式が仕様の正本（SSOT）です ・ 数値データ生成: <span data-field="generatedAt" data-format="datetime">未計測</span> ・ コミット <span data-headline="commit">未計測</span></footer>
<script src="assets/data.js"></script>
<script src="assets/docs.js"></script>
</body>
</html>
`;
  writeFileSync(`${repo}/docs/${name}.html`, html);
  console.log('wrote', name, Math.round(html.length / 1024) + 'KB', 'h2:', toc.length);
}
if (problems.length) { console.log('PROBLEMS:\n' + problems.join('\n')); process.exitCode = 1; }
