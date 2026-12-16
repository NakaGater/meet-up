/* meet-up UX プロトタイプ。設計検討用であり、本番コードではない（サーバー通信なし・すべてブラウザ内で模擬）。 */
(function () {
  'use strict';
  const D = window.MEETUP_DATA;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const sec = (s) => { if (s == null) return null; if (typeof s === 'number') return s; const [m, x] = s.split(':'); return +m * 60 + +x; };
  const fmt = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const reduced = () => S.reduce || matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- データの前処理 ---------- */
  const END = sec(D.meeting.liveAt), PLAN = sec(D.meeting.planned);
  D.topics.forEach((t) => { t.at = sec(t.at); t.end = sec(t.end); });
  D.segments = D.segments.map(([id, a, b]) => ({ id, a: sec(a), b: b == null ? null : sec(b) }));
  D.issues.forEach((i, n) => { i.at = sec(i.at); i.n = n + 1; i.kind = 'issue'; });
  D.cards.forEach((c) => { c.at = sec(c.at); if (c.unanswered) c.unanswered = sec(c.unanswered); });
  D.edges.forEach((e) => { e.at = sec(e.at); e.ai = true; });
  D.patches.forEach((p) => { p.t = sec(p.t); });
  D.patches.sort((a, b) => a.t - b.t);
  D.nudges.forEach((n) => { n.at = sec(n.at); n.until = sec(n.until); });
  D.transcript.forEach((u, i) => { u.id = 'u' + i; u.key = u.t; u.t = sec(u.t); });
  const UTT = Object.fromEntries(D.transcript.map((u) => [u.key, u]));
  const BASE_RX = { I1C: { up: 3 }, I2Z: { up: 2 }, I5U2: { q: 1 }, R2: { warn: 2 }, I1A2: { warn: 1 } };

  const KIND = {
    issue: ['論点', 'issue'], option: ['選択肢', 'option'], pro: ['賛成の根拠', 'plus'], con: ['懸念・反対', 'minus'], fact: ['前提・事実', 'fact'],
    risk: ['リスク', 'warn'], open: ['未決', 'open'], action: ['アクション', 'action'], parking: ['パーキングロット', 'parking'], note: ['メモ', 'note'],
  };
  const REL = {
    opposes: ['対立', '意見がぶつかっている'], excludes: ['排反', 'どちらか一方しか選べない'], supports: ['支持', '根拠として支えている'],
    blocks: ['ブロック', 'これが決まらないと進めない'], leads: ['派生', 'ここから生まれた・影響した'],
  };
  const STATE = { diverging: '発散中', converging: '収束中', tentative: '仮決定', decided: '決定', reopened: '再検討中', carried: '持ち越し' };

  /* ---------- アイコン（絵文字は環境差が大きいので SVG で統一） ---------- */
  const P = {
    check: '<path d="M3.5 8.5l3 3 6-7"/>', x: '<path d="M4 4l8 8M12 4l-8 8"/>', plus: '<path d="M8 3v10M3 8h10"/>', minus: '<path d="M3 8h10"/>',
    issue: '<path d="M6 6a2 2 0 113 1.7c-.6.4-1 .8-1 1.6M8 12v.1"/><circle cx="8" cy="8" r="6.2"/>', option: '<rect x="3" y="3" width="10" height="10" rx="2"/>',
    fact: '<path d="M4 2.5h6l2.5 2.5v8.5h-8.500z M6 7h4M6 10h4"/>', warn: '<path d="M8 2.5l6 10.500H2z M8 6.500v3M8 11.300v.1"/>', open: '<circle cx="8" cy="8" r="5.500" stroke-dasharray="2.200 2.200"/>',
    action: '<path d="M3 8.500l3 3 7-7.500"/><rect x="1.800" y="1.800" width="12.400" height="12.400" rx="3"/>', parking: '<rect x="2.500" y="2.500" width="11" height="11" rx="2.500"/><path d="M6.300 11.500v-7h2.200a2 2 0 010 4H6.300"/>',
    note: '<path d="M3 3h10v6l-4 4H3z M13 9H9v4"/>', bolt: '<path d="M9 1.500L3.500 9H8l-1 5.500L12.500 7H8z"/>', pin: '<path d="M6 2.500h4l-.5 4 2 2.500h-7l2-2.500z M8 9v4.500"/>',
    lock: '<rect x="3.500" y="7" width="9" height="6.500" rx="1.500"/><path d="M5.500 7V5a2.500 2.500 0 015 0v2"/>', link: '<circle cx="3.500" cy="12.500" r="1.800"/><circle cx="12.500" cy="3.500" r="1.800"/><path d="M5 11l6-6"/>',
    thumb: '<path d="M5.500 7l2.500-4.500c1 0 1.800.8 1.500 2l-.4 1.700h3a1.200 1.200 0 011.200 1.500l-1 4a1.500 1.500 0 01-1.500 1.100H5.500z M2.500 7h3v5.800h-3z"/>', q: '<path d="M5.500 6a2.500 2.500 0 114 2c-.9.6-1.500 1-1.500 2M8 12.600v.1"/>',
    quote: '<path d="M3 9.500c0-3 1.500-5 3.500-5.500M3 9.500h3v3H3z M9 9.500c0-3 1.500-5 3.500-5.500M9 9.500h3v3H9z"/>', edit: '<path d="M3 13l.5-2.500 7-7 2 2-7 7z"/>', trash: '<path d="M3 4.500h10M6 4.500V3h4v1.500M4.500 4.500l.5 8.500h6l.5-8.500"/>',
    undo: '<path d="M5.500 3L2.500 6l3 3M2.500 6h7a3.500 3.500 0 010 7h-3"/>', redo: '<path d="M10.500 3l3 3-3 3M13.500 6h-7a3.500 3.500 0 000 7h3"/>', cursor: '<path d="M3.500 2.500l8.500 5-3.800 1L7 12.500z"/>',
    hand: '<path d="M5.500 8V4a1 1 0 012 0v3.500V3a1 1 0 012 0v4.500V4a1 1 0 012 0v6c0 2.500-1.500 4-4 4s-3.500-1.300-4.500-3.500L2.500 9c-.4-1 .8-1.600 1.500-.8z"/>',
    fit: '<path d="M2.500 6V2.500H6M10 2.500h3.500V6M13.500 10v3.500H10M6 13.500H2.500V10"/>', play: '<path d="M5 3l8 5-8 5z" fill="currentColor"/>', pause: '<path d="M5 3v10M11 3v10" stroke-width="2.200"/>',
    clock: '<circle cx="8" cy="8" r="5.800"/><path d="M8 4.800V8l2.200 1.400"/>', sun: '<circle cx="8" cy="8" r="2.800"/><path d="M8 1.500v1.800M8 12.700v1.800M1.500 8h1.800M12.700 8h1.800M3.400 3.400l1.300 1.300M11.300 11.300l1.300 1.300M3.400 12.600l1.300-1.300M11.300 4.700l1.300-1.300"/>',
    moon: '<path d="M13 9.500A5.500 5.500 0 016.500 3 5.500 5.500 0 1013 9.500z"/>', share: '<circle cx="4" cy="8" r="1.800"/><circle cx="12" cy="3.800" r="1.800"/><circle cx="12" cy="12.200" r="1.800"/><path d="M5.600 7.200l4.800-2.600M5.600 8.800l4.800 2.600"/>',
    dots: '<circle cx="3.500" cy="8" r="1" fill="currentColor"/><circle cx="8" cy="8" r="1" fill="currentColor"/><circle cx="12.500" cy="8" r="1" fill="currentColor"/>', inbox: '<path d="M2.500 9l2-5.500h7l2 5.500v3.500h-11z M2.500 9h3.300l.7 1.500h3l.7-1.500h3.300"/>',
    text: '<path d="M3 4h10M3 8h10M3 12h6"/>', map: '<rect x="2" y="3" width="5" height="4.500" rx="1"/><rect x="9" y="3" width="5" height="4.500" rx="1"/><rect x="5.500" y="10" width="5" height="3.500" rx="1"/><path d="M4.500 7.500v1.200h7V7.500M8 8.700V10"/>',
    focus: '<rect x="2" y="3" width="12" height="8.500" rx="1.500"/><path d="M5.500 14h5"/>', list: '<path d="M6 4h7.500M6 8h7.500M6 12h7.500"/><circle cx="3" cy="4" r=".8" fill="currentColor"/><circle cx="3" cy="8" r=".8" fill="currentColor"/><circle cx="3" cy="12" r=".8" fill="currentColor"/>',
    copy: '<rect x="5.500" y="5.500" width="8" height="8" rx="1.500"/><path d="M10.500 5.500V4A1.500 1.500 0 009 2.500H4A1.500 1.500 0 002.500 4v5A1.500 1.500 0 004 10.500h1.500"/>', spark: '<path d="M8 2l1.400 4.600L14 8l-4.600 1.400L8 14l-1.400-4.600L2 8l4.600-1.400z"/>',
    live: '<circle cx="8" cy="8" r="2.200" fill="currentColor"/><path d="M4.200 4.200a5.400 5.400 0 000 7.600M11.800 4.200a5.400 5.400 0 010 7.600"/>', chev: '<path d="M6 3.500L10.500 8 6 12.500"/>', back: '<path d="M10 3.500L5.500 8l4.500 4.500"/>',
    user: '<circle cx="8" cy="5.500" r="2.500"/><path d="M3 13.500c.5-2.500 2.500-4 5-4s4.500 1.500 5 4"/>', loop: '<path d="M3 8a5 5 0 019-3M13 8a5 5 0 01-9 3M12.500 2v3h-3M3.500 14v-3h3"/>', arrow: '<path d="M3 8h10M9.500 4.500L13 8l-3.500 3.500"/>',
    eye: '<path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z"/><circle cx="8" cy="8" r="2"/>', help: '<circle cx="8" cy="8" r="6.200"/><path d="M6 6.300a2 2 0 113 1.700c-.6.400-1 .8-1 1.500M8 11.800v.1"/>', panel: '<rect x="2" y="3" width="12" height="10" rx="1.500"/><path d="M10 3v10"/>',
  };
  const ic = (n, cls) => `<svg class="ic ${cls || ''}" viewBox="0 0 16 16" aria-hidden="true">${(P[n] || '').replace(/(\d)\.(\d)00/g, '$1.$2')}</svg>`;
  const av = (id, cls) => { const p = D.people[id]; return p ? `<span class="av ${cls || ''}" style="--h:${p.hue}" title="${p.name}（${p.role}）">${p.name[0]}</span>` : `<span class="av unk ${cls || ''}" title="話者不明">?</span>`; };

  /* ---------- 状態 ---------- */
  const emptyH = () => ({ pos: {}, patch: {}, added: [], edges: [], edgeDel: {}, del: {}, confirm: {}, dismiss: {}, rx: {}, seq: 0 });
  const S = {
    view: 'map', liveT: END, viewT: null, demo: false, playing: false, speed: 30, theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    panel: innerWidth >= 1180 ? 'inbox' : null, sel: new Set(), tool: 'select', follow: true, mode: 'normal', H: emptyH(), undo: [], redo: [], focusIssue: null,
    editing: null, hl: new Set(), hlU: new Set(), reduce: false, space: false,
  };
  const cam = { x: 0, y: 0, z: 1 };
  const T = () => (S.mode === 'empty' ? -1 : S.viewT == null ? S.liveT : S.viewT);
  const isLive = () => S.viewT == null;
  const canEdit = () => isLive() && S.mode !== 'viewonly' && S.mode !== 'loading';
  const ME = D.meeting.me;

  function mutate(fn, label) {
    if (!canEdit()) { toast(S.mode === 'viewonly' ? '閲覧のみのリンクです。編集はできません' : '過去の時点を表示中です。ライブに戻ると編集できます'); return false; }
    S.undo.push(JSON.stringify(S.H)); if (S.undo.length > 100) S.undo.shift(); S.redo = [];
    fn(S.H); S.H.seq++; render(); if (label) toast(label, { undo: true }); return true;
  }
  function undo() { if (!S.undo.length) return; S.redo.push(JSON.stringify(S.H)); S.H = JSON.parse(S.undo.pop()); render(); toast('元に戻しました'); }
  function redo() { if (!S.redo.length) return; S.undo.push(JSON.stringify(S.H)); S.H = JSON.parse(S.redo.pop()); render(); toast('やり直しました'); }

  /* ---------- ある時点のボードを導出する（リプレイの核） ---------- */
  let M = null;
  function derive(t) {
    const H = S.H, by = {};
    const issues = D.issues.filter((i) => i.at <= t).map((i) => (by[i.id] = { ...i, state: 'diverging', decision: null, trail: [], ai: true }));
    const cards = D.cards.filter((c) => c.at <= t && !H.del[c.id]).map((c) => (by[c.id] = { ...c, ai: true }));
    for (const p of D.patches) { if (p.t > t) break; const o = by[p.id]; if (!o) continue; Object.assign(o, p.set); if (p.log && o.trail) o.trail.push({ t: p.t, ...p.log }); }
    for (const a of H.added) if (a.at <= t && !H.del[a.id]) cards.push((by[a.id] = { ...a, ai: false, conf: 1, ev: [] }));
    for (const id in H.patch) { const o = by[id]; if (o) { o.edited = Object.keys(H.patch[id]); Object.assign(o, H.patch[id]); } }
    for (const i of issues) {
      const d = i.decision, cf = H.confirm[i.id];
      if (d) d.key = d.opt.join('+');
      if (d && d.status === 'tentative' && i.state !== 'decided' && cf && cf.key === d.key) {
        if (cf.v === 'yes') { i.state = 'decided'; i.confirmedBy = ME; i.trail.push({ t: cf.t, type: 'confirmed', text: '確定：あなたが確認' }); }
        else { i.decision = null; i.state = 'converging'; i.trail.push({ t: cf.t, type: 'reversed', text: '「まだ決まっていない」と回答' }); }
      }
      if (i.decision) { i.decision.status = i.state === 'decided' ? 'confirmed' : 'tentative'; if (i.state !== 'decided') i.state = 'tentative'; }
      else if (S.mode === 'ended') i.state = 'carried';
      else if (i.reopened && i.state === 'diverging') i.state = 'reopened';
      i.options = cards.filter((c) => c.kind === 'option' && c.issue === i.id);
      for (const o of i.options) {
        o.won = i.decision && i.decision.opt.includes(o.id) ? i.decision.status : null;
        if (o.won) { o.rejected = null; o.reversed = null; }
        if (!i.decision && !o.reversed) o.rejected = null;
        o.letter = String.fromCharCode(65 + i.options.indexOf(o));
        o.args = cards.filter((c) => c.opt === o.id).sort((a, b) => (a.kind === b.kind ? a.at - b.at : a.kind === 'pro' ? -1 : 1));
      }
    }
    for (const c of [...cards]) {
      const cf = H.confirm[c.id];
      if (cf && cf.v === 'yes') { c.conf = 1; c.confirmed = true; }
      if (cf && cf.v === 'no') { cards.splice(cards.indexOf(c), 1); delete by[c.id]; continue; }
      c.low = c.conf < 0.6;
      if (c.kind === 'action' || c.kind === 'open') { c.missing = []; if (!c.owner) c.missing.push('owner'); if (c.kind === 'action' && !c.due) c.missing.push('due'); }
      if (c.unanswered && c.unanswered > t) c.unanswered = null;
      const b = BASE_RX[c.id] || {}, m = H.rx[c.id] || {};
      c.rx = { up: (b.up || 0) + (m.up ? 1 : 0), q: (b.q || 0) + (m.q ? 1 : 0), warn: (b.warn || 0) + (m.warn ? 1 : 0) }; c.myrx = m;
      c.pinned = !!H.pos[c.id] && c.ai;
    }
    const edges = [...D.edges.filter((e) => e.at <= t && !H.edgeDel[e.id]), ...H.edges.filter((e) => e.at <= t && !H.edgeDel[e.id])].filter((e) => by[e.from] && by[e.to]);
    for (const i of issues) i.axes = edges.filter((e) => e.type === 'opposes' && e.label && by[e.from].issue === i.id).map((e) => e.label);
    const topics = D.topics.filter((x) => x.at <= t).map((x) => {
      const spent = D.segments.filter((s) => s.id === x.id).reduce((a, s) => a + Math.max(0, Math.min(t, s.b == null ? Infinity : s.b) - s.a), 0);
      return (by[x.id] = { ...x, kind: 'topic', spent, issues: issues.filter((i) => i.topic === x.id), shelf: cards.filter((c) => c.topic === x.id && !c.issue && !c.opt) });
    });
    const seg = [...D.segments].reverse().find((s) => s.a <= t);
    const ended = S.mode === 'ended';
    for (const x of topics) x.state = !ended && seg && seg.id === x.id ? 'active' : 'done';
    const curTopic = ended ? null : topics.find((x) => x.state === 'active') || null;
    let curIssue = null;
    if (curTopic) { const li = curTopic.issues; curIssue = [...li].reverse().find((i) => i.state !== 'decided') || li[li.length - 1] || null; }
    const nudges = ended ? [] : D.nudges.filter((n) => n.at <= t && (n.until == null || t < n.until) && !H.dismiss[n.id] && by[n.target]).filter((n) => {
      const c = by[n.target]; if (n.type === 'owner') return c.missing && c.missing.length; if (n.type === 'unanswered') return c.unanswered; return true;
    });
    const pending = [];
    for (const i of issues) if (i.decision && i.decision.status === 'tentative') pending.push({ type: 'decision', id: i.id, issue: i });
    for (const c of cards) if (c.low && c.ai && !(c.opt && by[c.opt] && (by[c.opt].rejected || by[c.opt].reversed))) pending.push({ type: 'lowconf', id: c.id, card: c });
    for (const c of cards) if (c.missing && c.missing.length && !c.low) pending.push({ type: 'missing', id: c.id, card: c });
    const sig = [t < 0 ? -1 : D.cards.filter((c) => c.at <= t).length, D.patches.filter((p) => p.t <= t).length, D.nudges.filter((n) => n.at <= t && (n.until == null || t < n.until)).length, issues.length, topics.length, curTopic && curTopic.id, H.seq, S.mode, D.edges.filter((e) => e.at <= t).length].join('|');
    return { t, by, issues, cards, edges, topics, curTopic, curIssue, nudges, pending, sig, count: pending.length + nudges.length };
  }
  const optTitle = (i) => i.decision.opt.map((id) => M.by[id] ? M.by[id].text : '').join(' ＋ ');
  const whoName = (id) => (D.people[id] ? D.people[id].name : '');

  /* ---------- 共通の小部品 ---------- */
  function confirmChip(p, big) {
    const dis = canEdit() ? '' : ' disabled';
    if (p.type === 'decision') {
      return `<div class="chip-q ${big ? 'big' : ''}" role="group" aria-label="決定の確認"><span class="cq">${ic('spark')}これは決定で合っていますか？</span><span class="cbtn"><button class="btn yes" data-act="confirm" data-id="${p.id}" data-v="yes"${dis}>${ic('check')}確定</button><button class="btn no" data-act="confirm" data-id="${p.id}" data-v="no"${dis}>${ic('x')}まだ</button></span></div>`;
    }
    if (p.type === 'lowconf') {
      return `<div class="chip-q ${big ? 'big' : ''}" role="group" aria-label="内容の確認"><span class="cq">${ic('spark')}この内容で合っていますか？</span><span class="cbtn"><button class="btn yes" data-act="confirm" data-id="${p.id}" data-v="yes"${dis}>${ic('check')}合っている</button><button class="btn no" data-act="confirm" data-id="${p.id}" data-v="no"${dis}>${ic('x')}違う</button></span></div>`;
    }
    const c = p.card;
    return `<div class="chip-q ${big ? 'big' : ''}" role="group" aria-label="不足の補完"><span class="cq">${ic('user')}${c.missing.map((m) => (m === 'owner' ? '担当' : '期限')).join('と')}が決まっていません</span><span class="cbtn">${c.missing.map((m) => `<button class="btn" data-act="assign" data-id="${c.id}" data-f="${m}"${dis}>${m === 'owner' ? '担当を決める' : '期限を決める'}</button>`).join('')}</span></div>`;
  }
  const NUDGE_IC = { loop: 'loop', time: 'clock', owner: 'user', unanswered: 'q', next: 'arrow' };
  function nudgeHtml(n, big) {
    return `<div class="nudge n-${n.type} ${big ? 'big' : ''}" data-goto="${n.target}"><div class="nh">${ic(NUDGE_IC[n.type])}<b>${n.title}</b><button class="xbtn" data-act="dismiss" data-id="${n.id}" aria-label="このヒントを閉じる" title="閉じる">${ic('x')}</button></div><p>${esc(n.text)}</p></div>`;
  }
  function metaLine(c) {
    const bits = [];
    if (c.kind === 'action' || c.kind === 'open') {
      bits.push(c.owner ? `${av(c.owner, 'sm')}<span>${whoName(c.owner)}</span>` : `<span class="miss">${ic('user')}担当未定</span>`);
      if (c.kind === 'action' || c.due) bits.push(c.due ? `<span class="due">${ic('clock')}${esc(c.due)}</span>` : `<span class="miss">${ic('clock')}期限なし</span>`);
    }
    return bits.join('');
  }
  function badges(c) {
    let s = '';
    if (c.low) s += `<span class="bd low" title="${esc(c.why || 'AI の確信度が低い項目です')}">要確認</span>`;
    if (c.confirmed) s += `<span class="bd ok" title="人が確認済み">${ic('check')}確認済み</span>`;
    if (c.unanswered) s += `<span class="bd unans" title="この懸念にまだ誰も応えていません">未回答</span>`;
    if (c.edited) s += `<span class="bd lock" title="手動編集済み（AI は上書きしません）">${ic('lock')}</span>`;
    if (c.pinned) s += `<span class="bd pinb" title="位置を固定中（自動配置の対象外）">${ic('pin')}</span>`;
    return s;
  }
  function rxHtml(c) {
    const r = c.rx || {}; let s = '';
    for (const [k, n] of [['up', 'thumb'], ['q', 'q'], ['warn', 'warn']]) if (r[k]) s += `<span class="rx rx-${k} ${c.myrx && c.myrx[k] ? 'mine' : ''}">${ic(n)}${r[k]}</span>`;
    return s;
  }

  /* =====================================================================
     マップ（ホワイトボード）
     ===================================================================== */
  const CW = 224, GAP = 12, CG = 30, IP = 24, TP = 20, TG = 88, BAND = 44;
  const R = {}; let bounds = { x: 0, y: 0, w: 100, h: 100 };
  const els = { card: new Map(), frame: new Map() };
  let lastT = null, lastTopic = '', mapReady = false;

  function cardInner(c) {
    const [label, icon] = KIND[c.kind];
    if (c.kind === 'option') {
      const st = c.won === 'confirmed' ? `<span class="seal won">${ic('check')}決定</span>` : c.won === 'tentative' ? `<span class="seal tent">${ic('spark')}仮決定</span>` : c.reversed ? `<span class="seal rev">${ic('undo')}撤回</span>` : c.rejected ? `<span class="seal rej">不採用</span>` : '';
      const why = c.reversed || c.rejected;
      return `<div class="cb"><div class="kh"><span class="letter">${c.letter || ''}</span><span class="kl">選択肢</span>${st}<span class="sp"></span>${badges(c)}</div><div class="tx" data-edit="${c.id}">${esc(c.text)}</div>${c.sub ? `<div class="sub">${esc(c.sub)}</div>` : ''}${why ? `<div class="why">${c.reversed ? '撤回の理由' : '不採用の理由'}：${esc(why)}</div>` : ''}<div class="cf">${c.who ? av(c.who, 'sm') + `<span>${whoName(c.who)}の案</span>` : c.ai ? '<span class="unk-t">提案者不明</span>' : ''}<span class="sp"></span>${rxHtml(c)}</div></div><button class="conn-h" tabindex="-1" aria-hidden="true" title="ドラッグして他のカードとつなぐ"></button>`;
    }
    const who = c.kind === 'action' || c.kind === 'open' ? '' : c.who ? av(c.who, 'sm') : c.ai ? av(null, 'sm') : '';
    return `<div class="cb"><div class="kh">${ic(icon)}<span class="kl">${label}</span><span class="sp"></span>${badges(c)}</div><div class="tx" data-edit="${c.id}">${esc(c.text)}</div><div class="cf">${who}${metaLine(c)}<span class="sp"></span>${rxHtml(c)}${c.ai ? `<span class="tm">${fmt(c.at)}</span>` : '<span class="tm">手書き</span>'}</div></div><button class="conn-h" tabindex="-1" aria-hidden="true" title="ドラッグして他のカードとつなぐ"></button>`;
  }
  function cardCls(c) {
    const o = c.opt && M.by[c.opt];
    return `card k-${c.kind}${c.low ? ' low' : ''}${c.won ? ' won-' + c.won : ''}${c.rejected || c.reversed ? ' dim' : ''}${o && (o.rejected || o.reversed) ? ' dim2' : ''}${c.ai ? '' : ' human'}${S.sel.has(c.id) ? ' sel' : ''}${S.hl.has(c.id) ? ' hl' : ''}`;
  }
  function issueInner(i) {
    const d = i.decision;
    const trail = i.trail.length > 1 ? `<ol class="trail" aria-label="決定の経緯">${i.trail.map((x) => `<li class="tr-${x.type}"><button data-act="seek" data-t="${x.t}" title="この時点のボードを見る"><span class="tt">${fmt(x.t)}</span>${esc(x.text.split('：')[0])}</button></li>`).join('')}</ol>` : '';
    const foot = d ? `<div class="ifoot ${d.status}"><div class="dl"><span class="dk">${d.status === 'confirmed' ? ic('check') + '決定' : ic('spark') + '仮決定'}</span><b>${esc(optTitle(i))}</b>${i.confirmedBy && d.status === 'confirmed' ? `<span class="by">${av(i.confirmedBy, 'sm')}${whoName(i.confirmedBy)}が確定</span>` : ''}</div><p class="dr">理由：${esc(d.rationale)}</p>${d.status === 'tentative' ? confirmChip({ type: 'decision', id: i.id, issue: i }) : ''}</div>` : '<div class="ifoot none"></div>';
    return `<div class="ih"><div class="ih1"><span class="ino">論点 ${i.n}</span><span class="st st-${i.state}">${STATE[i.state]}</span>${i.axes.map((a) => `<span class="axis">${ic('bolt')}対立軸：${esc(a)}</span>`).join('')}<button class="evb" data-act="evidence" data-id="${i.id}" title="根拠の発話を見る">${ic('quote')}</button></div><h3 class="iq">${esc(i.q)}</h3>${trail}</div>${foot}<div class="iov" aria-hidden="true"><div><span class="st st-${i.state}">${STATE[i.state]}</span><b>${esc(i.q)}</b>${d ? `<span class="ovd">${ic(d.status === 'confirmed' ? 'check' : 'spark')}${esc(optTitle(i))}</span>` : `<span class="ovn">選択肢 ${i.options.length} 件を検討中</span>`}</div></div>`;
  }
  function topicInner(x) {
    const over = x.spent > x.box * 60;
    return `<div class="th"><span class="tn">${x.n}</span><span class="tti">${esc(x.title)}</span><span class="tst ts-${x.state}">${x.state === 'active' ? '<i class="dot"></i>議論中' : '済'}</span><span class="ttime ${over ? 'over' : ''}">${ic('clock')}${fmt(x.spent)} / 予定 ${x.box} 分</span></div>`;
  }
  function sync(kind, host, items, clsFn, innerFn, pulse) {
    const map = els[kind], keep = new Set();
    for (const it of items) {
      keep.add(it.id);
      let el = map.get(it.id);
      const inner = S.editing === it.id ? null : innerFn(it);
      if (!el) {
        el = document.createElement(kind === 'card' ? 'article' : 'section'); el.dataset.id = it.id; map.set(it.id, el); host.appendChild(el);
        if (kind === 'card') { el.tabIndex = 0; el.setAttribute('role', 'group'); }
        el.classList.add('fresh'); if (pulse) el.classList.add('enter'); setTimeout(() => el.classList.remove('fresh', 'enter'), 900);
      }
      const cls = clsFn(it);
      if (el._cls !== cls) { const keepC = ['enter', 'fresh', 'pulse', 'dragging'].filter((k) => el.classList.contains(k)); el.className = cls + (keepC.length ? ' ' + keepC.join(' ') : ''); el._cls = cls; }
      if (inner != null && el._sig !== inner) {
        if (el._sig != null && pulse) { el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse'); }
        el.innerHTML = inner; el._sig = inner;
        if (kind === 'card') el.setAttribute('aria-label', `${KIND[it.kind][0]}：${it.text}`);
      }
    }
    for (const [id, el] of map) if (!keep.has(id)) { el.remove(); map.delete(id); }
  }
  function place(el, x, y) { const k = x + ',' + y; if (el._pos !== k) { el.style.transform = `translate(${x}px,${y}px)`; el._pos = k; } }

  function renderMap() {
    const host = $('#world'); if (!host) return;
    const pulse = lastT != null && M.t > lastT && M.t - lastT < 60 && !reduced();
    sync('frame', $('#frames'), [...M.topics, ...M.issues], (f) => `frame f-${f.kind} ${f.kind === 'issue' ? 'is-' + f.state : 'ts-' + f.state}${S.hl.has(f.id) ? ' hl' : ''}`, (f) => (f.kind === 'issue' ? issueInner(f) : topicInner(f)), pulse);
    sync('card', $('#cards'), M.cards, cardCls, cardInner, pulse);
    layout(); drawEdges(); drawMini(); posSelBar();
    $('#map').classList.toggle('readonly', !canEdit());
    const tpId = M.curTopic ? M.curTopic.id : '', v = viewRect();
    const anyVisible = M.cards.some((c) => { const r = R[c.id]; if (!r) return false; const x = r.x * cam.z + cam.x, y = r.y * cam.z + cam.y; return x + r.w * cam.z > 40 && x < v.w - 40 && y + r.h * cam.z > 40 && y < v.h - 40; });
    if (mapReady && !drag && ((pulse && S.follow && isLive()) || (S.follow && tpId !== lastTopic) || !anyVisible)) followLive();
    lastT = M.t; lastTopic = tpId;
  }

  function layout() {
    for (const k in R) delete R[k];
    const H = S.H, hOf = (id) => { const el = els.card.get(id); return el ? el.offsetHeight : 80; };
    const put = (c, x, y, w) => { const p = H.pos[c.id]; if (p) { x = p.x; y = p.y; } const el = els.card.get(c.id); R[c.id] = { x, y, w: w || CW, h: hOf(c.id), topic: c.topic, issue: c.issue, col: c._col }; place(el, x, y); return !p; };
    let x = 0, maxH = 0;
    /* 1st pass: measure */
    const heights = {}; for (const c of M.cards) heights[c.id] = hOf(c.id);
    for (const tp of M.topics) {
      const maxOpt = Math.max(3, ...tp.issues.map((i) => i.options.length));
      const W = maxOpt * CW + (maxOpt - 1) * CG + 2 * IP;
      let y = TP;
      for (const i of tp.issues) {
        const fel = els.frame.get(i.id); fel.style.width = W + 'px';
        const hh = $('.ih', fel).offsetHeight, fh = $('.ifoot', fel).offsetHeight;
        const top = y + hh + BAND; let colMax = 0;
        i._cols = [];
        i.options.forEach((o, k) => {
          const cx = x + TP + IP + k * (CW + CG); let cy = top; o._col = k; i._cols.push(cx);
          for (const c of [o, ...o.args]) { c._col = k; if (put(c, cx, cy)) cy += heights[c.id] + (c === o ? GAP + 2 : 8); }
          colMax = Math.max(colMax, cy - top);
        });
        const h = hh + BAND + Math.max(colMax, 60) + 12 + fh;
        fel.style.height = h + 'px'; place(fel, x + TP, y);
        R[i.id] = { x: x + TP, y, w: W, h, topic: tp.id, frame: true, bandY: y + hh, colsTop: top };
        y += h + 20;
      }
      /* 棚：論点に属さないカード。関係する選択肢の列の真下を優先する */
      const ncol = maxOpt, colY = Array(ncol).fill(y), order = { fact: 0, risk: 1, open: 2, action: 3, parking: 4, note: 5 };
      let shelf = [...tp.shelf].filter((c) => c.ai || c.topic).sort((a, b) => order[a.kind] - order[b.kind] || a.at - b.at);
      const after = {}; /* 他の棚カードをブロックしているカードは、その直下に置く */
      for (const c of shelf) { const e = M.edges.find((e) => e.from === c.id && e.type === 'blocks' && tp.shelf.some((d) => d.id === e.to)); if (e) after[c.id] = e.to; }
      shelf = shelf.filter((c) => !after[c.id]); for (const id in after) { const k = shelf.findIndex((c) => c.id === after[id]); shelf.splice(k + 1, 0, M.by[id]); }
      for (const c of shelf) {
        let k = -1;
        if (after[c.id] && M.by[after[c.id]]._col != null && !H.pos[after[c.id]]) { k = M.by[after[c.id]]._col; c._col = k; colY[k] += 14; if (put(c, x + TP + IP + k * (CW + CG), colY[k])) colY[k] += heights[c.id] + GAP; continue; }
        const e = M.edges.find((e) => (e.from === c.id || e.to === c.id) && e.type !== 'opposes'); const other = e && M.by[e.from === c.id ? e.to : e.from];
        if (other && other._col != null && other.topic === tp.id && other.kind === 'option') k = other._col;
        if (k < 0 || colY[k] > Math.min(...colY) + 160) k = colY.indexOf(Math.min(...colY));
        c._col = k; if (put(c, x + TP + IP + k * (CW + CG), colY[k])) colY[k] += heights[c.id] + GAP;
      }
      const h = Math.max(...colY) + TP - GAP + 8;
      const tel = els.frame.get(tp.id); tel.style.width = W + 2 * TP + 'px'; tel.style.height = h + 'px'; place(tel, x, 0);
      R[tp.id] = { x, y: 0, w: W + 2 * TP, h, frame: true, topicFrame: true };
      maxH = Math.max(maxH, h); x += W + 2 * TP + TG;
    }
    for (const c of M.cards) if (!R[c.id]) put(c, c.x || 0, c.y || 0);
    let bx = 0, by = -140, bx2 = Math.max(x - TG, 400), by2 = Math.max(maxH, 300);
    for (const id in R) { const r = R[id]; bx = Math.min(bx, r.x); by = Math.min(by, r.y); bx2 = Math.max(bx2, r.x + r.w); by2 = Math.max(by2, r.y + r.h); }
    bounds = { x: bx, y: by, w: bx2 - bx, h: by2 - by };
  }

  /* ---------- 関係線 ---------- */
  function zig(x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy) || 1, n = Math.max(4, Math.round(L / 7)), nx = -dy / L, ny = dx / L; let d = `M${x1},${y1}`;
    for (let k = 1; k < n; k++) { const f = k / n, a = (k % 2 ? 1 : -1) * 3.5; d += `L${(x1 + dx * f + nx * a).toFixed(1)},${(y1 + dy * f + ny * a).toFixed(1)}`; }
    return d + `L${x2},${y2}`;
  }
  function rpath(pts, r) {
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [px, py] = pts[i - 1], [cx, cy] = pts[i], [nx, ny] = pts[i + 1];
      const l1 = Math.hypot(cx - px, cy - py), l2 = Math.hypot(nx - cx, ny - cy), rr = Math.min(r, l1 / 2, l2 / 2);
      d += `L${cx - ((cx - px) / l1) * rr},${cy - ((cy - py) / l1) * rr}Q${cx},${cy} ${cx + ((nx - cx) / l2) * rr},${cy + ((ny - cy) / l2) * rr}`;
    }
    const e = pts[pts.length - 1]; return d + `L${e[0]},${e[1]}`;
  }
  function route(e) {
    const a = R[e.from], b = R[e.to]; if (!a || !b) return null;
    const ta = a.topicFrame ? e.from : a.topic, tb = b.topicFrame ? e.to : b.topic;
    const pinned = S.H.pos[e.from] || S.H.pos[e.to];
    const acx = a.x + a.w / 2, acy = a.y + a.h / 2, bcx = b.x + b.w / 2, bcy = b.y + b.h / 2;
    if (ta && tb && ta !== tb && !pinned && R[ta] && R[tb]) {
      /* 議題をまたぐ関係：枠の上を弧で渡す（議論の流れが読める） */
      const fa = (a.issue && R[a.issue]) || (a.frame ? a : R[ta]), fb = (b.issue && R[b.issue]) || (b.frame ? b : R[tb]);
      const dir = fb.x > fa.x ? 1 : -1;
      const x1 = fa.x + fa.w * (dir > 0 ? 0.8 : 0.7), x2 = fb.x + fb.w * (dir > 0 ? 0.95 : 0.93), y1 = R[ta].y - 2, y2 = R[tb].y - 2;
      const lift = 70 + Math.abs(x2 - x1) * 0.05 + (dir < 0 ? 46 : 0);
      return { d: `M${x1},${y1} C${x1},${y1 - lift * 1.5} ${x2},${y2 - lift * 1.5} ${x2},${y2 - 6}`, lx: (x1 + x2) / 2, ly: Math.min(y1, y2) - lift * 1.12, arc: true };
    }
    if (!pinned && (a.frame || b.frame)) {
      const fr = a.frame ? a : b, cd = a.frame ? b : a, x = clamp(cd.x + cd.w / 2, fr.x + 30, fr.x + fr.w - 30);
      const below = cd.y >= fr.y + fr.h - 4, y1 = below ? fr.y + fr.h : fr.y, y2 = below ? cd.y - 5 : cd.y + cd.h + 5;
      const pts = a.frame ? [[x, y1], [x, y2]] : [[x, y2 + (below ? 5 : -5)], [x, y1 + (below ? 5 : -5)]];
      return { d: `M${pts[0][0]},${pts[0][1]}L${pts[1][0]},${pts[1][1]}`, lx: x, ly: (y1 + y2) / 2, short: Math.abs(y2 - y1) < 40 };
    }
    if (!pinned && Math.abs(a.x - b.x) < 4 && Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h) > 50) {
      /* 同じ列で離れたカード：列の左の溝を通す */
      const gx = a.x - (e.type === 'blocks' ? 19 : 12), y1 = a.y + Math.min(26, a.h / 2), y2 = b.y + Math.min(26, b.h / 2);
      return { d: rpath([[a.x, y1], [gx, y1], [gx, y2], [b.x - 4, y2]], 8), lx: gx, ly: (y1 + y2) / 2 + (y2 < y1 ? 60 : -60), gutter: true };
    }
    const horiz = Math.abs(bcx - acx) - (a.w + b.w) / 2 > Math.abs(bcy - acy) - (a.h + b.h) / 2;
    let x1, y1, x2, y2, d;
    if (horiz) {
      const s = bcx > acx ? 1 : -1; x1 = acx + (s * a.w) / 2; x2 = bcx - (s * b.w) / 2 - s * 5;
      const oy = Math.max(a.y, b.y), oy2 = Math.min(a.y + a.h, b.y + b.h);
      if (oy2 - oy > 24) y1 = y2 = oy + Math.min(30, (oy2 - oy) / 2); else { y1 = acy; y2 = bcy; }
      if (e.type === 'opposes') { x1 += s * 3; x2 += s * 2; d = zig(x1, y1, x2, y2); }
      else { const k = Math.max(20, Math.abs(x2 - x1) / 2); d = `M${x1},${y1} C${x1 + s * k},${y1} ${x2 - s * k},${y2} ${x2},${y2}`; }
    } else {
      const s = bcy > acy ? 1 : -1; y1 = acy + (s * a.h) / 2; y2 = bcy - (s * b.h) / 2 - s * 5; x1 = acx; x2 = bcx;
      if (e.type === 'opposes') d = zig(x1, y1, x2, y2); else { const k = Math.max(20, Math.abs(y2 - y1) / 2); d = `M${x1},${y1} C${x1},${y1 + s * k} ${x2},${y2 - s * k} ${x2},${y2}`; }
    }
    return { d, lx: (x1 + x2) / 2, ly: (y1 + y2) / 2, short: Math.hypot(x2 - x1, y2 - y1) < 60 };
  }
  function drawEdges() {
    const svg = $('#edges'); if (!svg) return; let s = '', labels = '';
    /* 選択肢の関係（排反 / 両立可）：選択肢の上にブラケットを描く */
    for (const i of M.issues) {
      const r = R[i.id], opts = i.options.filter((o) => !S.H.pos[o.id]); if (!r || opts.length < 2) continue;
      const xs = opts.map((o) => R[o.id].x + CW / 2), y = r.colsTop - 20, xor = i.rel === 'xor';
      const label = xor ? '排反 ・ どれか 1 つ' : '両立可 ・ 組み合わせられる', lw = label.length * 11.5 + 22, mx = (xs[0] + xs[xs.length - 1]) / 2;
      s += `<g class="brk ${xor ? 'xor' : 'any'}"><path d="M${xs[0]},${y + 13} V${y + 6} Q${xs[0]},${y} ${xs[0] + 6},${y} H${xs[xs.length - 1] - 6} Q${xs[xs.length - 1]},${y} ${xs[xs.length - 1]},${y + 6} V${y + 13}${xs.slice(1, -1).map((x) => `M${x},${y} V${y + 13}`).join('')}"/>`;
      s += xs.map((x) => (xor ? `<circle cx="${x}" cy="${y + 14}" r="3"/>` : `<path class="pl" d="M${x - 4},${y + 14}h8M${x},${y + 10}v8"/>`)).join('');
      s += `<rect x="${mx - lw / 2}" y="${y - 11}" width="${lw}" height="22" rx="11"/><text x="${mx}" y="${y + 4}" text-anchor="middle">${label}</text></g>`;
    }
    for (const e of M.edges) {
      const p = route(e); if (!p) continue;
      const hl = S.sel.has(e.from) || S.sel.has(e.to) || S.selEdge === e.id;
      const both = e.type === 'opposes' || e.type === 'excludes';
      s += `<g class="edge e-${e.type}${hl ? ' hl' : ''}${p.arc ? ' arc' : ''}${e.ai ? '' : ' human'}" data-edge="${e.id}"><path class="hit" d="${p.d}"/><path class="ln" d="${p.d}" marker-end="url(#m-${e.type})"${both ? ` marker-start="url(#m-${e.type}-s)"` : ''}/>`;
      const txt = e.label ? `${REL[e.type][0]}：${e.label}` : REL[e.type][0];
      const cls = `edge e-${e.type}${hl ? ' hl' : ''}${p.arc ? ' arc' : ''}`;
      s += '</g>';
      if (e.type === 'opposes' && !hl) labels += `<g class="${cls}" data-edge="${e.id}"><g class="lb bolt" transform="translate(${p.lx},${p.ly})"><title>${esc(txt)}</title><circle r="11"/><path d="M1,-7 L-4,1 H0 L-1,7 L4,-1 H0z"/></g></g>`;
      else if ((!p.short && !p.gutter) || hl) { const w = txt.length * 11.5 + 18; labels += `<g class="${cls}" data-edge="${e.id}"><g class="lb" transform="translate(${p.lx},${p.ly})"><g class="lbs"><rect x="${-w / 2}" y="-11" width="${w}" height="22" rx="11"/><text y="4" text-anchor="middle">${esc(txt)}</text></g></g></g>`; }
    }
    s += labels;
    if (connDrag) s += `<path class="rubber" d="M${connDrag.x1},${connDrag.y1}L${connDrag.x2},${connDrag.y2}"/>`;
    if (marquee) s += `<rect class="marq" x="${Math.min(marquee.x1, marquee.x2)}" y="${Math.min(marquee.y1, marquee.y2)}" width="${Math.abs(marquee.x2 - marquee.x1)}" height="${Math.abs(marquee.y2 - marquee.y1)}"/>`;
    $('#edge-g').innerHTML = s;
  }

  /* ---------- カメラ ---------- */
  let camAnim = 0;
  function applyCam() {
    const w = $('#world'), m = $('#map'); if (!w) return;
    w.style.transform = `translate(${cam.x}px,${cam.y}px) scale(${cam.z})`; w.style.setProperty('--z', cam.z);
    m.classList.toggle('far', cam.z < 0.5); m.classList.toggle('mid', cam.z < 0.75);
    const g = 24 * cam.z * (cam.z < 0.4 ? 4 : cam.z < 0.8 ? 2 : 1);
    m.style.backgroundSize = `${g}px ${g}px`; m.style.backgroundPosition = `${cam.x}px ${cam.y}px`;
    $('#zoomv').textContent = Math.round(cam.z * 100) + '%';
    drawMiniView(); posSelBar();
  }
  function viewRect() { const m = $('#map'); const pr = S.panel && innerWidth >= 900 ? 0 : 0; return { w: m.clientWidth - pr, h: m.clientHeight }; }
  function zoomAt(px, py, nz) { nz = clamp(nz, 0.1, 2.5); const wx = (px - cam.x) / cam.z, wy = (py - cam.y) / cam.z; cam.z = nz; cam.x = px - wx * nz; cam.y = py - wy * nz; applyCam(); }
  function camTo(tx, ty, tz, ms) {
    cancelAnimationFrame(camAnim);
    if (reduced() || ms === 0) { cam.x = tx; cam.y = ty; cam.z = tz; applyCam(); return; }
    const s = { ...cam }, t0 = performance.now(), dur = ms || 420;
    const step = (now) => { const k = clamp((now - t0) / dur, 0, 1), e = 1 - Math.pow(1 - k, 3); cam.z = s.z + (tz - s.z) * e; cam.x = s.x + (tx - s.x) * e; cam.y = s.y + (ty - s.y) * e; applyCam(); if (k < 1) camAnim = requestAnimationFrame(step); };
    camAnim = requestAnimationFrame(step);
  }
  function fitRect(r, maxZ, ms, pad) {
    const v = viewRect(), p = pad == null ? 56 : pad, top = 16, bottom = 16;
    const z = clamp(Math.min((v.w - p * 2) / r.w, (v.h - p - top - bottom - 20) / r.h), 0.1, maxZ || 1);
    camTo((v.w - r.w * z) / 2 - r.x * z, Math.max(top + 30, (v.h - r.h * z) / 2) - r.y * z, z, ms);
  }
  const fitAll = (ms) => fitRect(bounds, 1, ms);
  function focusOn(id, ms) {
    const r = R[id]; if (!r) return;
    if (r.frame) return fitRect({ x: r.x - 20, y: r.y - 60, w: r.w + 40, h: r.h + 80 }, 1, ms);
    const v = viewRect(), z = Math.max(cam.z, 0.85); camTo(v.w / 2 - (r.x + r.w / 2) * z, v.h / 2 - (r.y + r.h / 2) * z, Math.min(z, 1.1), ms);
  }
  function followLive(ms) {
    const tp = M.curTopic || M.topics[M.topics.length - 1]; if (!tp || !R[tp.id]) return fitAll(ms);
    const r = R[tp.id]; fitRect({ x: r.x - 24, y: r.y - 150, w: r.w + 48, h: Math.max(r.h + 170, 520) }, 0.92, ms == null ? 600 : ms, 28);
  }
  function setFollow(on) { S.follow = on; const b = $('#followb'); if (b) { b.setAttribute('aria-pressed', on); b.classList.toggle('on', on); } }

  /* ---------- ミニマップ ---------- */
  function drawMini() {
    const el = $('#mini-s'); if (!el) return; const b = bounds, pad = 40; let s = '';
    el.setAttribute('viewBox', `${b.x - pad} ${b.y - pad} ${b.w + pad * 2} ${b.h + pad * 2}`);
    for (const t of M.topics) { const r = R[t.id]; s += `<rect class="mt ${t.state}" x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="18"/>`; }
    for (const c of M.cards) { const r = R[c.id]; if (r) s += `<rect class="mc k-${c.kind}" x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="10"/>`; }
    $('#mini-c').innerHTML = s; drawMiniView();
  }
  function drawMiniView() { const v = $('#mini-v'), m = $('#map'); if (!v || !m) return; v.setAttribute('x', -cam.x / cam.z); v.setAttribute('y', -cam.y / cam.z); v.setAttribute('width', m.clientWidth / cam.z); v.setAttribute('height', m.clientHeight / cam.z); }

  /* ---------- 選択ツールバー ---------- */
  function posSelBar() {
    const bar = $('#selbar'); if (!bar) return;
    const ids = [...S.sel].filter((id) => R[id] && M.by[id]);
    if (!ids.length || S.view !== 'map' || (drag && drag.moved) || connDrag || S.editing) { bar.hidden = true; return; }
    const one = ids.length === 1 ? M.by[ids[0]] : null, ed = canEdit();
    const any = (f) => ids.some((id) => f(M.by[id]));
    let h = '';
    if (one) h += `<button data-act="evidence" data-id="${one.id}" title="根拠の発話を見る">${ic('quote')}<span>根拠</span></button><i></i>`;
    if (ed) {
      if (one) h += `<button data-act="edit" data-id="${one.id}" title="文言を編集（Enter / ダブルクリック）">${ic('edit')}</button>`;
      h += `<button data-act="rx" data-k="up" title="同意" class="${one && one.myrx && one.myrx.up ? 'on' : ''}">${ic('thumb')}</button><button data-act="rx" data-k="q" title="説明がほしい" class="${one && one.myrx && one.myrx.q ? 'on' : ''}">${ic('q')}</button><button data-act="rx" data-k="warn" title="懸念がある" class="${one && one.myrx && one.myrx.warn ? 'on' : ''}">${ic('warn')}</button><i></i>`;
      if (one) h += `<button data-act="connect" title="他のカードとつなぐ（C）">${ic('link')}</button>`;
      if (any((c) => c.pinned)) h += `<button data-act="unpin" title="自動配置に戻す">${ic('pin')}<span>自動配置に戻す</span></button>`;
      if (any((c) => c.edited && c.ai)) h += `<button data-act="revert" title="手動編集を取り消して AI に任せる">${ic('spark')}<span>AI に戻す</span></button>`;
      h += `<button data-act="delete" title="削除（Delete）">${ic('trash')}</button>`;
    }
    if (!one) h = `<span class="cnt">${ids.length} 件選択</span><i></i>` + h;
    if (bar._h !== h) { bar.innerHTML = h; bar._h = h; }
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity;
    for (const id of ids) { const r = R[id]; x1 = Math.min(x1, r.x); y1 = Math.min(y1, r.y); x2 = Math.max(x2, r.x + r.w); }
    bar.hidden = false;
    const m = $('#map'), bw = bar.offsetWidth, sx = clamp(((x1 + x2) / 2) * cam.z + cam.x - bw / 2, 8, m.clientWidth - bw - 8), sy = y1 * cam.z + cam.y - 46;
    bar.style.transform = `translate(${Math.round(sx)}px,${Math.round(Math.max(8, sy))}px)`;
  }

  /* ---------- ポインター操作（パン・ズーム・ドラッグ・接続・範囲選択） ---------- */
  let drag = null, connDrag = null, marquee = null; const ptrs = new Map(); let pinch = null, raf = 0;
  const toWorld = (e) => { const b = $('#map').getBoundingClientRect(); return { x: (e.clientX - b.left - cam.x) / cam.z, y: (e.clientY - b.top - cam.y) / cam.z, sx: e.clientX - b.left, sy: e.clientY - b.top }; };
  const cardAt = (e) => { const el = document.elementFromPoint(e.clientX, e.clientY); const c = el && el.closest('.card'); return c ? c.dataset.id : null; };
  function schedule(fn) { cancelAnimationFrame(raf); raf = requestAnimationFrame(fn); }
  function select(ids, add) { if (!add) S.sel.clear(); for (const id of ids) S.sel.add(id); S.selEdge = null; refreshSel(); }
  function refreshSel() {
    for (const [id, el] of els.card) el.classList.toggle('sel', S.sel.has(id));
    S.hlU = new Set(); for (const id of S.sel) { const c = M.by[id]; if (c && c.ev) c.ev.forEach((k) => S.hlU.add(k)); }
    drawEdges(); posSelBar(); markTranscript();
  }
  function onDown(e) {
    if (e.button === 1 || (e.button === 0 && (S.space || S.tool === 'hand'))) return startPan(e);
    if (e.button !== 0) return;
    const t = e.target;
    if (t.closest('#selbar,.maptools,.zoomer,#mini,.pop,.followb')) return;
    ptrs.set(e.pointerId, e);
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), z: cam.z }; drag = null; return; }
    if (t.closest('[contenteditable="true"]')) return;
    const cel = t.closest('.card');
    if (t.closest('.conn-h') && cel && canEdit()) { const r = R[cel.dataset.id]; connDrag = { from: cel.dataset.id, x1: r.x + r.w, y1: r.y + r.h / 2, x2: r.x + r.w, y2: r.y + r.h / 2 }; $('#map').setPointerCapture(e.pointerId); e.preventDefault(); posSelBar(); return; }
    if (t.closest('button,a,input')) return;
    if (cel) {
      const id = cel.dataset.id;
      if (S.tool === 'connect' && S.connFrom && S.connFrom !== id) { askRelation(S.connFrom, id, e.clientX, e.clientY); return; }
      if (e.shiftKey) { S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id); refreshSel(); } else if (!S.sel.has(id)) select([id]);
      const w = toWorld(e);
      drag = { type: 'card', sx: e.clientX, sy: e.clientY, wx: w.x, wy: w.y, moved: false, ids: [...S.sel], start: Object.fromEntries([...S.sel].filter((i) => R[i]).map((i) => [i, { x: R[i].x, y: R[i].y }])) };
      $('#map').setPointerCapture(e.pointerId); return;
    }
    if (t.closest('.edge')) { const id = t.closest('.edge').dataset.edge; S.sel.clear(); S.selEdge = id; refreshSel(); edgePop(id, e.clientX, e.clientY); return; }
    if (e.shiftKey) { const w = toWorld(e); marquee = { x1: w.x, y1: w.y, x2: w.x, y2: w.y }; $('#map').setPointerCapture(e.pointerId); return; }
    startPan(e);
  }
  function startPan(e) { ptrs.set(e.pointerId, e); drag = { type: 'pan', sx: e.clientX, sy: e.clientY, cx: cam.x, cy: cam.y, moved: false }; $('#map').setPointerCapture(e.pointerId); $('#map').classList.add('panning'); cancelAnimationFrame(camAnim); }
  function onMove(e) {
    if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, e);
    if (pinch && ptrs.size === 2) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), r = $('#map').getBoundingClientRect();
      zoomAt((a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top, pinch.z * (d / pinch.d)); setFollow(false); return;
    }
    if (connDrag) { const w = toWorld(e); connDrag.x2 = w.x; connDrag.y2 = w.y; schedule(drawEdges); return; }
    if (marquee) { const w = toWorld(e); marquee.x2 = w.x; marquee.y2 = w.y; schedule(drawEdges); return; }
    if (!drag) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (drag.type === 'pan') { drag.moved = true; cam.x = drag.cx + dx; cam.y = drag.cy + dy; schedule(applyCam); if (S.follow) setFollow(false); return; }
    if (drag.type === 'card') {
      if (!canEdit()) { if (!drag.warned) { drag.warned = true; toast(S.mode === 'viewonly' ? '閲覧のみのリンクです' : '過去の時点を表示中です。ライブに戻ると動かせます'); } return; }
      if (!drag.moved) { drag.moved = true; for (const id of drag.ids) { const el = els.card.get(id); if (el) el.classList.add('dragging'); } posSelBar(); }
      for (const id of drag.ids) { const s = drag.start[id]; if (!s) continue; const r = R[id]; r.x = Math.round(s.x + dx / cam.z); r.y = Math.round(s.y + dy / cam.z); const el = els.card.get(id); el.style.transform = `translate(${r.x}px,${r.y}px)`; el._pos = null; }
      schedule(drawEdges);
    }
  }
  function onUp(e) {
    ptrs.delete(e.pointerId); if (ptrs.size < 2) pinch = null;
    $('#map').classList.remove('panning');
    if (connDrag) { const to = cardAt(e), from = connDrag.from; connDrag = null; drawEdges(); if (to && to !== from) askRelation(from, to, e.clientX, e.clientY); return; }
    if (marquee) {
      const x1 = Math.min(marquee.x1, marquee.x2), x2 = Math.max(marquee.x1, marquee.x2), y1 = Math.min(marquee.y1, marquee.y2), y2 = Math.max(marquee.y1, marquee.y2); marquee = null;
      select(M.cards.filter((c) => { const r = R[c.id]; return r && r.x < x2 && r.x + r.w > x1 && r.y < y2 && r.y + r.h > y1; }).map((c) => c.id)); return;
    }
    const d = drag; drag = null; if (!d) return;
    if (d.type === 'pan') { if (!d.moved && !e.target.closest('.card,.frame button')) { if (S.sel.size || S.selEdge) select([]); closePop(); if (S.tool === 'connect') setTool('select'); } return; }
    if (d.type === 'card') {
      for (const id of d.ids) { const el = els.card.get(id); if (el) el.classList.remove('dragging'); }
      if (d.moved && canEdit()) mutate((H) => { for (const id of d.ids) { const r = R[id]; if (!r) continue; const a = H.added.find((x) => x.id === id); if (a) { a.x = r.x; a.y = r.y; } H.pos[id] = { x: r.x, y: r.y }; } });
      else posSelBar();
    }
  }
  function onWheel(e) {
    if (e.target.closest('.pop')) return; e.preventDefault(); const r = $('#map').getBoundingClientRect();
    const mouse = !e.ctrlKey && e.deltaX === 0 && Math.abs(e.deltaY) >= 50 && Number.isInteger(e.deltaY);
    if (e.ctrlKey || e.metaKey || mouse) zoomAt(e.clientX - r.left, e.clientY - r.top, cam.z * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    else { cam.x -= e.deltaX; cam.y -= e.deltaY; applyCam(); }
    cancelAnimationFrame(camAnim); if (S.follow) setFollow(false);
  }
  function setTool(t) { S.tool = t; S.connFrom = null; $$('.maptools [data-tool]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.tool === t)); const m = $('#map'); if (m) { m.dataset.tool = t; } }
  function startConnect() { const id = [...S.sel][0]; if (!id) return toast('先にカードを 1 枚選んでください'); setTool('connect'); S.connFrom = id; toast('つなぐ先のカードをクリックしてください（Esc で中止）'); }

  /* ---------- ポップオーバー ---------- */
  let popAt = 0;
  function pop(html, x, y, cls) {
    closePop(); popAt = performance.now(); const p = document.createElement('div'); p.className = 'pop ' + (cls || ''); p.setAttribute('role', 'dialog'); p.innerHTML = html; document.body.appendChild(p);
    const w = p.offsetWidth, h = p.offsetHeight; p.style.left = clamp(x - w / 2, 8, innerWidth - w - 8) + 'px'; p.style.top = (y + h + 16 > innerHeight ? Math.max(8, y - h - 12) : y + 12) + 'px';
    const f = $('button,[tabindex]', p); if (f) f.focus({ preventScroll: true }); return p;
  }
  function closePop() { $$('.pop').forEach((p) => p.remove()); }
  function askRelation(from, to, x, y) {
    setTool('select');
    pop(`<div class="pt">どういう関係ですか？</div><div class="relpick">${Object.entries(REL).map(([k, [n, d]]) => `<button data-act="addedge" data-from="${from}" data-to="${to}" data-type="${k}"><span class="rsw e-${k}"></span><b>${n}</b><small>${d}</small></button>`).join('')}</div>`, x, y, 'relpop');
  }
  function edgePop(id, x, y) {
    const e = M.edges.find((e) => e.id === id); if (!e) return;
    pop(`<div class="pt"><span class="rsw e-${e.type}"></span>${REL[e.type][0]}${e.label ? '：' + esc(e.label) : ''}</div><p class="pd">${esc(M.by[e.from].text || M.by[e.from].q)}<br><span class="arrow-s">${e.type === 'opposes' ? '⇄' : '→'}</span> ${esc(M.by[e.to].text || M.by[e.to].q)}</p><p class="pm">${e.ai ? 'AI が抽出した関係' : 'あなたが追加した関係'}</p>${canEdit() ? `<button class="btn" data-act="deledge" data-id="${id}">${ic('trash')}この関係を外す</button>` : ''}`, x, y);
  }
  function evidencePop(id, anchor) {
    const o = M.by[id]; if (!o) return; const us = (o.ev || []).map((k) => UTT[k]).filter(Boolean);
    const dec = o.decision && o.decision.ev ? o.decision.ev.map((k) => UTT[k]).filter(Boolean) : [];
    const b = anchor.getBoundingClientRect();
    const q = (u) => `<blockquote><span class="qm">${av(u.who || null, 'sm')}<b>${u.who ? whoName(u.who) : '話者不明'}</b><span class="tm">${fmt(u.t)}</span></span>${esc(u.text)}</blockquote>`;
    pop(`<div class="pt">${ic('quote')}根拠になった発話</div>${us.length ? us.map(q).join('') : '<p class="pd">人が追加したカードです（発話との対応はありません）。</p>'}${dec.length ? `<div class="pt sub">決定の検出元</div>${dec.map(q).join('')}` : ''}${o.why ? `<p class="pm warn">${ic('warn')}${esc(o.why)}</p>` : ''}${o.ai !== false && o.conf != null ? `<p class="pm">AI の確信度：${o.conf >= 0.8 ? '高' : o.conf >= 0.6 ? '中' : '低'}（${Math.round(o.conf * 100)}%）</p>` : ''}${us.length ? `<button class="btn" data-act="open-transcript" data-id="${id}">${ic('text')}文字起こしの中で見る</button>` : ''}`, b.left + b.width / 2, b.bottom, 'evpop');
  }
  function assignPop(id, field, anchor) {
    const b = anchor.getBoundingClientRect();
    const opts = field === 'owner' ? Object.entries(D.people).map(([k, p]) => `<button data-act="setfield" data-id="${id}" data-f="owner" data-v="${k}">${av(k, 'sm')}${p.name}<small>${p.role}</small></button>`).join('') : ['11/6', '11/10', '11/13', '11/19', '次回定例まで'].map((d) => `<button data-act="setfield" data-id="${id}" data-f="due" data-v="${d}">${ic('clock')}${d}</button>`).join('');
    pop(`<div class="pt">${field === 'owner' ? '担当を決める' : '期限を決める'}</div><div class="menu">${opts}</div>`, b.left + b.width / 2, b.bottom);
  }

  /* ---------- インライン編集 ---------- */
  function startEdit(id) {
    if (!canEdit()) return toast('いまは編集できません');
    const el = $(`[data-edit="${id}"]`, $('#view')); if (!el) return;
    S.editing = id; closePop(); posSelBar(); el.contentEditable = 'true'; el.classList.add('editing'); el.focus({ preventScroll: true });
    const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    const orig = el.textContent; let done = false;
    const finish = (save) => {
      if (done) return; done = true; el.contentEditable = 'false'; el.classList.remove('editing'); S.editing = null; const v = el.textContent.trim().replace(/\s+/g, ' ');
      el.removeEventListener('keydown', kd); el.removeEventListener('blur', bl);
      if (save && v && v !== orig) mutate((H) => { const a = H.added.find((x) => x.id === id); if (a) a.text = v; else H.patch[id] = { ...(H.patch[id] || {}), [M.by[id] && M.by[id].kind === 'issue' ? 'q' : 'text']: v }; }, '編集しました。この欄は AI が上書きしません');
      else { el.textContent = orig; if (!v && S.H.added.find((x) => x.id === id && !x.text)) mutate((H) => { H.added = H.added.filter((x) => x.id !== id); }); else render(true); }
    };
    const kd = (e) => { e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); finish(true); } if (e.key === 'Escape') { e.preventDefault(); finish(false); } };
    const bl = () => finish(true);
    el.addEventListener('keydown', kd); el.addEventListener('blur', bl);
  }
  function addSticky(kind, at) {
    if (!canEdit()) return toast('いまは追加できません');
    const v = viewRect(), id = 'h' + Date.now().toString(36), tp = M.curTopic;
    let x = at ? at.x : Math.round((v.w / 2 - cam.x) / cam.z - CW / 2), y = at ? at.y : Math.round((v.h / 2 - cam.y) / cam.z - 50);
    if (!at) { /* 既存のカードに重ならない、いちばん近い空き場所を探す */
      const free = (px, py) => !Object.keys(R).some((id) => { const r = R[id]; return !r.frame && px < r.x + r.w + 10 && px + CW + 10 > r.x && py < r.y + r.h + 10 && py + 90 > r.y; });
      let best = null; for (let ring = 0; ring < 14 && !best; ring++) for (let a = 0; a < 16 && !best; a++) { const px = Math.round(x + Math.cos((a / 16) * 6.283) * ring * 60), py = Math.round(y + Math.sin((a / 16) * 6.283) * ring * 45); if (free(px, py)) best = [px, py]; }
      if (best) [x, y] = best;
    }
    mutate((H) => { H.added.push({ id, kind: kind || 'note', at: S.liveT, topic: '', homeTopic: tp ? tp.id : '', text: '', who: ME, x, y, owner: kind === 'action' ? ME : '', due: '' }); });
    select([id]); if (S.view === 'map') setTimeout(() => startEdit(id), 30);
  }

  /* =====================================================================
     フォーカス表示
     ===================================================================== */
  function renderFocus() {
    const v = $('#view');
    if (!M.topics.length) return (v.innerHTML = emptyHtml());
    const i = (S.focusIssue && M.by[S.focusIssue]) || M.curIssue || M.issues[M.issues.length - 1];
    if (!i) return (v.innerHTML = `<div class="focus"><div class="fmain"><p class="feye">議題 ${M.curTopic ? M.curTopic.n : ''}</p><h1 class="fq">${M.curTopic ? esc(M.curTopic.title) : ''}</h1><p class="fempty">まだ論点が出ていません。話し始めると、ここに「いま決めようとしていること」が出ます。</p></div></div>`);
    const tp = M.by[i.topic], d = i.decision, pct = clamp(tp.spent / (tp.box * 60), 0, 1), over = tp.spent > tp.box * 60;
    const pend = M.pending.filter((p) => (p.type === 'decision' ? p.id === i.id : p.card.topic === tp.id));
    const nudges = M.nudges.filter((n) => { const t = M.by[n.target]; return t && (t.id === i.id || t.id === tp.id || t.topic === tp.id || t.issue === i.id); });
    const next = nudges.find((n) => n.type === 'next');
    const blockers = M.edges.filter((e) => e.type === 'blocks' && (e.to === i.id || (M.by[e.to].issue === i.id))).map((e) => M.by[e.from]);
    const cols = i.options.map((o) => {
      const pro = o.args.filter((a) => a.kind === 'pro'), con = o.args.filter((a) => a.kind === 'con');
      const li = (a) => `<li class="${a.low ? 'low' : ''}" data-goto="${a.id}">${a.who ? av(a.who, 'sm') : av(null, 'sm')}<span>${esc(a.text)}${a.low ? '<em class="bd low">要確認</em>' : ''}${a.unanswered ? '<em class="bd unans">未回答</em>' : ''}</span></li>`;
      const seal = o.won === 'confirmed' ? `<span class="seal won">${ic('check')}決定</span>` : o.won === 'tentative' ? `<span class="seal tent">${ic('spark')}仮決定</span>` : o.reversed ? `<span class="seal rev">撤回</span>` : o.rejected ? '<span class="seal rej">不採用</span>' : '';
      return `<section class="fopt ${o.won ? 'won-' + o.won : ''} ${o.rejected || o.reversed ? 'dim' : ''} ${o.low ? 'low' : ''}"><header><span class="letter">${o.letter}</span>${seal}${o.low ? '<span class="bd low">要確認</span>' : ''}<h2>${esc(o.text)}</h2>${o.sub ? `<p class="sub">${esc(o.sub)}</p>` : ''}</header><div class="fpc"><h3 class="pro">${ic('plus')}賛成の根拠<span>${pro.length}</span></h3><ul class="pro">${pro.map(li).join('') || '<li class="none">まだ出ていません</li>'}</ul><h3 class="con">${ic('minus')}懸念・反対<span>${con.length}</span></h3><ul class="con">${con.map(li).join('') || '<li class="none">まだ出ていません</li>'}</ul></div>${o.reversed || o.rejected ? `<p class="why">${o.reversed ? '撤回の理由' : '不採用の理由'}：${esc(o.reversed || o.rejected)}</p>` : ''}</section>`;
    }).join('');
    const C = 2 * Math.PI * 26;
    v.innerHTML = `<div class="focus" data-n="${i.options.length}"><div class="fmain">
      <nav class="ftabs" aria-label="論点の切り替え">${M.issues.map((x) => `<button data-act="focus-issue" data-id="${x.id}" aria-current="${x.id === i.id}" title="${esc(x.q)}"><span class="st-dot st-${x.state}"></span>論点 ${x.n}${M.curIssue && x.id === M.curIssue.id ? '<em>いま</em>' : ''}</button>`).join('')}</nav>
      <p class="feye">議題 ${tp.n} ・ ${esc(tp.title)}<span class="st st-${i.state}">${STATE[i.state]}</span><span class="relc ${i.rel}">${i.rel === 'xor' ? '排反 ・ どれか 1 つを選ぶ' : '両立可 ・ 組み合わせられる'}</span>${i.axes.map((a) => `<span class="axis">${ic('bolt')}対立軸：${esc(a)}</span>`).join('')}</p>
      <h1 class="fq">${esc(i.q)}</h1>
      ${i.trail.length > 1 ? `<ol class="trail ftrail" aria-label="決定の経緯">${i.trail.map((x) => `<li class="tr-${x.type}"><button data-act="seek" data-t="${x.t}" title="この時点のボードを見る"><span class="tt">${fmt(x.t)}</span>${esc(x.text)}</button></li>`).join('')}</ol>` : ''}
      ${d ? `<div class="fdec ${d.status}"><div><span class="dk">${d.status === 'confirmed' ? ic('check') + '決定' : ic('spark') + '仮決定（AI が検出）'}</span><b>${esc(optTitle(i))}</b><p>理由：${esc(d.rationale)}</p></div>${d.status === 'tentative' ? confirmChip({ type: 'decision', id: i.id }, true) : ''}</div>` : ''}
      <div class="fopts">${cols}</div>
    </div><aside class="frail" aria-label="進行の補助">
      <div class="ftimer ${over ? 'over' : ''}"><svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="26" class="bg"/><circle cx="32" cy="32" r="26" class="fg" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - pct)}" transform="rotate(-90 32 32)"/></svg><div><b>${fmt(tp.spent)}</b><span>予定 ${tp.box} 分${over ? ' ・ 超過' : ''}</span><small>会議全体 ${fmt(Math.max(0, M.t))} / ${fmt(PLAN)}</small></div></div>
      ${next ? `<section class="fnext"><h3>${ic('arrow')}次に決めるとよいこと</h3><p>${esc(next.text)}</p></section>` : ''}
      ${blockers.length ? `<section><h3>${ic('open')}この論点を止めているもの</h3>${blockers.map((b) => `<div class="fblock" data-goto="${b.id}"><b>${esc(b.text)}</b><span>${metaLine(b)}</span></div>`).join('')}</section>` : ''}
      ${pend.filter((p) => p.type !== 'decision').length ? `<section><h3>${ic('inbox')}確認待ち</h3>${pend.filter((p) => p.type !== 'decision').map((p) => `<div class="fpend"><b>${esc(p.card.text)}</b>${confirmChip(p)}</div>`).join('')}</section>` : ''}
      ${nudges.filter((n) => n !== next).length ? `<section><h3>${ic('spark')}進行のヒント</h3>${nudges.filter((n) => n !== next).map((n) => nudgeHtml(n)).join('')}</section>` : ''}
      <div class="fcount"><span><b>${M.issues.filter((x) => x.state === 'decided').length}</b>決定</span><span><b>${M.issues.filter((x) => x.state !== 'decided').length + M.cards.filter((c) => c.kind === 'open').length}</b>未決</span><span><b>${M.cards.filter((c) => c.kind === 'action').length}</b>アクション</span></div>
    </aside></div>`;
  }

  /* =====================================================================
     アウトライン表示（スマホの既定・書き出し用）
     ===================================================================== */
  function digest() {
    const dec = M.issues.filter((i) => i.decision), und = M.issues.filter((i) => !i.decision);
    return { dec, und, open: M.cards.filter((c) => c.kind === 'open'), act: M.cards.filter((c) => c.kind === 'action'), risk: M.cards.filter((c) => c.kind === 'risk'), park: M.cards.filter((c) => c.kind === 'parking') };
  }
  function digestHtml() {
    const g = digest(); if (!M.topics.length) return '<p class="muted">まだ内容がありません。</p>';
    return `<div class="digest">
      ${M.curTopic ? `<p class="dnow"><span class="st st-diverging"><i class="dot"></i>いま</span>議題 ${M.curTopic.n}「${esc(M.curTopic.title)}」${M.curIssue ? ` ― ${esc(M.curIssue.q)}` : ''}</p>` : ''}
      <h4>ここまでの流れ</h4><ol class="dflow">${M.topics.map((t) => `<li><b>${t.n}. ${esc(t.title)}</b><span>${esc(t.gist)}</span></li>`).join('')}</ol>
      <h4>決まったこと</h4><ul>${g.dec.map((i) => `<li data-goto="${i.id}">${ic(i.decision.status === 'confirmed' ? 'check' : 'spark', 'c-dec')}<span><b>${esc(optTitle(i))}</b>${i.decision.status === 'tentative' ? '<em class="bd tent">仮</em>' : ''}<small>${esc(i.q)}</small></span></li>`).join('') || '<li class="none">まだありません</li>'}</ul>
      <h4>まだ決まっていないこと</h4><ul>${[...g.und.map((i) => `<li data-goto="${i.id}">${ic('issue', 'c-issue')}<span><b>${esc(i.q)}</b><small>選択肢 ${i.options.length} 件 ・ ${STATE[i.state]}</small></span></li>`), ...g.open.map((c) => `<li data-goto="${c.id}">${ic('open', 'c-open')}<span><b>${esc(c.text)}</b><small>${c.owner ? whoName(c.owner) + 'が確認' : '担当未定'}</small></span></li>`)].join('') || '<li class="none">ありません</li>'}</ul>
      <h4>あなた（${whoName(ME)}）の持ち帰り</h4><ul>${[...g.act, ...g.open].filter((c) => c.owner === ME).map((c) => `<li data-goto="${c.id}">${ic(c.kind, 'c-' + c.kind)}<span><b>${esc(c.text)}</b><small>${c.due ? '期限 ' + esc(c.due) : '期限なし'}</small></span></li>`).join('') || '<li class="none">いまのところありません</li>'}</ul></div>`;
  }
  function renderOutline() {
    const v = $('#view'); if (!M.topics.length) return (v.innerHTML = emptyHtml());
    const g = digest();
    const row = (c) => `<li class="orow k-${c.kind} ${c.low ? 'low' : ''}" data-goto="${c.id}" data-oid="${c.id}"><span class="ok">${ic(KIND[c.kind][1])}</span><div><p data-edit="${c.id}">${esc(c.text)}</p><div class="om">${metaLine(c)}${badges(c)}${c.who && c.kind !== 'action' && c.kind !== 'open' ? `<span>${whoName(c.who)}</span>` : ''}${c.ai ? `<button class="tm" data-act="evidence" data-id="${c.id}" title="根拠の発話を見る">${ic('quote')}${fmt(c.at)}</button>` : '<span class="tm">手書き</span>'}</div>${c.missing && c.missing.length && !c.low ? confirmChip({ type: 'missing', id: c.id, card: c }) : ''}${c.low ? confirmChip({ type: 'lowconf', id: c.id, card: c }) : ''}</div></li>`;
    const issueBlock = (i) => {
      const d = i.decision;
      const opt = (o) => `<li class="oopt ${o.won ? 'won' : ''} ${o.rejected || o.reversed ? 'dim' : ''}"><div class="oo-h"><span class="letter">${o.letter}</span><b>${esc(o.text)}</b>${o.won === 'confirmed' ? `<span class="seal won">${ic('check')}決定</span>` : o.won ? `<span class="seal tent">${ic('spark')}仮決定</span>` : o.reversed ? '<span class="seal rev">撤回</span>' : o.rejected ? '<span class="seal rej">不採用</span>' : ''}${o.low ? '<span class="bd low">要確認</span>' : ''}</div>${o.reversed || o.rejected ? `<p class="why">${esc(o.reversed || o.rejected)}</p>` : ''}<ul class="oargs">${o.args.map((a) => `<li class="${a.kind}" data-goto="${a.id}"><span class="sg">${a.kind === 'pro' ? '＋' : '−'}</span><span>${esc(a.text)}${a.who ? `<i>（${whoName(a.who)}）</i>` : ''}${a.low ? '<em class="bd low">要確認</em>' : ''}${a.unanswered ? '<em class="bd unans">未回答</em>' : ''}</span></li>`).join('')}</ul></li>`;
      return `<article class="oissue is-${i.state}" data-oid="${i.id}"><header><span class="ino">論点 ${i.n}</span><span class="st st-${i.state}">${STATE[i.state]}</span><span class="relc ${i.rel}">${i.rel === 'xor' ? '排反' : '両立可'}</span><h3 data-edit="${i.id}">${esc(i.q)}</h3></header>
        ${d ? `<div class="odec ${d.status}"><span class="dk">${d.status === 'confirmed' ? ic('check') + '決定' : ic('spark') + '仮決定'}</span><b>${esc(optTitle(i))}</b><p>理由：${esc(d.rationale)}</p>${d.status === 'tentative' ? confirmChip({ type: 'decision', id: i.id }) : ''}</div>` : ''}
        ${i.trail.length > 1 ? `<p class="otrail">経緯：${i.trail.map((x) => `<button data-act="seek" data-t="${x.t}">${fmt(x.t)} ${esc(x.text.split('：')[0])}</button>`).join('<span>→</span>')}</p>` : ''}
        <details ${d && d.status === 'confirmed' ? '' : 'open'}><summary>選択肢と根拠（${i.options.length}）</summary><ul class="oopts">${i.options.map(opt).join('')}</ul></details></article>`;
    };
    v.innerHTML = `<div class="outline"><div class="ocol">
      <header class="ohead"><div><h1>${esc(D.meeting.title)}</h1><p>${D.meeting.date} ・ ${fmt(Math.max(0, M.t))} 経過 ・ 決定 ${g.dec.filter((i) => i.decision.status === 'confirmed').length} / 仮決定 ${g.dec.filter((i) => i.decision.status !== 'confirmed').length} / 未決 ${g.und.length + g.open.length} / アクション ${g.act.length}</p></div><button class="btn pri" data-act="copy-md">${ic('copy')}Markdown をコピー</button></header>
      ${M.topics.map((t) => `<section class="otopic ts-${t.state}"><h2><span class="tn">${t.n}</span>${esc(t.title)}<span class="tst ts-${t.state}">${t.state === 'active' ? '<i class="dot"></i>議論中' : '済'}</span><span class="ttime ${t.spent > t.box * 60 ? 'over' : ''}">${fmt(t.spent)} / 予定 ${t.box} 分</span></h2><p class="gist">${esc(t.gist)}</p>
        ${t.issues.map(issueBlock).join('')}
        ${[['action', 'アクション'], ['open', '未決・持ち越し'], ['fact', '前提・事実'], ['risk', 'リスク'], ['note', 'メモ']].map(([k, label]) => { const l = t.shelf.filter((c) => c.kind === k); return l.length ? `<h4 class="oh k-${k}">${label}<span>${l.length}</span></h4><ul class="orows">${l.map(row).join('')}</ul>` : ''; }).join('')}
      </section>`).join('')}
      ${g.park.length ? `<section class="otopic park"><h2><span class="tn">${ic('parking')}</span>パーキングロット<span class="ttime">この場では扱わず、後で拾う話題</span></h2><ul class="orows">${g.park.map(row).join('')}</ul></section>` : ''}
      ${M.cards.filter((c) => !c.ai && !c.topic).length ? `<section class="otopic park"><h2><span class="tn">${ic('note')}</span>参加者が追加したカード</h2><ul class="orows">${M.cards.filter((c) => !c.ai && !c.topic).map(row).join('')}</ul></section>` : ''}
    </div></div>`;
  }
  function markdown() {
    const g = digest(), L = [`# ${D.meeting.title}`, '', `${D.meeting.date} ・ ${fmt(Math.max(0, M.t))} 時点`, ''];
    L.push('## 決定事項', ''); for (const i of g.dec) { L.push(`- **${optTitle(i)}**${i.decision.status === 'tentative' ? '（仮決定・未確認）' : ''} ― ${i.q}`, `  - 理由：${i.decision.rationale}`); for (const o of i.options) if (o.rejected || o.reversed) L.push(`  - 不採用「${o.text}」：${o.rejected || o.reversed}`); }
    L.push('', '## 未決・持ち越し', ''); for (const i of g.und) L.push(`- ${i.q}（${STATE[i.state]}。選択肢：${i.options.map((o) => o.text).join(' / ')}）`); for (const c of g.open) L.push(`- ${c.text}（${c.owner ? whoName(c.owner) : '担当未定'}${c.due ? '、' + c.due : ''}）`);
    L.push('', '## アクション', ''); for (const c of g.act) L.push(`- [ ] ${c.text} ― ${c.owner ? whoName(c.owner) : '担当未定'} / ${c.due || '期限なし'}`);
    L.push('', '## リスク', ''); for (const c of g.risk) L.push(`- ${c.text}`);
    L.push('', '## パーキングロット', ''); for (const c of g.park) L.push(`- ${c.text}`);
    return L.join('\n');
  }

  /* =====================================================================
     サイドパネル（要確認 / 要点 / 文字起こし）
     ===================================================================== */
  function renderPanel() {
    const p = $('#panel'); document.body.dataset.panel = S.panel || '';
    $$('[data-act="panel"]').forEach((b) => b.setAttribute('aria-pressed', S.panel === b.dataset.id));
    const cnt = $('#inbox-n'); cnt.textContent = M.count; cnt.hidden = !M.count;
    if (!S.panel) { p.hidden = true; return; } p.hidden = false;
    const tabs = `<div class="ptabs" role="tablist">${[['inbox', '要確認', M.count], ['digest', 'ここまでの要点'], ['transcript', '文字起こし']].map(([k, l, n]) => `<button role="tab" aria-selected="${S.panel === k}" data-act="panel-tab" data-id="${k}">${l}${n ? `<span class="n">${n}</span>` : ''}</button>`).join('')}<button class="xbtn" data-act="panel" data-id="" aria-label="パネルを閉じる" title="パネルを閉じる">${ic('x')}</button></div>`;
    let body = '';
    if (S.mode === 'loading') body = '<div class="skel-list"><i></i><i></i><i></i></div>';
    else if (S.panel === 'inbox') {
      const dec = M.pending.filter((x) => x.type === 'decision'), low = M.pending.filter((x) => x.type === 'lowconf'), mis = M.pending.filter((x) => x.type === 'missing');
      const item = (x) => { const c = x.card; return `<div class="pitem" data-goto="${x.id}"><div class="pk k-${c.kind}">${ic(KIND[c.kind][1])}${KIND[c.kind][0]}<span class="tm">${fmt(c.at)}</span></div><b>${esc(c.text)}</b>${c.why && x.type === 'lowconf' ? `<p class="pwhy">${esc(c.why)}</p>` : ''}${confirmChip(x)}</div>`; };
      body = !M.count ? `<div class="pempty">${ic('check')}<b>確認待ちはありません</b><p>AI が「決定らしい」と判断したものや、聞き取りに自信がないものがここに届きます。</p></div>` :
        `${dec.length ? `<h4>決定の確認<span>${dec.length}</span></h4>${dec.map((x) => `<div class="pitem dec" data-goto="${x.id}"><div class="pk k-decision">${ic('spark')}仮決定<span class="tm">${esc(x.issue.q)}</span></div><b>${esc(optTitle(x.issue))}</b><p class="pwhy">理由：${esc(x.issue.decision.rationale)}</p>${confirmChip(x)}</div>`).join('')}` : ''}
         ${low.length ? `<h4>聞き取りに自信がない項目<span>${low.length}</span></h4>${low.map(item).join('')}` : ''}
         ${mis.length ? `<h4>担当・期限が抜けている項目<span>${mis.length}</span></h4>${mis.map(item).join('')}` : ''}
         ${M.nudges.length ? `<h4>進行のヒント<span>${M.nudges.length}</span></h4>${M.nudges.map((n) => nudgeHtml(n)).join('')}` : ''}`;
    } else if (S.panel === 'digest') body = `<p class="plead">途中から参加した人が 30 秒で追いつくための要約です。</p>${digestHtml()}`;
    else {
      const us = D.transcript.filter((u) => u.t <= M.t);
      const used = new Set(); for (const c of [...M.cards, ...M.issues]) (c.ev || []).forEach((k) => used.add(k));
      body = `<p class="plead">発話をクリックすると、そこから作られたカードが光ります。話者が「?」の行は、話者を特定できなかった発話です。</p><ol class="tr">${us.map((u) => `<li class="${used.has(u.key) ? 'used' : ''}" data-utt="${u.key}" tabindex="0"><span class="tt">${fmt(u.t)}</span>${av(u.who || null, 'sm')}<p><b>${u.who ? whoName(u.who) : '話者不明'}</b>${esc(u.text)}</p></li>`).join('') || '<li class="none">まだ発話がありません</li>'}</ol>`;
    }
    const sc = $('.pbody', p) ? $('.pbody', p).scrollTop : 0;
    p.innerHTML = tabs + `<div class="pbody" role="tabpanel" tabindex="-1">${body}</div>`;
    if (S.panel === 'transcript') { markTranscript(true, sc); } else $('.pbody', p).scrollTop = sc;
  }
  function markTranscript(scroll, keep) {
    if (S.panel !== 'transcript') return; const b = $('#panel .pbody'); if (!b) return; let first = null;
    $$('[data-utt]', b).forEach((li) => { const on = S.hlU.has(li.dataset.utt); li.classList.toggle('on', on); if (on && !first) first = li; });
    if (first) b.scrollTop = first.offsetTop - 80; else if (scroll && isLive() && keep == null) b.scrollTop = b.scrollHeight; else if (keep != null) b.scrollTop = keep || b.scrollHeight;
  }

  /* =====================================================================
     タイムライン（議論の流れをリプレイする）
     ===================================================================== */
  function renderTimeline() {
    const span = PLAN, pc = (t) => (clamp(t, 0, span) / span) * 100;
    if (S.mode === 'empty' || S.mode === 'loading') { $('#tl-segs').innerHTML = ''; updatePlayhead(); $('#playb').innerHTML = ic('play') + '<span>デモ再生</span>'; $('#speedb').textContent = `${S.speed} 倍速`; return; }
    const segs = D.segments.filter((s) => s.a < S.liveT).map((s) => { const b = Math.min(s.b == null ? S.liveT : s.b, S.liveT), tp = D.topics.find((t) => t.id === s.id); return `<div class="seg s${tp.n} ${M.curTopic && isLive() && s.b == null ? 'cur' : ''}" style="left:${pc(s.a)}%;width:${pc(b) - pc(s.a)}%" title="議題 ${tp.n} ${tp.title}（${fmt(s.a)}〜${fmt(b)}）"><span>${tp.n}. ${esc(tp.title)}</span></div>`; }).join('');
    const ticks = D.patches.filter((p) => p.log && p.t <= S.liveT).map((p) => `<button class="tick t-${p.log.type}" style="left:${pc(p.t)}%" data-act="seek" data-t="${p.t}" title="${fmt(p.t)} ${esc(p.log.text)}" aria-label="${fmt(p.t)} ${esc(p.log.text)}"></button>`).join('') +
      D.nudges.filter((n) => n.at <= S.liveT && (n.type === 'loop' || n.type === 'unanswered')).map((n) => `<button class="tick t-nudge" style="left:${pc(n.at)}%" data-act="seek" data-t="${n.at}" title="${fmt(n.at)} ${n.title}" aria-label="${fmt(n.at)} ${n.title}"></button>`).join('');
    $('#tl-segs').innerHTML = segs + `<div class="future" style="left:${pc(S.liveT)}%"></div>` + ticks;
    updatePlayhead();
    const pb = $('#playb'); pb.innerHTML = S.playing ? ic('pause') + '<span>一時停止</span>' : ic('play') + `<span>${isLive() && !S.demo ? 'デモ再生' : isLive() && S.liveT >= END ? 'もう一度再生' : '再生'}</span>`;
    $('#speedb').textContent = `${S.speed} 倍速`;
  }
  function updatePlayhead() {
    const t = Math.max(0, T()), ph = $('#playhead'); if (!ph) return;
    ph.style.left = (clamp(t, 0, PLAN) / PLAN) * 100 + '%'; $('#ph-t').textContent = fmt(t);
    const tr = $('#tl-track'); tr.setAttribute('aria-valuenow', Math.round(t)); tr.setAttribute('aria-valuetext', `${fmt(t)}${isLive() ? '（ライブ）' : ''}`);
    document.body.classList.toggle('replay', !isLive());
    $('#elapsed').textContent = fmt(Math.max(0, S.mode === 'empty' ? 0 : S.liveT));
    const rb = $('#replay-t'); if (rb) rb.textContent = fmt(t);
  }
  function seek(t, fromDrag) {
    t = clamp(t, 0, S.liveT); S.viewT = t >= S.liveT - 1 ? null : t; if (!fromDrag) S.playing = false;
    if (S.viewT == null && S.follow === false && fromDrag) { /* keep camera */ }
    render();
  }
  function goLive() { S.viewT = null; if (!S.demo) S.playing = false; render(); if (S.view === 'map') { setFollow(true); followLive(); } }
  let lastTick = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    const dt = Math.min(0.1, (now - lastTick) / 1000); lastTick = now;
    if (S.playing) {
      if (S.viewT != null) { S.viewT += dt * S.speed; if (S.viewT >= S.liveT) { S.viewT = null; if (!S.demo || S.liveT >= END) S.playing = false; } }
      else if (S.demo) { S.liveT = Math.min(END, S.liveT + dt * S.speed); if (S.liveT >= END) { S.playing = false; toast('デモ再生が終わりました。いまの状態がライブです'); renderTimeline(); } }
      const sig = derive(T()).sig; if (sig !== M.sig) render(); else { updatePlayhead(); tickClock(); }
    }
    moveCursors(now, dt);
  }
  function tickClock() {
    /* 経過時間の表示だけを軽く更新する */
    const tp = M.curTopic; if (!tp) return; const spent = D.segments.filter((s) => s.id === tp.id).reduce((a, s) => a + Math.max(0, Math.min(T(), s.b == null ? Infinity : s.b) - s.a), 0);
    const el = els.frame.get(tp.id); const tt = el && $('.ttime', el); if (tt && S.view === 'map') tt.lastChild.textContent = `${fmt(spent)} / 予定 ${tp.box} 分`;
    const ft = $('.ftimer b'); if (ft) ft.textContent = fmt(spent);
  }
  function startDemo() { S.demo = true; S.liveT = 19; S.viewT = null; S.playing = true; S.sel.clear(); lastT = 0; setFollow(true); render(); if (S.view === 'map' && $('#map')) fitRect({ x: -40, y: -160, w: 900, h: 700 }, 0.9, 0); toast('デモ再生：会議を最初から早送りします。AI がボードを組み立てる様子を見られます'); }
  function togglePlay() {
    if (S.mode !== 'normal') setMode('normal');
    if (S.playing) { S.playing = false; return renderTimeline(); }
    if (S.viewT != null) { S.playing = true; return renderTimeline(); }
    if (S.demo && S.liveT < END) { S.playing = true; return renderTimeline(); }
    startDemo();
  }

  /* ---------- 他の参加者のカーソル（模擬） ---------- */
  const CUR = [{ who: 'suzuki', x: 600, y: 300, tx: 600, ty: 300, next: 0 }, { who: 'ito', x: 1400, y: 500, tx: 1400, ty: 500, next: 0 }];
  function moveCursors(now, dt) {
    const host = $('#cursors'); if (!host || S.view !== 'map' || document.hidden) return;
    const show = isLive() && S.mode === 'normal' && M.cards.length > 3; host.hidden = !show; if (!show) return;
    if (!host.children.length) host.innerHTML = CUR.map((c) => `<div class="pcur" style="--h:${D.people[c.who].hue}">${ic('cursor')}<span>${D.people[c.who].name}</span></div>`).join('');
    CUR.forEach((c, k) => {
      if (now > c.next) { const pool = M.curTopic ? M.cards.filter((x) => x.topic === M.curTopic.id) : M.cards; const r = R[(pool[Math.floor(Math.random() * pool.length)] || {}).id]; if (r) { c.tx = r.x + 30 + Math.random() * (r.w - 40); c.ty = r.y + 20 + Math.random() * (r.h - 10); } c.next = now + 1800 + Math.random() * 3200; }
      if (!reduced()) { const f = 1 - Math.pow(0.02, dt); c.x += (c.tx - c.x) * f; c.y += (c.ty - c.y) * f; } else { c.x = c.tx; c.y = c.ty; }
      host.children[k].style.transform = `translate(${c.x.toFixed(1)}px,${c.y.toFixed(1)}px) scale(${1 / cam.z})`;
    });
  }

  /* =====================================================================
     全体の描画
     ===================================================================== */
  function emptyHtml() {
    return `<div class="empty"><div class="eill" aria-hidden="true"><i></i><i></i><i></i></div><h2>文字起こしを待っています</h2><p>Notion で AI ミーティングノートの録音が始まると、数十秒でここに議題と論点が並びはじめます。<br>先に議題を書いておくこともできます。</p><div><button class="btn pri" data-act="demo">${ic('play')}サンプル会議を再生してみる</button></div></div>`;
  }
  let builtView = null;
  function buildMapShell() {
    $('#view').innerHTML = `<div id="map" data-tool="select" tabindex="-1" aria-label="ホワイトボード。内容はアウトライン表示でも同じものを読めます">
      <div id="world"><div id="frames"></div><div id="cards"></div>
        <svg id="edges" width="1" height="1" aria-hidden="true"><defs>
          ${['opposes', 'supports', 'blocks', 'leads', 'excludes'].map((t) => `<marker id="m-${t}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1,1 L9,5 L1,9 z" class="mk e-${t}"/></marker><marker id="m-${t}-s" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1,1 L9,5 L1,9 z" class="mk e-${t}"/></marker>`).join('')}
        </defs><g id="edge-g"></g></svg>
        <div id="cursors" aria-hidden="true"></div></div>
      <div id="selbar" class="selbar" role="toolbar" aria-label="選択中のカードの操作" hidden></div>
      <div class="maptools" role="toolbar" aria-label="ボードの道具">
        <button data-tool="select" aria-pressed="true" title="選択（V）">${ic('cursor')}</button><button data-tool="hand" aria-pressed="false" title="手のひら：ドラッグで移動（H / Space を押しながら）">${ic('hand')}</button><i></i>
        <button data-act="add-menu" title="付箋を追加（N）" class="edit-only">${ic('note')}</button><button data-tool="connect" data-act="connect" aria-pressed="false" title="カードをつなぐ（C）" class="edit-only">${ic('link')}</button><i></i>
        <button data-act="undo" title="元に戻す（Ctrl+Z）" class="edit-only">${ic('undo')}</button><button data-act="redo" title="やり直す（Ctrl+Shift+Z）" class="edit-only">${ic('redo')}</button></div>
      <button id="followb" class="followb on" data-act="follow" aria-pressed="true" title="AI がいま書き足している場所へ自動で移動します（L）">${ic('live')}<span>ライブ追従</span></button>
      <div class="zoomer" role="group" aria-label="ズーム"><button data-act="zoom" data-d="-1" title="縮小（-）" aria-label="縮小">${ic('minus')}</button><button id="zoomv" data-act="zoom100" title="100% にする（0）">100%</button><button data-act="zoom" data-d="1" title="拡大（+）" aria-label="拡大">${ic('plus')}</button><button data-act="fit" title="全体を表示（1）" aria-label="全体を表示">${ic('fit')}</button></div>
      <div id="mini" title="ミニマップ：クリックで移動"><svg id="mini-s" preserveAspectRatio="xMidYMid meet"><g id="mini-c"></g><rect id="mini-v" rx="14"/></svg></div>
      <div class="legend" aria-label="線の凡例"><span><i class="e-opposes"></i>対立</span><span><i class="e-supports"></i>支持</span><span><i class="e-blocks"></i>ブロック</span><span><i class="e-leads"></i>派生</span></div>
    </div>`;
    els.card.clear(); els.frame.clear(); lastT = null;
    const m = $('#map');
    m.addEventListener('pointerdown', onDown); m.addEventListener('pointermove', onMove); m.addEventListener('pointerup', onUp); m.addEventListener('pointercancel', onUp);
    m.addEventListener('wheel', onWheel, { passive: false });
    m.addEventListener('scroll', () => { if (m.scrollTop || m.scrollLeft) { m.scrollTop = 0; m.scrollLeft = 0; } });
    m.addEventListener('dblclick', (e) => { const t = document.elementFromPoint(e.clientX, e.clientY) || e.target, c = t.closest('.card'); if (c) return startEdit(c.dataset.id); if (t.closest('.frame,.selbar,.maptools,.zoomer,#mini,button,.followb,.legend')) return; const w = toWorld(e); addSticky('note', { x: Math.round(w.x - CW / 2), y: Math.round(w.y - 30) }); });
    const mini = $('#mini'); const mv = (e) => { const s = $('#mini-s'), pt = s.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY; const w = pt.matrixTransform(s.getScreenCTM().inverse()); cam.x = m.clientWidth / 2 - w.x * cam.z; cam.y = m.clientHeight / 2 - w.y * cam.z; applyCam(); setFollow(false); };
    mini.addEventListener('pointerdown', (e) => { mini.setPointerCapture(e.pointerId); mini._d = true; mv(e); }); mini.addEventListener('pointermove', (e) => mini._d && mv(e)); mini.addEventListener('pointerup', () => (mini._d = false));
    setTool('select'); setFollow(S.follow);
  }
  function render(force) {
    M = derive(T());
    document.documentElement.dataset.theme = S.theme; document.body.dataset.view = S.view; document.body.dataset.mode = S.mode;
    $$('.vsw button').forEach((b) => b.setAttribute('aria-current', b.dataset.view === S.view ? 'page' : 'false'));
    $('#livepill').className = 'livepill ' + (S.mode === 'ended' ? 'ended' : S.mode === 'empty' ? 'wait' : '');
    $('#livepill').innerHTML = S.mode === 'ended' ? '終了' : S.mode === 'empty' ? '待機中' : '<i class="dot"></i>LIVE';
    $('#robadge').hidden = S.mode !== 'viewonly';
    const banner = $('#banner');
    banner.innerHTML = !isLive() ? `<span>${ic('clock')}<b id="replay-t">${fmt(T())}</b> 時点のボードを再生中（この間は編集できません）</span><button class="btn pri" data-act="golive">${ic('live')}ライブに戻る</button>` : S.mode === 'ended' ? `<span>${ic('check')}この会議は終了しました。${M.pending.filter((p) => p.type === 'decision').length ? `確認されないまま残った仮決定が ${M.pending.filter((p) => p.type === 'decision').length} 件あります。` : ''}同じリンクで引き続き閲覧・編集できます。</span>` : '';
    banner.hidden = !banner.innerHTML;
    const v = $('#view');
    if (S.mode === 'loading') { builtView = null; v.innerHTML = `<div class="loading" role="status" aria-label="読み込み中"><div class="sk a"></div><div class="sk b"></div><div class="sk c"></div><div class="sk d"></div><p>ボードを読み込んでいます…</p></div>`; }
    else if (S.view === 'map') {
      if (!M.topics.length) { builtView = null; v.innerHTML = emptyHtml(); }
      else { const fresh = builtView !== 'map'; if (fresh) { buildMapShell(); builtView = 'map'; mapReady = false; } renderMap(); if (fresh) { applyCam(); if (S.follow) followLive(0); else fitAll(0); mapReady = true; } }
    } else { builtView = S.view; closePop(); const sc = v.firstElementChild ? v.firstElementChild.scrollTop : 0; S.view === 'focus' ? renderFocus() : renderOutline(); if (v.firstElementChild) v.firstElementChild.scrollTop = sc; if (S.hl.size) $$('[data-oid]', v).forEach((e) => e.classList.toggle('hl', S.hl.has(e.dataset.oid))); }
    renderPanel(); renderTimeline(); writeHash();
  }
  function setView(v) { if (S.view === v) return; if (v === 'focus') { S.panelKeep = S.panel; S.panel = null; } else if (S.view === 'focus' && S.panelKeep !== undefined && innerWidth >= 1180) { S.panel = S.panelKeep; } S.view = v; S.focusIssue = null; closePop(); render(); $('#view').focus({ preventScroll: true }); }
  function setMode(m) { S.mode = m; S.playing = false; if (m !== 'normal' && m !== 'viewonly') { S.viewT = null; } if (m === 'ended' || m === 'empty') { S.demo = false; S.liveT = END; } builtView = null; render(); }
  function goto(id) {
    const o = M.by[id]; if (!o) return;
    S.hl = new Set([id]); setTimeout(() => { S.hl.clear(); for (const [, el] of els.card) el.classList.remove('hl'); for (const [, el] of els.frame) el.classList.remove('hl'); $$('[data-oid].hl').forEach((e) => e.classList.remove('hl')); }, 2200);
    if (S.view === 'focus') { if (o.kind === 'issue') { S.focusIssue = id; return render(); } S.view = 'map'; }
    if (S.view === 'map') { render(); if (o.kind !== 'issue' && o.kind !== 'topic') select([id]); setFollow(false); focusOn(id); if (innerWidth < 900 && S.panel) { S.panel = null; renderPanel(); } }
    else { render(); const el = $(`[data-oid="${o.issue && !$(`[data-oid="${id}"]`) ? o.issue : id}"]`) || $(`[data-oid="${o.issue}"]`); if (el) { const d = el.closest('details'); if (d) d.open = true; el.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' }); el.classList.add('hl'); } if (innerWidth < 900 && S.panel) { S.panel = null; renderPanel(); } }
  }

  /* ---------- トースト ---------- */
  let toastT = 0;
  function toast(msg, o) { const t = $('#toast'); t.innerHTML = `<span>${esc(msg)}</span>${o && o.undo ? '<button data-act="undo">元に戻す</button>' : ''}`; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 3600); }

  /* ---------- URL ハッシュ ---------- */
  let hashLock = false;
  function writeHash() { const h = '#' + S.view + (S.viewT != null ? '&t=' + Math.round(S.viewT) : '') + (S.mode !== 'normal' ? '&state=' + S.mode : ''); if (location.hash !== h && !S.playing) { hashLock = true; history.replaceState(null, '', h); hashLock = false; } }
  function readHash() {
    const parts = location.hash.slice(1).split('&').filter(Boolean); const q = {};
    for (const p of parts) { const [k, v] = p.split('='); if (v == null) q.view = k; else q[k] = decodeURIComponent(v); }
    if (['map', 'focus', 'outline'].includes(q.view)) S.view = q.view; else if (!location.hash && innerWidth < 720) S.view = 'outline';
    if (q.t != null) S.viewT = clamp(+q.t || 0, 0, END); if (q.theme) S.theme = q.theme; if (q.state) S.mode = q.state; if (q.panel != null) S.panel = q.panel || null;
  }

  /* ---------- クリックの振り分け ---------- */
  const ACT = {
    view: (b) => setView(b.dataset.view),
    confirm: (b) => { const id = b.dataset.id, v = b.dataset.v, o = M.by[id]; if (!o) return; mutate((H) => { H.confirm[id] = { v, t: S.liveT, key: o.decision ? o.decision.key : '' }; }, o.kind === 'issue' ? (v === 'yes' ? '決定として確定しました' : '「まだ決まっていない」に戻しました') : v === 'yes' ? '確認済みにしました' : 'カードを取り下げました（AI は同じものを作り直しません）'); },
    assign: (b) => assignPop(b.dataset.id, b.dataset.f, b),
    setfield: (b) => { closePop(); const f = b.dataset.f; mutate((H) => { const a = H.added.find((x) => x.id === b.dataset.id); if (a) a[f] = b.dataset.v; else H.patch[b.dataset.id] = { ...(H.patch[b.dataset.id] || {}), [f]: b.dataset.v }; }, f === 'owner' ? `担当を${whoName(b.dataset.v)}さんにしました` : `期限を ${b.dataset.v} にしました`); },
    dismiss: (b) => mutate((H) => { H.dismiss[b.dataset.id] = 1; }),
    evidence: (b) => evidencePop(b.dataset.id, b.closest('#selbar') ? els.card.get(b.dataset.id) || b : b),
    'open-transcript': (b) => { closePop(); const o = M.by[b.dataset.id]; S.hlU = new Set([...(o.ev || []), ...((o.decision && o.decision.ev) || [])]); S.panel = 'transcript'; renderPanel(); },
    edit: (b) => startEdit(b.dataset.id),
    rx: (b) => { const k = b.dataset.k, ids = [...S.sel]; mutate((H) => { const on = !ids.every((id) => (H.rx[id] || {})[k]); for (const id of ids) H.rx[id] = { ...(H.rx[id] || {}), [k]: on }; }); const bar = $('#selbar'); if (bar) bar._h = null; posSelBar(); },
    connect: () => (S.tool === 'connect' ? setTool('select') : startConnect()),
    addedge: (b) => { closePop(); mutate((H) => { H.edges.push({ id: 'he' + Date.now().toString(36), type: b.dataset.type, from: b.dataset.from, to: b.dataset.to, at: S.liveT }); }, `「${REL[b.dataset.type][0]}」の関係を追加しました`); },
    deledge: (b) => { closePop(); mutate((H) => { H.edgeDel[b.dataset.id] = 1; }, '関係を外しました'); },
    unpin: () => { const ids = [...S.sel]; mutate((H) => { for (const id of ids) delete H.pos[id]; }, '自動配置に戻しました'); },
    revert: () => { const ids = [...S.sel]; mutate((H) => { for (const id of ids) delete H.patch[id]; }, 'AI の内容に戻しました'); },
    delete: () => { const ids = [...S.sel]; if (!ids.length) return; S.sel.clear(); mutate((H) => { for (const id of ids) { if (H.added.find((x) => x.id === id)) H.added = H.added.filter((x) => x.id !== id); else H.del[id] = 1; } }, `${ids.length} 件を削除しました`); },
    undo, redo,
    'add-menu': (b) => { const r = b.getBoundingClientRect(); pop(`<div class="pt">何を追加しますか？</div><div class="menu kinds">${['note', 'pro', 'con', 'open', 'action', 'risk', 'parking'].map((k) => `<button data-act="add" data-k="${k}"><span class="ksw k-${k}">${ic(KIND[k][1])}</span>${KIND[k][0]}</button>`).join('')}</div>`, r.right + 110, r.top - 20); },
    add: (b) => { closePop(); addSticky(b.dataset.k); },
    follow: () => { setFollow(!S.follow); if (S.follow) { if (!isLive()) goLive(); else followLive(); } },
    zoom: (b) => { const v = viewRect(); const z = cam.z * (b.dataset.d > 0 ? 1.25 : 0.8), wx = (v.w / 2 - cam.x) / cam.z, wy = (v.h / 2 - cam.y) / cam.z, nz = clamp(z, 0.1, 2.5); camTo(v.w / 2 - wx * nz, v.h / 2 - wy * nz, nz, 160); setFollow(false); },
    zoom100: () => { const v = viewRect(), wx = (v.w / 2 - cam.x) / cam.z, wy = (v.h / 2 - cam.y) / cam.z; camTo(v.w / 2 - wx, v.h / 2 - wy, 1, 200); setFollow(false); },
    fit: () => { fitAll(); setFollow(false); },
    seek: (b) => seek(+b.dataset.t), golive: goLive, play: togglePlay, demo: () => { setMode('normal'); startDemo(); },
    speed: () => { S.speed = S.speed === 30 ? 90 : S.speed === 90 ? 10 : 30; renderTimeline(); },
    panel: (b) => { S.panel = S.panel === b.dataset.id || !b.dataset.id ? null : b.dataset.id; renderPanel(); if (S.view === 'map') setTimeout(() => { drawMiniView(); }, 0); },
    'panel-tab': (b) => { S.panel = b.dataset.id; renderPanel(); },
    theme: () => { S.theme = S.theme === 'dark' ? 'light' : 'dark'; render(); },
    'focus-issue': (b) => { S.focusIssue = b.dataset.id; render(); },
    'copy-md': () => { const md = markdown(); (navigator.clipboard ? navigator.clipboard.writeText(md) : Promise.reject()).then(() => toast('Markdown をコピーしました'), () => { pop(`<div class="pt">Markdown</div><textarea class="mdta" readonly>${esc(md)}</textarea>`, innerWidth / 2, 120, 'mdpop'); }); },
    share: (b) => { const r = b.getBoundingClientRect(), base = location.href.split('#')[0]; pop(`<div class="pt">この会議を共有</div><label class="shl"><span>${ic('edit')}編集できるリンク</span><div><input readonly value="${esc(base)}?k=edit-7f3a…"><button class="btn" data-act="copy-link">コピー</button></div></label><label class="shl"><span>${ic('eye')}閲覧のみのリンク</span><div><input readonly value="${esc(base)}?k=view-c21e…"><button class="btn" data-act="copy-link">コピー</button></div></label><p class="pm">リンクを知っている人だけが開けます。Notion のページにも自動で書き込まれます。</p>`, r.left, r.bottom, 'sharepop'); },
    'copy-link': () => { closePop(); toast('リンクをコピーしました（プロトタイプのため架空のリンクです）'); },
    help: () => { $('#help').hidden = false; $('#help .btn').focus(); }, 'help-close': () => { $('#help').hidden = true; },
    debug: (b) => { const r = b.getBoundingClientRect(); pop(`<div class="pt">プロトタイプ用メニュー</div><p class="pm">実際の製品には出ない、状態の切り替えです。</p><div class="menu">${[['normal', '進行中（通常）'], ['empty', '空：文字起こし待ち'], ['loading', '読み込み中'], ['ended', '会議終了後'], ['viewonly', '閲覧のみリンク']].map(([k, l]) => `<button data-act="mode" data-id="${k}" aria-current="${S.mode === k}">${l}</button>`).join('')}<hr><button data-act="theme">${ic('moon')}ライト / ダークを切り替え</button><button data-act="demo">${ic('play')}デモ再生を最初から</button><button data-act="reduce" aria-current="${S.reduce}">動きを減らす</button><button data-act="reset">${ic('undo')}手動の変更をすべて取り消す</button></div>`, r.left, r.bottom); },
    mode: (b) => { closePop(); setMode(b.dataset.id); }, reduce: () => { closePop(); S.reduce = !S.reduce; document.documentElement.classList.toggle('reduce', S.reduce); },
    reset: () => { closePop(); S.H = emptyH(); S.undo = []; S.redo = []; S.sel.clear(); S.demo = false; S.liveT = END; S.viewT = null; S.playing = false; render(); if (S.view === 'map') followLive(); toast('最初の状態に戻しました'); },
  };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b) { if (b.disabled) return; const f = ACT[b.dataset.act]; if (f) { e.stopPropagation(); f(b, e); } return; }
    const u = e.target.closest('[data-utt]');
    if (u) { const k = u.dataset.utt, ids = [...M.cards, ...M.issues].filter((c) => (c.ev || []).includes(k) || (c.decision && c.decision.ev.includes(k))).map((c) => c.id); S.hlU = new Set([k]); markTranscript(); if (!ids.length) return toast('この発話から作られたカードはありません'); if (S.view === 'focus') S.view = 'map'; goto(ids[0]); S.hl = new Set(ids); for (const id of ids) { const el = els.card.get(id) || els.frame.get(id); if (el) el.classList.add('hl'); } $$('[data-oid]').forEach((el) => el.classList.toggle('hl', S.hl.has(el.dataset.oid))); S.hlU = new Set([k]); markTranscript(); return; }
    const g = e.target.closest('[data-goto]');
    if (g && !e.target.closest('button,[contenteditable="true"],summary') && !(S.view !== 'map' && g.closest('#view') && S.view === 'outline')) return goto(g.dataset.goto);
    if (!e.target.closest('.pop') && performance.now() - popAt > 250) closePop();
  });
  document.addEventListener('dblclick', (e) => { if (S.view === 'map') return; const el = e.target.closest('[data-edit]'); if (el) startEdit(el.dataset.edit); });

  /* ---------- キーボード ---------- */
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('[contenteditable="true"],input,textarea')) return;
    const k = e.key, mod = e.ctrlKey || e.metaKey;
    if (k === 'Escape') { if (!$('#help').hidden) return ACT['help-close'](); if ($('.pop')) return closePop(); if (S.tool !== 'select') return setTool('select'); if (S.sel.size) return select([]); return; }
    if (mod && k.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
    if (mod && k.toLowerCase() === 'y') { e.preventDefault(); return redo(); }
    if (mod && k.toLowerCase() === 'a' && S.view === 'map') { e.preventDefault(); return select(M.cards.map((c) => c.id)); }
    if (mod || e.altKey) return;
    if (k === '?') return ACT.help();
    if (k === 'm' || k === 'M') return setView('map'); if (k === 'f' || k === 'F') return setView('focus'); if (k === 'o' || k === 'O') return setView('outline');
    if (k === 'p' || k === 'P') return togglePlay();
    if (k === 'i' || k === 'I') return ACT.panel({ dataset: { id: 'inbox' } }); if (k === 't' || k === 'T') return ACT.panel({ dataset: { id: 'transcript' } });
    if (k === 'd' || k === 'D') return ACT.theme();
    if (e.target.closest('#tl-track') && /^(Arrow|Home|End|Page)/.test(k)) return;
    if (S.view !== 'map' || !$('#map')) return;
    const card = e.target.closest && e.target.closest('.card');
    if (k === ' ') { if (!e.target.closest('button')) { e.preventDefault(); S.space = true; $('#map').classList.add('space'); } return; }
    if (k === 'v' || k === 'V') return setTool('select'); if (k === 'h' || k === 'H') return setTool('hand');
    if (k === 'n' || k === 'N') { e.preventDefault(); return addSticky('note'); } if (k === 'c' || k === 'C') return ACT.connect();
    if (k === 'l' || k === 'L') return ACT.follow();
    if (k === '1') return ACT.fit(); if (k === '0') return ACT.zoom100(); if (k === '+' || k === '=' || k === ';') return ACT.zoom({ dataset: { d: 1 } }); if (k === '-') return ACT.zoom({ dataset: { d: -1 } });
    if ((k === 'Delete' || k === 'Backspace') && S.sel.size) { e.preventDefault(); return ACT.delete(); }
    if (card && (k === 'Enter' || k === 'F2')) { e.preventDefault(); select([card.dataset.id]); return k === 'Enter' && e.shiftKey ? evidencePop(card.dataset.id, card) : startEdit(card.dataset.id); }
    if (k.startsWith('Arrow')) {
      e.preventDefault(); const dx = k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0, dy = k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0;
      if (S.sel.size && e.shiftKey && canEdit()) { const ids = [...S.sel]; return mutate((H) => { for (const id of ids) { const r = R[id]; if (!r) continue; const p = { x: r.x + dx * 16, y: r.y + dy * 16 }; const a = H.added.find((x) => x.id === id); if (a) { a.x = p.x; a.y = p.y; } H.pos[id] = p; } }); }
      if (S.sel.size === 1) { /* 矢印キーで隣のカードへ（空間的に最も近いもの） */
        const cur = R[[...S.sel][0]]; let best = null, bd = Infinity;
        for (const c of M.cards) { const r = R[c.id]; if (!r || r === cur) continue; const ddx = r.x + r.w / 2 - (cur.x + cur.w / 2), ddy = r.y + r.h / 2 - (cur.y + cur.h / 2); if ((dx && Math.sign(ddx) !== dx) || (dy && Math.sign(ddy) !== dy)) continue; const d = dx ? Math.abs(ddx) + Math.abs(ddy) * 2.5 : Math.abs(ddy) + Math.abs(ddx) * 2.5; if (d < bd) { bd = d; best = c.id; } }
        if (best) { select([best]); els.card.get(best).focus({ preventScroll: true }); const r = R[best], sx = r.x * cam.z + cam.x, sy = r.y * cam.z + cam.y, v = viewRect(); if (sx < 60 || sy < 80 || sx + r.w * cam.z > v.w - 60 || sy + r.h * cam.z > v.h - 60) focusOn(best, 240); } return;
      }
      cam.x -= dx * 80; cam.y -= dy * 80; applyCam(); setFollow(false);
    }
  });
  document.addEventListener('keyup', (e) => { if (e.key === ' ') { S.space = false; const m = $('#map'); if (m) m.classList.remove('space'); } });
  document.addEventListener('focusin', (e) => { const c = e.target.closest && e.target.closest('#cards .card'); if (c && !S.sel.has(c.dataset.id) && !drag && e.target === c && c.matches(':focus-visible')) { select([c.dataset.id]); const r = R[c.dataset.id], sx = r.x * cam.z + cam.x, sy = r.y * cam.z + cam.y, v = viewRect(); if (sx < 0 || sy < 40 || sx > v.w - 80 || sy > v.h - 80) focusOn(c.dataset.id, 240); } });

  /* ---------- タイムラインのドラッグ ---------- */
  function initTimeline() {
    const tr = $('#tl-track'); let d = false;
    const at = (e) => { const r = tr.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * PLAN; };
    tr.addEventListener('pointerdown', (e) => { if (e.target.closest('.tick')) return; if (S.mode === 'empty' || S.mode === 'loading') return; d = true; tr.setPointerCapture(e.pointerId); S.playing = false; seek(at(e), true); });
    tr.addEventListener('pointermove', (e) => { if (d) seek(at(e), true); });
    tr.addEventListener('pointerup', () => { d = false; renderTimeline(); });
    tr.addEventListener('keydown', (e) => { const t = T(); const m = { ArrowLeft: -10, ArrowRight: 10, PageDown: -60, PageUp: 60 }[e.key]; if (m) { e.preventDefault(); seek(t + m); } if (e.key === 'Home') { e.preventDefault(); seek(0); } if (e.key === 'End') { e.preventDefault(); goLive(); } });
  }

  /* ---------- 起動 ---------- */
  function init() {
    readHash();
    $('#avatars').innerHTML = Object.keys(D.people).map((k) => av(k)).join('') ;
    $('#mtitle').textContent = D.meeting.title;
    if (S.view === 'focus') { S.panelKeep = S.panel; S.panel = null; }
    initTimeline(); render();
    addEventListener('hashchange', () => { if (hashLock) return; readHash(); builtView = S.view === 'map' ? builtView : null; render(); });
    addEventListener('resize', () => { if (S.view === 'map' && $('#map')) { applyCam(); if (S.follow && isLive()) followLive(0); } });
    requestAnimationFrame((t) => { lastTick = t; loop(t); });
    document.fonts && document.fonts.ready.then(() => { if (S.view === 'map' && $('#map')) { renderMap(); if (S.follow && isLive()) followLive(0); } });
    window.__proto = { S, cam, get M() { return M; }, R, render, fitAll, focusOn, seek, goLive, setMode, select, followLive, camTo, setFollow };
  }
  init();
})();
