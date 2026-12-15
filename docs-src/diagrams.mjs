// One-off generator for the inline SVG diagrams (output is pasted statically into docs/*.html).
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const tw = (s) => [...String(s)].reduce((n, c) => n + (c.charCodeAt(0) > 0x2000 ? 13 : 7.1), 0);

function defs(p) {
  return `<defs><marker id="${p}-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="arrowhead" d="M0 0L10 5L0 10z"/></marker><marker id="${p}-b" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="arrowhead acc" d="M0 0L10 5L0 10z"/></marker></defs>`;
}
function wrap(p, w, h, title, desc, body) {
  return `<svg class="dg" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="${p}-t ${p}-d" xmlns="http://www.w3.org/2000/svg"><title id="${p}-t">${esc(title)}</title><desc id="${p}-d">${esc(desc)}</desc>${defs(p)}${body}</svg>`;
}
function lines(x, y, text, cls = '', anchor = 'middle', lh = 15) {
  return String(text).split('\n').map((t, i) => `<text x="${x}" y="${y + i * lh}" text-anchor="${anchor}"${cls ? ` class="${cls}"` : ''}>${esc(t)}</text>`).join('');
}
export function box(x, y, w, h, title, sub = '', cls = '') {
  const subLines = sub ? sub.split('\n') : [];
  const titleLines = title.split('\n');
  const total = titleLines.length * 16 + subLines.length * 14;
  let ty = y + h / 2 - total / 2 + 12;
  let out = `<rect class="box ${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>`;
  out += lines(x + w / 2, ty, title, 'ttl', 'middle', 16);
  ty += titleLines.length * 16;
  if (sub) out += lines(x + w / 2, ty, sub, 'sub', 'middle', 14);
  return out;
}
export function zone(x, y, w, h, label) {
  return `<rect class="zone" x="${x}" y="${y}" width="${w}" height="${h}" rx="12"/><text class="zone-label" x="${x + 12}" y="${y + 18}">${esc(label)}</text>`;
}
/** points: [[x,y],...]; label placed at given position or mid of first segment. */
export function arrow(p, points, label = '', o = {}) {
  const d = points.map((pt, i) => `${i ? 'L' : 'M'}${pt[0]} ${pt[1]}`).join('');
  const cls = `ln${o.dash ? ' dash' : ''}${o.acc ? ' acc' : ''}`;
  const m = o.acc ? `${p}-b` : `${p}-a`;
  let out = `<path class="${cls}" d="${d}" marker-end="url(#${m})"${o.both ? ` marker-start="url(#${m})"` : ''}/>`;
  if (label) {
    const [a, b] = [points[o.seg ?? 0], points[(o.seg ?? 0) + 1]];
    const lx = o.lx ?? (a[0] + b[0]) / 2, ly = o.ly ?? (a[1] + b[1]) / 2 - 6;
    const ls = label.split('\n');
    const w = Math.max(...ls.map(tw)) * 0.9 + 8;
    out += `<rect class="lbl-bg" x="${lx - w / 2}" y="${ly - 12}" width="${w}" height="${ls.length * 14 + 3}" rx="3"/>` + lines(lx, ly, label, 'sub', 'middle', 14);
  }
  return out;
}
export function svgDoc(p, w, h, title, desc, parts) { return wrap(p, w, h, title, desc, parts.join('')); }

/** Sequence diagram. steps: {f,t,text,dash,acc} | {note,at,span} | {frag,from,to(step index range handled by y)} | {gap} */
export function seq(p, title, desc, actors, steps, o = {}) {
  const colW = o.colW ?? 170, left = 20, top = 16, headH = 46;
  const W = left * 2 + colW * actors.length;
  const cx = (id) => left + colW * actors.findIndex((a) => a.id === id) + colW / 2;
  let y = top + headH + 26;
  let body = '';
  const frags = [];
  for (const s of steps) {
    if (s.gap) { y += s.gap; continue; }
    if (s.frag) { frags.push({ label: s.frag, y0: y - 18 }); y += 12; continue; }
    if (s.endfrag) { const f = frags.pop(); body = `<rect class="frag" x="${left + 4}" y="${f.y0}" width="${W - left * 2 - 8}" height="${y - f.y0 - 6}" rx="6"/><text class="frag-label" x="${left + 12}" y="${f.y0 + 15}">${esc(f.label)}</text>` + body; y += 10; continue; }
    if (s.note) {
      const ls = s.note.split('\n');
      const x1 = cx(s.at) , w = Math.max(...ls.map(tw)) + 20;
      const span = s.to ? cx(s.to) : x1;
      const mid = (x1 + span) / 2;
      const nx = Math.max(6, Math.min(W - w - 6, mid - w / 2));
      body += `<rect class="note" x="${nx}" y="${y - 14}" width="${w}" height="${ls.length * 15 + 10}" rx="4"/>` + lines(nx + w / 2, y + 2, s.note, 'sub', 'middle', 15);
      y += ls.length * 15 + 22;
      continue;
    }
    const ls = s.text.split('\n');
    const x1 = cx(s.f), x2 = cx(s.t);
    y += (ls.length - 1) * 14;
    if (s.f === s.t) {
      body += `<path class="ln${s.dash ? ' dash' : ''}" d="M${x1} ${y}h34v18h-30" marker-end="url(#${p}-a)"/>` + lines(x1 + 42, y + 4 - (ls.length - 1) * 7 + 6, s.text, 'sub', 'start', 14);
      y += 40;
    } else {
      const dir = x2 > x1 ? 1 : -1;
      body += `<path class="ln${s.dash ? ' dash' : ''}${s.acc ? ' acc' : ''}" d="M${x1} ${y}L${x2 - dir * 2} ${y}" marker-end="url(#${p}-${s.acc ? 'b' : 'a'})"/>`;
      const mid = (x1 + x2) / 2;
      const w = Math.max(...ls.map(tw)) * 0.92 + 6;
      body += `<rect class="lbl-bg" x="${mid - w / 2}" y="${y - 8 - ls.length * 14 + 2}" width="${w}" height="${ls.length * 14}"/>`;
      body += lines(mid, y - 7 - (ls.length - 1) * 14, s.text, 'sub', 'middle', 14);
      y += 34;
    }
  }
  const H = y + 10;
  let head = '';
  for (const a of actors) {
    const x = cx(a.id);
    head += `<line class="life" x1="${x}" y1="${top + headH}" x2="${x}" y2="${H - 8}"/>`;
    head += box(x - colW / 2 + 8, top, colW - 16, headH, a.label, a.sub ?? '', a.cls ?? '');
  }
  return wrap(p, W, H, title, desc, head + body);
}
