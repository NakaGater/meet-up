// Checks the built docs/*.html: internal links and anchors resolve, ids are unique, tags balance,
// no external URLs are loaded, no macro is left unexpanded, nothing points outside docs/.
// Run: node docs-src/check.mjs  (npm run docs:check)
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const dir = fileURLToPath(new URL('../docs/', import.meta.url));
const pages = readdirSync(dir).filter((f) => f.endsWith('.html'));
const ids = {}; let bad = 0;
for (const p of pages) { const h = readFileSync(dir + p, 'utf8'); ids[p] = new Set([...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const dup = [...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]).filter((x, i, a) => a.indexOf(x) !== i); if (dup.length) { bad++; console.log(p, 'DUP IDS', [...new Set(dup)]); } }
const VOID = new Set(['meta','link','br','img','hr','input','col','path','rect','circle','line','polygon','polyline','ellipse','use','stop']);
for (const p of pages) { const h = readFileSync(dir + p, 'utf8');
  for (const m of h.matchAll(/(?:href|src)="([^"]+)"/g)) { const u = m[1]; if (/^(https?:|mailto:|data:)/.test(u)) { if (/^https?:/.test(u) && !/<pre|<code/.test('')) console.log(p, 'EXTERNAL', u), bad++; continue; }
    const [file, hash] = u.split('#'); const target = file || p;
    if (target.startsWith('..') || target.startsWith('/')) { bad++; console.log(p, 'OUTSIDE docs/', u); continue; }
    if (!existsSync(dir + target)) { bad++; console.log(p, 'MISSING FILE', u); continue; }
    if (hash && target.endsWith('.html') && !ids[target].has(hash)) { bad++; console.log(p, 'MISSING ANCHOR', u); } }
  // well-formedness: tag balance (ignoring pre/code content is unnecessary: they are escaped)
  const stack = []; const body = h.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  for (const m of body.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g)) { const [, close, tagRaw, rest] = m; const tag = tagRaw.toLowerCase();
    if (tag === 'doctype' || VOID.has(tag) || rest.endsWith('/')) continue;
    if (!close) stack.push(tag); else { const top = stack.pop(); if (top !== tag) { bad++; console.log(p, 'TAG MISMATCH: expected </' + top + '> got </' + tag + '> near', body.slice(m.index - 80, m.index + 20).replace(/\n/g, ' ')); break; } } }
  if (stack.length) { bad++; console.log(p, 'UNCLOSED', stack.slice(-5)); }
  // retired product notions must not appear (v2: one link per meeting; the secret webhook path replaced trust on first use)
  const text = body.replace(/<[^>]+>/g, ' ');
  for (const [re, why] of [[/viewKey|viewKeyHash/, 'viewKey'], [/webhook-reset/, 'webhook-reset (removed route)']]) { if (re.test(text) && !/quality\.html|worklog\.html/.test(p)) { bad++; console.log(p, 'RETIRED TERM', why); } }
  if (/閲覧(専用)?(リンク|キー)/.test(text) && !/(ありません|廃止|ない|存在しない|なく|ません|v1|しない)/.test(text.match(/.{0,60}閲覧(専用)?(リンク|キー).{0,60}/)?.[0] ?? '') && !/worklog|quality/.test(p)) { bad++; console.log(p, 'VIEW-ONLY LINK presented as current?', text.match(/.{0,40}閲覧(専用)?(リンク|キー).{0,40}/)[0]); }
  if (/\{\{|<!--DEVIATIONS/.test(h)) { bad++; console.log(p, 'UNEXPANDED MACRO'); }
}
// screenshots: every referenced image file exists (also covered by MISSING FILE above) and every file in assets/screenshots is used by some page
const shotDir = dir + 'assets/screenshots/';
if (existsSync(shotDir)) {
  const used = new Set();
  for (const p of pages) for (const m of readFileSync(dir + p, 'utf8').matchAll(/(?:src|href)="assets\/screenshots\/([^"#?]+)"/g)) used.add(m[1]);
  for (const f of readdirSync(shotDir)) if (!used.has(f)) { bad++; console.log('UNUSED SCREENSHOT', f); }
  for (const f of used) if (!existsSync(shotDir + f)) { bad++; console.log('MISSING SCREENSHOT', f); }
}
if (bad) process.exitCode = 1;
console.log(bad ? `FAILED: ${bad}` : `OK: ${pages.length} pages, links/anchors/tags fine`);
