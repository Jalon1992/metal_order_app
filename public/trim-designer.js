/* Trim drawing designer
 * Draw a sheet-metal trim profile by clicking on a grid or typing leg lengths and bend angles.
 * Usage:
 *   TrimDesigner.open({ design, title, extraHtml, onSave: async ({ design, png, filename, root }) => {} })
 *   TrimDesigner.exportPng(design) -> Promise<dataURL>
 *   TrimDesigner.stretchOut(design) -> inches
 * A design is plain JSON: { v, title, notes, origin:{x,y}, dir0, segs:[{len, angle, dir}], hemStart, hemEnd, hemLen, paint }
 *   segs[i].angle / .dir describe the bend at the END of leg i (included angle in degrees, L = turn left / R = turn right).
 */
(function (global) {
  'use strict';
  const DEG = Math.PI / 180;
  const GRID_W = 30, GRID_H = 20;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const snap = (v, step) => Math.round(v / step) * step;
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);

  function parseIn(v) {
    const s = String(v == null ? '' : v).trim().replace(/["”″]|\s*in(ches)?\.?$/gi, '').trim();
    if (!s) return NaN;
    let t = 0;
    for (const p of s.split(/[\s-]+/)) {
      if (!p) continue;
      if (p.includes('/')) { const [a, b] = p.split('/').map(Number); if (!b || isNaN(a)) return NaN; t += a / b; }
      else { const n = Number(p); if (isNaN(n)) return NaN; t += n; }
    }
    return t;
  }
  function fmtIn(n, quote = true) {
    n = Number(n);
    if (!isFinite(n)) return '';
    const s = Math.round(n * 16), w = Math.floor(s / 16), f = s % 16;
    let out = String(w);
    if (f) { const g = gcd(f, 16); out = (w ? w + '-' : '') + `${f / g}/${16 / g}`; }
    return out + (quote ? '"' : '');
  }

  function defaultDesign(title) {
    return { v: 1, title: title || '', notes: '', origin: { x: 6, y: 13 }, dir0: 0, segs: [], hemStart: 'none', hemEnd: 'none', hemLen: 0.5, paint: 'L' };
  }
  function normalize(d) {
    const n = Object.assign(defaultDesign(), d || {});
    n.origin = Object.assign({ x: 6, y: 13 }, n.origin || {});
    n.segs = (n.segs || []).map((s) => ({ len: Number(s.len) || 0, angle: s.angle == null ? 90 : Number(s.angle), dir: s.dir === 'R' ? 'R' : 'L' }));
    return n;
  }

  const unit = (deg) => ({ x: Math.cos(deg * DEG), y: -Math.sin(deg * DEG) });
  const add = (p, v, k = 1) => ({ x: p.x + v.x * k, y: p.y + v.y * k });
  const leftOf = (u) => ({ x: u.y, y: -u.x });   // rotate 90° counter-clockwise on screen (y down)
  const rightOf = (u) => ({ x: -u.y, y: u.x });

  function geometry(d) {
    const pts = [{ x: d.origin.x, y: d.origin.y }]; const dirs = [];
    let ang = d.dir0;
    d.segs.forEach((s, i) => {
      if (i > 0) {
        const prev = d.segs[i - 1];
        const a = Math.max(0, Math.min(180, Number(prev.angle)));
        ang += (180 - a) * (prev.dir === 'R' ? -1 : 1);
      }
      dirs.push(ang);
      pts.push(add(pts[pts.length - 1], unit(ang), s.len));
    });
    return { pts, dirs };
  }

  // Rebuild legs and bends from a list of points (used when a point is dragged)
  function fromPoints(d, pts) {
    const segs = []; let prevAbs = null; let dir0 = d.dir0;
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i].x - pts[i - 1].x, dy = pts[i].y - pts[i - 1].y;
      const abs = Math.atan2(-dy, dx) / DEG;
      if (i === 1) dir0 = abs;
      else {
        let turn = abs - prevAbs;
        while (turn > 180) turn -= 360; while (turn <= -180) turn += 360;
        segs[i - 2].angle = Math.round((180 - Math.abs(turn)) * 10) / 10;
        segs[i - 2].dir = turn >= 0 ? 'L' : 'R';
      }
      segs.push({ len: Math.round(Math.hypot(dx, dy) * 16) / 16, angle: 90, dir: 'L' });
      prevAbs = abs;
    }
    if (segs.length && d.segs.length) { const last = d.segs[d.segs.length - 1]; segs[segs.length - 1].angle = last.angle; segs[segs.length - 1].dir = last.dir; }
    d.origin = { x: pts[0].x, y: pts[0].y }; d.dir0 = Math.round(dir0 * 100) / 100; d.segs = segs;
  }

  function stretchOut(d) {
    d = normalize(d);
    const hems = (d.hemStart !== 'none' ? 1 : 0) + (d.hemEnd !== 'none' ? 1 : 0);
    return d.segs.reduce((a, s) => a + (Number(s.len) || 0), 0) + hems * (Number(d.hemLen) || 0);
  }

  // SVG markup (inch coordinates) for a design. k scales text and offsets.
  function shapeMarkup(d, k, opts = {}) {
    const { pts, dirs } = geometry(d);
    const out = [];
    const stroke = 0.09 * k;
    const font = 0.62 * k;
    const ink = opts.ink || '#111';
    if (pts.length > 1) {
      out.push(`<polyline points="${pts.map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(' ')}" fill="none" stroke="${ink}" stroke-width="${stroke}" stroke-linejoin="round" stroke-linecap="round"/>`);
      // The hem folds toward the back (the side opposite the color), judged against the direction of travel
      const backOf = (uTravel) => (d.paint === 'L' ? rightOf(uTravel) : leftOf(uTravel));
      // Hems are drawn in their own color, a little larger than scale so they're easy to see, and labeled
      const HEM = opts.hemInk || '#d9480f';
      const hem = (P, uInto, kind, n) => {
        if (kind === 'none') return;
        const hemLen = Number(d.hemLen) || 0.5;
        const gap = (kind === 'closed' ? 0.28 : 0.7) * k;
        const drawLen = Math.max(hemLen, 1.1 * k);
        const Q = add(P, n, gap);
        const out1 = add(P, uInto, -gap * 0.9), out2 = add(Q, uInto, -gap * 0.9);
        const E = add(Q, uInto, drawLen);
        out.push(`<path d="M${P.x},${P.y} C${out1.x},${out1.y} ${out2.x},${out2.y} ${Q.x},${Q.y} L${E.x},${E.y}" fill="none" stroke="${HEM}" stroke-width="${stroke * 1.25}" stroke-linecap="round" stroke-linejoin="round"/>`);
        // label just outside the fold, with a short leader line to the hem
        const mid = add(add(P, n, gap / 2), uInto, -gap * 0.7);
        const lab = add(add(P, n, gap + 1.5 * k), uInto, -1.4 * k);
        const text = `${kind === 'closed' ? 'Closed' : 'Open'} hem ${fmtIn(hemLen)}`;
        out.push(`<line x1="${mid.x}" y1="${mid.y}" x2="${lab.x}" y2="${lab.y}" stroke="${HEM}" stroke-width="${stroke * 0.5}" stroke-dasharray="${0.15 * k} ${0.1 * k}"/>`);
        const tw = text.length * font * 0.5;
        out.push(`<rect x="${lab.x - tw / 2 - 0.15 * k}" y="${lab.y - font * 0.62}" width="${tw + 0.3 * k}" height="${font * 1.24}" rx="${0.15 * k}" fill="#fff" fill-opacity=".9" stroke="${HEM}" stroke-width="${stroke * 0.4}"/>`);
        out.push(`<text x="${lab.x}" y="${lab.y}" font-size="${font * 0.85}" font-weight="bold" text-anchor="middle" dominant-baseline="middle" font-family="Arial, Helvetica, sans-serif" fill="${HEM}">${esc(text)}</text>`);
        boxes.push({ x0: lab.x - tw / 2 - 0.25 * k, x1: lab.x + tw / 2 + 0.25 * k, y0: lab.y - font * 0.72, y1: lab.y + font * 0.72 });
        segsXY.push([P, E], [Q, E], [mid, lab]);
      };
      // ---- Labels. Every label gets a box; a label only goes where its box is clear of the lines
      // and of every label already placed, so measurements never run together.
      const boxes = [];
      const segsXY = []; for (let i = 0; i < pts.length - 1; i++) segsXY.push([pts[i], pts[i + 1]]);
      const textBox = (c, text, fs) => { const w = String(text).length * fs * 0.56 + 0.1 * k, h = fs * 1.15; return { x0: c.x - w / 2, x1: c.x + w / 2, y0: c.y - h / 2, y1: c.y + h / 2 }; };
      const boxHit = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
      // does segment P-Q pass through box b (grown by pad)? Liang–Barsky clip
      const segHit = (P, Q, b, pad) => {
        const x0 = b.x0 - pad, x1 = b.x1 + pad, y0 = b.y0 - pad, y1 = b.y1 + pad, dx = Q.x - P.x, dy = Q.y - P.y;
        let t0 = 0, t1 = 1;
        for (const [p, q] of [[-dx, P.x - x0], [dx, x1 - P.x], [-dy, P.y - y0], [dy, y1 - P.y]]) {
          if (Math.abs(p) < 1e-9) { if (q < 0) return false; continue; }
          const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
        }
        return true;
      };
      const grow = (b, m) => ({ x0: b.x0 - m, x1: b.x1 + m, y0: b.y0 - m, y1: b.y1 + m });
      // m = extra room wanted around other labels; lines only need to be cleared
      const clash = (b, m = 0) => boxes.reduce((a, o) => a + boxHit(grow(b, m), o), 0) + segsXY.reduce((a, [P, Q]) => a + (segHit(P, Q, b, stroke) ? 1 : 0), 0);
      // try spots in order of preference; take the first clear one, else the least crowded
      // a leader line from the bend or leg out to a label must not cross other labels either
      const leaderEnd = (from, b) => { const c = { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }, dx = c.x - from.x, dy = c.y - from.y;
        const s = Math.min(Math.abs(dx) > 1e-6 ? ((b.x1 - b.x0) / 2) / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-6 ? ((b.y1 - b.y0) / 2) / Math.abs(dy) : Infinity, 1);
        return { x: c.x - dx * s, y: c.y - dy * s }; };
      const leaderClash = (from, b) => { const e = leaderEnd(from, b); return boxes.reduce((a, o) => a + (segHit(from, e, o, 0) ? 1 : 0), 0); };
      // try spots in order of preference: first looking for one with breathing room, then one that's merely clear,
      // and failing both the least crowded
      const place = (cands, text, fs) => {
        let best = null;
        for (const m of [0.25 * k, 0]) {
          for (const c of cands) {
            const b = textBox(c.p, text, fs), s = clash(b, m) + (c.far ? leaderClash(c.from, b) : 0);
            if (s === 0) { boxes.push(b); if (c.far) segsXY.push([c.from, leaderEnd(c.from, b)]); return { ...c, b }; }
            if (m === 0 && (!best || s < best.s)) best = { ...c, b, s };
          }
        }
        boxes.push(best.b); if (best.far) segsXY.push([best.from, leaderEnd(best.from, best.b)]); return best;
      };
      const extent = (n, text, fs) => { const b = textBox({ x: 0, y: 0 }, text, fs); return Math.abs(n.x) * (b.x1 - b.x0) / 2 + Math.abs(n.y) * (b.y1 - b.y0) / 2; };
      const label = (p, text, fs, fill, weight) => `<text x="${p.x.toFixed(3)}" y="${p.y.toFixed(3)}" font-size="${fs}"${weight ? ` font-weight="${weight}"` : ''} text-anchor="middle" dominant-baseline="middle" font-family="Arial, Helvetica, sans-serif" fill="${fill}">${esc(text)}</text>`;
      const leader = (from, b, color) => { const e = leaderEnd(from, b);
        return `<line x1="${from.x}" y1="${from.y}" x2="${e.x}" y2="${e.y}" stroke="${color}" stroke-width="${stroke * 0.35}" stroke-opacity=".6"/>`; };

      // hems first: they're fixed in place, so later labels steer around them
      const uStart = unit(dirs[0]);
      hem(pts[0], uStart, d.hemStart, backOf(uStart));
      const uEnd = unit(dirs[dirs.length - 1]);
      hem(pts[pts.length - 1], { x: -uEnd.x, y: -uEnd.y }, d.hemEnd, backOf(uEnd));

      // color side arrow on the longest leg
      let li = 0; d.segs.forEach((s, i) => { if (s.len > d.segs[li].len) li = i; });
      {
        const u = unit(dirs[li]);
        const n = d.paint === 'L' ? leftOf(u) : rightOf(u);
        const mid = add(pts[li], u, d.segs[li].len / 2);
        const a0 = add(mid, n, 2.1 * k), a1 = add(mid, n, 0.3 * k);
        out.push(`<line x1="${a0.x}" y1="${a0.y}" x2="${a1.x}" y2="${a1.y}" stroke="#c0392b" stroke-width="${stroke * 0.8}" marker-end="url(#td-arrow)"/>`);
        segsXY.push([a0, a1]);
        const fs = font * 0.85, t = add(mid, n, 2.1 * k + extent(n, 'Color side', fs) + 0.1 * k);
        boxes.push(textBox(t, 'Color side', fs));
        out.push(label(t, 'Color side', fs, '#c0392b'));
      }

      // leg lengths: on the side away from the color arrow if there's room, otherwise the other side,
      // sliding along the leg or stepping further out (with a thin leader line) until nothing overlaps
      d.segs.forEach((s, i) => {
        if (opts.selected === i) out.push(`<line x1="${pts[i].x}" y1="${pts[i].y}" x2="${pts[i + 1].x}" y2="${pts[i + 1].y}" stroke="${opts.accent || '#2c6aa3'}" stroke-width="${stroke * 2.6}" stroke-opacity=".35" stroke-linecap="round"/>`);
        const text = fmtIn(s.len), u = unit(dirs[i]), pref = d.paint === 'L' ? rightOf(u) : leftOf(u);
        const cands = [];
        for (const step of [0, 1, 2, 3.2]) for (const n of [pref, { x: -pref.x, y: -pref.y }]) for (const t of [0.5, 0.3, 0.7, 0.15, 0.85]) {
          const along = add(pts[i], u, s.len * t);
          cands.push({ p: add(along, n, extent(n, text, font) + (0.22 + step * 0.7) * k), from: along, far: step > 0 || t !== 0.5 });
        }
        const c = place(cands, text, font);
        if (c.far) out.push(leader(c.from, c.b, ink));
        out.push(label(c.p, text, font, ink));
      });

      // bend angles: inside the bend when it's clear, otherwise just outside it
      for (let i = 1; i < pts.length - 1; i++) {
        const a = Math.round(Number(d.segs[i - 1].angle));
        if (a >= 179) continue;
        const uin = unit(dirs[i - 1]), uout = unit(dirs[i]);
        let b = { x: -uin.x + uout.x, y: -uin.y + uout.y };
        let L = Math.hypot(b.x, b.y);
        if (L < 1e-3) { b = d.segs[i - 1].dir === 'R' ? rightOf(uin) : leftOf(uin); L = 1; }
        b = { x: b.x / L, y: b.y / L };
        const text = `${a}°`, fs = font * 0.9, ec = extent(b, text, fs), cands = [];
        for (const r of [0.45, 0.8, 1.2]) for (const dir of [b, { x: -b.x, y: -b.y }]) cands.push({ p: add(pts[i], dir, ec + r * k), from: pts[i], far: r > 0.8 });
        // and off to either side of the bisector
        const sb = { x: -b.y, y: b.x };
        for (const r of [0.6, 1.2]) for (const sgn of [1, -1]) { const dir = { x: b.x + sb.x * sgn, y: b.y + sb.y * sgn }, l = Math.hypot(dir.x, dir.y); const dn = { x: dir.x / l, y: dir.y / l }; cands.push({ p: add(pts[i], dn, extent(dn, text, fs) + r * k), from: pts[i], far: true }); }
        const c = place(cands, text, fs);
        const color = opts.angleInk || '#1f4e79';
        if (c.far) out.push(leader(c.from, c.b, color));
        out.push(label(c.p, text, fs, color));
      }
    }
    if (opts.editable && pts.length > 1) {
      for (let i = 0; i < pts.length - 1; i++) out.push(`<line data-s="${i}" class="td-leg" x1="${pts[i].x}" y1="${pts[i].y}" x2="${pts[i + 1].x}" y2="${pts[i + 1].y}" stroke="transparent" stroke-width="${0.7 * k}"/>`);
    }
    if (opts.vertices) pts.forEach((p, i) => {
      const on = opts.active === i;
      out.push(`<circle cx="${p.x}" cy="${p.y}" r="${(on ? 0.22 : 0.15) * k}" fill="${opts.accent || '#2c6aa3'}" stroke="#fff" stroke-width="${0.04 * k}"/>`);
      if (opts.editable) out.push(`<circle data-v="${i}" class="td-handle" cx="${p.x}" cy="${p.y}" r="${0.55 * k}" fill="transparent"/>`);
    });
    return out.join('');
  }
  const arrowDefs = (k) => `<defs><marker id="td-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="${5}" markerHeight="${5}" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#c0392b"/></marker></defs>`;

  function bounds(d) {
    const { pts } = geometry(d);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach((p) => { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); });
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
  }

  function exportSvg(design) {
    const d = normalize(design);
    const B = bounds(d);
    const size = Math.max(B.w, B.h, 6);
    const k = size / 16;
    const hasHem = d.hemStart !== 'none' || d.hemEnd !== 'none';
    const m = (hasHem ? 4.4 : 3.4) * k, head = 3.6 * k;
    let vx = B.x0 - m, vy = B.y0 - m - head, vw = B.w + 2 * m, vh = B.h + 2 * m + head;
    if (vw < vh * 1.3) { const nw = vh * 1.3; vx -= (nw - vw) / 2; vw = nw; }
    const W = 1400, H = Math.round(W * vh / vw);
    const tx = vx + 0.6 * k, ty = vy + 1.2 * k;
    const sub = [`Stretch-out: ${fmtIn(stretchOut(d))}`, d.hemStart !== 'none' || d.hemEnd !== 'none' ? `Hem: ${fmtIn(d.hemLen)}` : '', d.notes].filter(Boolean).join('   ·   ');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${vx} ${vy} ${vw} ${vh}">${arrowDefs(k)}
      <rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#ffffff"/>
      <text x="${tx}" y="${ty}" font-size="${0.95 * k}" font-weight="bold" font-family="Arial, Helvetica, sans-serif" fill="#111">${esc(d.title || 'Trim')}</text>
      <text x="${tx}" y="${ty + 1.15 * k}" font-size="${0.6 * k}" font-family="Arial, Helvetica, sans-serif" fill="#555">${esc(sub)}</text>
      ${shapeMarkup(d, k)}</svg>`;
  }

  function exportPng(design) {
    const svg = exportSvg(design);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.width || 1400; c.height = img.height || 900;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        try { resolve(c.toDataURL('image/png')); } catch (e) { reject(e); }
      };
      img.onerror = () => reject(new Error('Could not render the drawing'));
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }

  /* ---------------- Editor modal ---------------- */
  const CSS = `
.td-overlay{position:fixed;inset:0;background:rgba(10,16,24,.55);z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(12px,env(safe-area-inset-top,0px)) max(12px,env(safe-area-inset-right,0px)) max(12px,env(safe-area-inset-bottom,0px)) max(12px,env(safe-area-inset-left,0px))}
.td-modal{background:var(--surface,#fff);color:var(--ink,#1d2733);border-radius:10px;width:min(1180px,100%);max-height:100%;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.35);overflow:hidden;font:14px/1.45 var(--font,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif)}
.td-head{display:flex;gap:12px;align-items:center;padding:14px 18px;border-bottom:1px solid var(--line,#dde2e8);flex-wrap:wrap}
.td-head h2{margin:0;font-size:17px;flex:1;min-width:160px}
.td-body{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:0;min-height:0;flex:1;overflow:auto}
.td-canvas-wrap{padding:12px;border-right:1px solid var(--line,#dde2e8);min-width:0;display:flex;flex-direction:column;gap:8px}
.td-tools{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.td-svg{width:100%;aspect-ratio:3/2;background:#fff;border:1px solid var(--line,#dde2e8);border-radius:8px;touch-action:none;cursor:crosshair;display:block}
.td-svg.idle{cursor:default}
.td-svg .td-handle{cursor:grab}.td-svg .td-leg{cursor:copy}.td-svg.dragging,.td-svg.dragging *{cursor:grabbing}
.td-side{padding:12px 16px;display:flex;flex-direction:column;gap:12px;min-width:0}
.td-side label{display:block;font-weight:600;font-size:12.5px;margin-bottom:3px}
.td-side input[type=text],.td-side select{width:100%;padding:6px 8px;border:1px solid var(--line-strong,#c3cbd4);border-radius:6px;font:inherit;background:var(--surface,#fff);color:var(--ink,#1d2733)}
.td-table{width:100%;border-collapse:collapse;font-size:13px}
.td-table th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted,#5f6c7b);text-align:left;padding:4px;border-bottom:1px solid var(--line,#dde2e8)}
.td-table td{padding:3px 4px;border-bottom:1px solid var(--line,#dde2e8);vertical-align:middle}
.td-table input{width:100%;padding:4px 6px;border:1px solid var(--line-strong,#c3cbd4);border-radius:5px;font:inherit;background:var(--surface,#fff);color:var(--ink,#1d2733)}
.td-table select{padding:4px;border:1px solid var(--line-strong,#c3cbd4);border-radius:5px;font:inherit;background:var(--surface,#fff);color:var(--ink,#1d2733)}
.td-table tr.sel td{background:var(--accent-soft,#e5edf6)}
.td-btn{display:inline-flex;align-items:center;gap:5px;padding:6px 11px;border-radius:6px;border:1px solid var(--line-strong,#c3cbd4);background:var(--surface,#fff);color:var(--ink,#1d2733);font:inherit;font-weight:600;font-size:13px;cursor:pointer;white-space:nowrap}
.td-btn:hover{background:var(--surface-2,#f3f5f7)}
.td-btn.on{background:var(--accent,#1f4e79);border-color:var(--accent,#1f4e79);color:var(--accent-ink,#fff)}
.td-btn.primary{background:var(--accent,#1f4e79);border-color:var(--accent,#1f4e79);color:var(--accent-ink,#fff)}
.td-btn[disabled]{opacity:.5;cursor:not-allowed}
.td-x{background:none;border:0;color:var(--muted,#5f6c7b);cursor:pointer;font-size:15px;padding:2px 6px}
.td-hint{font-size:12.5px;color:var(--muted,#5f6c7b)}
.td-total{font-weight:700;font-size:15px}
.td-foot{display:flex;gap:10px;align-items:center;justify-content:flex-end;padding:12px 18px;border-top:1px solid var(--line,#dde2e8);flex-wrap:wrap}
.td-err{color:var(--bad,#b42318);font-size:13px;flex:1;min-width:150px}
.td-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
@media (max-width:860px){.td-body{grid-template-columns:minmax(0,1fr)}.td-canvas-wrap{border-right:0;border-bottom:1px solid var(--line,#dde2e8)}}`;

  function injectCss() {
    if (document.getElementById('td-css')) return;
    const s = document.createElement('style'); s.id = 'td-css'; s.textContent = CSS; document.head.appendChild(s);
  }

  function open(opts = {}) {
    injectCss();
    let d = normalize(opts.design || defaultDesign(opts.title));
    if (!d.title && opts.title) d.title = opts.title;
    let drawing = d.segs.length === 0; // start in draw mode for a new design
    let anchorSet = d.segs.length > 0;
    let hover = null; let selected = null; let drag = null; let lastPress = null;
    const history = [];
    const pushHistory = () => { history.push(JSON.stringify({ d, anchorSet })); if (history.length > 60) history.shift(); };

    const root = document.createElement('div');
    root.className = 'td-overlay';
    root.innerHTML = `<div class="td-modal" role="dialog" aria-modal="true" aria-label="Trim drawing designer">
      <div class="td-head"><h2>Trim drawing designer</h2>
        <span class="td-hint">Click to place points · drag any point to adjust · angles snap to 5° and lengths to 1/8"</span></div>
      <div class="td-body">
        <div class="td-canvas-wrap">
          <div class="td-tools">
            <button type="button" class="td-btn" data-a="draw">✎ Draw</button>
            <button type="button" class="td-btn" data-a="undo">↶ Undo</button>
            <button type="button" class="td-btn" data-a="rotl">⟲ Rotate</button>
            <button type="button" class="td-btn" data-a="rotr">⟳ Rotate</button>
            <button type="button" class="td-btn" data-a="flip">⇋ Mirror</button>
            <button type="button" class="td-btn" data-a="paint">Flip color side</button>
            <button type="button" class="td-btn" data-a="clear">Clear</button>
          </div>
          <svg class="td-svg" xmlns="http://www.w3.org/2000/svg"></svg>
          <div class="td-hint td-status"></div>
        </div>
        <div class="td-side">
          <div><label for="td-title">Trim name</label><input type="text" id="td-title" placeholder="e.g. Special Studio Trim"></div>
          <div><label for="td-notes">Notes on the drawing</label><input type="text" id="td-notes" placeholder="e.g. 29ga, paint side out"></div>
          <div>
            <label>Legs &amp; bends</label>
            <table class="td-table"><thead><tr><th>#</th><th style="width:76px">Length</th><th>Then bend</th><th></th></tr></thead><tbody></tbody></table>
            <div style="margin-top:6px"><button type="button" class="td-btn" data-a="addseg">+ Add leg</button></div>
            <div class="td-hint" style="margin-top:6px">Bend angle is the inside angle between legs (90° = square). L / R is the turn direction.</div>
          </div>
          <div class="td-row">
            <div><label for="td-hs">Start edge</label><select id="td-hs"><option value="none">Plain</option><option value="closed">Closed hem</option><option value="open">Open hem</option></select></div>
            <div><label for="td-he">End edge</label><select id="td-he"><option value="none">Plain</option><option value="closed">Closed hem</option><option value="open">Open hem</option></select></div>
          </div>
          <div class="td-row"><div><label for="td-hl">Hem length</label><input type="text" id="td-hl"></div>
            <div><label>Stretch-out</label><div class="td-total td-girth"></div></div></div>
          ${opts.extraHtml || ''}
        </div>
      </div>
      <div class="td-foot"><span class="td-err"></span>
        <button type="button" class="td-btn" data-a="cancel">Cancel</button>
        <button type="button" class="td-btn primary" data-a="save">Save drawing</button></div>
    </div>`;
    document.body.appendChild(root);
    const $ = (sel) => root.querySelector(sel);
    const svg = $('.td-svg');
    const tbody = $('.td-table tbody');
    $('#td-title').value = d.title || '';
    $('#td-notes').value = d.notes || '';
    $('#td-hs').value = d.hemStart; $('#td-he').value = d.hemEnd; $('#td-hl').value = fmtIn(d.hemLen, false);

    function view() {
      const B = d.segs.length ? bounds(d) : { x0: d.origin.x, y0: d.origin.y, x1: d.origin.x, y1: d.origin.y };
      let x0 = Math.min(0, B.x0 - 4), y0 = Math.min(0, B.y0 - 4), x1 = Math.max(GRID_W, B.x1 + 4), y1 = Math.max(GRID_H, B.y1 + 4);
      let w = x1 - x0, h = y1 - y0;
      if (w / h > 1.5) { const nh = w / 1.5; y0 -= (nh - h) / 2; h = nh; } else { const nw = h * 1.5; x0 -= (nw - w) / 2; w = nw; }
      return { x0, y0, w, h, k: Math.max(w, h) / 30 };
    }
    let V = view();

    function draw() {
      if (!drawing && !drag) V = view();
      const { x0, y0, w, h, k } = V;
      const grid = [];
      for (let x = Math.ceil(x0); x <= x0 + w; x++) grid.push(`<line x1="${x}" y1="${y0}" x2="${x}" y2="${y0 + h}" stroke="${x % 6 === 0 ? '#d7dde4' : '#eef1f4'}" stroke-width="${0.03 * k}"/>`);
      for (let y = Math.ceil(y0); y <= y0 + h; y++) grid.push(`<line x1="${x0}" y1="${y}" x2="${x0 + w}" y2="${y}" stroke="${y % 6 === 0 ? '#d7dde4' : '#eef1f4'}" stroke-width="${0.03 * k}"/>`);
      let ghost = '';
      if (drawing && hover) {
        const { pts } = geometry(d);
        const E = anchorSet ? pts[pts.length - 1] : null;
        if (E) {
          const g = proposal(hover);
          if (g) {
            ghost = `<line x1="${E.x}" y1="${E.y}" x2="${g.end.x}" y2="${g.end.y}" stroke="#2c6aa3" stroke-width="${0.07 * k}" stroke-dasharray="${0.25 * k} ${0.18 * k}"/>` +
              `<text x="${g.end.x + 0.4 * k}" y="${g.end.y - 0.4 * k}" font-size="${0.55 * k}" font-family="Arial, sans-serif" fill="#2c6aa3">${esc(fmtIn(g.len))}${g.angle != null ? ' · ' + g.angle + '°' : ''}</text>`;
          }
        } else {
          const p = { x: snap(hover.x, 0.25), y: snap(hover.y, 0.25) };
          ghost = `<circle cx="${p.x}" cy="${p.y}" r="${0.15 * k}" fill="#2c6aa3" fill-opacity=".5"/>`;
        }
      }
      svg.setAttribute('viewBox', `${x0} ${y0} ${w} ${h}`);
      svg.classList.toggle('idle', !drawing);
      svg.innerHTML = arrowDefs(k) + grid.join('') + (anchorSet && !d.segs.length ? `<circle cx="${d.origin.x}" cy="${d.origin.y}" r="${0.15 * k}" fill="#2c6aa3"/>` : '') +
        shapeMarkup(d, k, { vertices: true, selected, editable: !drawing, active: drag ? drag.i : null }) + ghost;
      $('.td-girth').textContent = fmtIn(stretchOut(d));
      $('[data-a=draw]').classList.toggle('on', drawing);
      $('.td-status').textContent = drawing
        ? (anchorSet ? 'Click to add the next bend point. Press Esc or click ✎ Draw to stop.' : 'Click where the trim starts.')
        : (d.segs.length ? 'Drag any point to move it · drag a leg to add a bend there · double-click a point to remove it · ✎ Draw adds legs at the end.' : 'Click ✎ Draw, then click on the grid to start.');
    }

    function rowsHtml() {
      tbody.innerHTML = d.segs.map((s, i) => `<tr data-i="${i}" class="${selected === i ? 'sel' : ''}"><td>${i + 1}</td>
        <td><input type="text" data-f="len" value="${esc(fmtIn(s.len, false))}" aria-label="Leg ${i + 1} length in inches"></td>
        <td>${i < d.segs.length - 1 ? `<span style="display:inline-flex;gap:4px;align-items:center"><input type="text" data-f="angle" value="${esc(s.angle)}" style="width:52px" aria-label="Bend ${i + 1} angle">°<select data-f="dir" aria-label="Bend ${i + 1} direction"><option value="L"${s.dir === 'L' ? ' selected' : ''}>L</option><option value="R"${s.dir === 'R' ? ' selected' : ''}>R</option></select></span>` : '<span class="td-hint">end</span>'}</td>
        <td><button type="button" class="td-x" data-del="${i}" aria-label="Remove leg ${i + 1}">✕</button></td></tr>`).join('') ||
        '<tr><td colspan="4" class="td-hint" style="padding:8px 4px">No legs yet. Draw on the grid or add a leg.</td></tr>';
    }

    function toSvgPoint(ev) {
      const pt = svg.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
      const m = svg.getScreenCTM(); if (!m) return null;
      const p = pt.matrixTransform(m.inverse()); return { x: p.x, y: p.y };
    }
    function proposal(c) {
      const { pts, dirs } = geometry(d);
      const E = pts[pts.length - 1];
      const dx = c.x - E.x, dy = c.y - E.y;
      const dist = Math.hypot(dx, dy);
      const len = Math.max(0.25, snap(dist, 0.125));
      if (dist < 0.15) return null;
      const abs = snap(Math.atan2(-dy, dx) / DEG, 5);
      let angle = null, dir = 'L';
      if (dirs.length) {
        let turn = abs - dirs[dirs.length - 1];
        while (turn > 180) turn -= 360; while (turn <= -180) turn += 360;
        angle = Math.round(180 - Math.abs(turn)); dir = turn >= 0 ? 'L' : 'R';
      }
      return { abs, len, angle, dir, end: add(E, unit(abs), len) };
    }

    // Move point i to c, snapping the leg it hangs from (previous point; next point for the start) to 5° / 1/8"
    function movePoint(i, c) {
      const { pts } = geometry(d);
      const anchor = i > 0 ? pts[i - 1] : pts[1];
      const dx = c.x - anchor.x, dy = c.y - anchor.y;
      const len = Math.max(0.25, snap(Math.hypot(dx, dy), 0.125));
      const abs = snap(Math.atan2(-dy, dx) / DEG, 5);
      pts[i] = add(anchor, unit(abs), len);
      fromPoints(d, pts);
    }
    svg.addEventListener('pointerdown', (ev) => {
      if (drawing) return;
      const h = ev.target.closest('[data-v],[data-s]'); if (!h) return;
      const c = toSvgPoint(ev); if (!c) return;
      ev.preventDefault();
      // Two quick presses on the same point remove it (the neighbours join up)
      if (h.dataset.v != null) {
        const vi = Number(h.dataset.v), now = Date.now();
        if (lastPress && lastPress.i === vi && now - lastPress.t < 400) {
          lastPress = null;
          const { pts } = geometry(d);
          if (pts.length > 2) { pushHistory(); pts.splice(vi, 1); fromPoints(d, pts); rowsHtml(); draw(); }
          return;
        }
        lastPress = { i: vi, t: now };
      } else lastPress = null;
      pushHistory();
      let i;
      if (h.dataset.v != null) i = Number(h.dataset.v);
      else {
        // grab a leg: add a bend point where it was grabbed, then drag it
        const s = Number(h.dataset.s); const { pts } = geometry(d);
        const A = pts[s], B = pts[s + 1]; const L2 = (B.x - A.x) ** 2 + (B.y - A.y) ** 2 || 1;
        const t = Math.min(0.9, Math.max(0.1, ((c.x - A.x) * (B.x - A.x) + (c.y - A.y) * (B.y - A.y)) / L2));
        pts.splice(s + 1, 0, { x: A.x + (B.x - A.x) * t, y: A.y + (B.y - A.y) * t });
        fromPoints(d, pts);  // the new point starts as a straight (180°) bend
        i = s + 1;
      }
      drag = { i, id: ev.pointerId, moved: false };
      try { svg.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      svg.classList.add('dragging');
      draw();
    });
    svg.addEventListener('pointerup', (ev) => {
      if (!drag) return;
      try { svg.releasePointerCapture(drag.id); } catch (e) { /* ignore */ }
      // a click without a drag changes nothing (and leaves no undo step)
      if (!drag.moved && history.length) d = JSON.parse(history.pop()).d;
      drag = null; svg.classList.remove('dragging'); rowsHtml(); draw();
    });
    svg.addEventListener('pointermove', (ev) => {
      if (drag) { const c = toSvgPoint(ev); if (!c) return; drag.moved = true; lastPress = null; movePoint(drag.i, c); draw(); return; }
      if (!drawing) return; hover = toSvgPoint(ev); draw();
    });
    svg.addEventListener('pointerleave', () => { hover = null; draw(); });
    svg.addEventListener('click', (ev) => {
      if (!drawing) return;
      const c = toSvgPoint(ev); if (!c) return;
      if (!anchorSet) { pushHistory(); d.origin = { x: snap(c.x, 0.25), y: snap(c.y, 0.25) }; anchorSet = true; draw(); return; }
      const g = proposal(c); if (!g) return;
      pushHistory();
      if (!d.segs.length) d.dir0 = g.abs;
      else { const last = d.segs[d.segs.length - 1]; last.angle = g.angle; last.dir = g.dir; }
      d.segs.push({ len: g.len, angle: 90, dir: 'L' });
      const nv = view(); if (nv.w > V.w + 0.01 || nv.h > V.h + 0.01) V = nv;
      rowsHtml(); draw();
    });
    svg.addEventListener('dblclick', (ev) => {
      ev.preventDefault();
      if (!drawing) return; // point removal is handled in pointerdown
      drawing = false; hover = null; draw();
    });

    tbody.addEventListener('input', (ev) => {
      const tr = ev.target.closest('tr[data-i]'); if (!tr) return;
      const i = Number(tr.dataset.i), f = ev.target.dataset.f;
      if (f === 'len') { const v = parseIn(ev.target.value); ev.target.style.borderColor = isFinite(v) && v > 0 ? '' : 'var(--bad,#b42318)'; if (isFinite(v) && v > 0) d.segs[i].len = v; }
      if (f === 'angle') { const v = Number(ev.target.value); ev.target.style.borderColor = v >= 0 && v <= 180 ? '' : 'var(--bad,#b42318)'; if (v >= 0 && v <= 180) d.segs[i].angle = v; }
      if (f === 'dir') d.segs[i].dir = ev.target.value;
      draw();
    });
    tbody.addEventListener('change', (ev) => { if (ev.target.dataset.f === 'dir') { d.segs[Number(ev.target.closest('tr').dataset.i)].dir = ev.target.value; draw(); } });
    tbody.addEventListener('focusin', (ev) => { const tr = ev.target.closest('tr[data-i]'); if (!tr) return; selected = Number(tr.dataset.i); tbody.querySelectorAll('tr').forEach((r) => r.classList.toggle('sel', r === tr)); draw(); });
    tbody.addEventListener('focusout', () => { selected = null; draw(); });
    tbody.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-del]'); if (!b) return;
      pushHistory(); d.segs.splice(Number(b.dataset.del), 1); selected = null;
      if (!d.segs.length) anchorSet = false;
      rowsHtml(); draw();
    });
    $('#td-hs').onchange = (e) => { d.hemStart = e.target.value; draw(); };
    $('#td-he').onchange = (e) => { d.hemEnd = e.target.value; draw(); };
    $('#td-hl').oninput = (e) => { const v = parseIn(e.target.value); if (isFinite(v) && v > 0) { d.hemLen = v; draw(); } };

    const close = () => { document.removeEventListener('keydown', onKey); root.remove(); };
    const onKey = (e) => {
      if (e.key === 'Escape') { if (drawing && d.segs.length) { drawing = false; hover = null; draw(); } else if (!drawing) { /* keep open; use Cancel */ } }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); act('undo'); }
    };
    document.addEventListener('keydown', onKey);

    function act(a) {
      if (a === 'draw') { drawing = !drawing; hover = null; if (drawing && d.segs.length) anchorSet = true; V = view(); }
      if (a === 'undo') {
        if (history.length) { const h = JSON.parse(history.pop()); d = h.d; anchorSet = h.anchorSet; }
        rowsHtml();
      }
      if (a === 'rotl' || a === 'rotr') { pushHistory(); d.dir0 += a === 'rotl' ? 15 : -15; }
      if (a === 'flip') { pushHistory(); d.dir0 = 180 - d.dir0; d.segs.forEach((s) => { s.dir = s.dir === 'L' ? 'R' : 'L'; }); d.paint = d.paint === 'L' ? 'R' : 'L'; rowsHtml(); }
      if (a === 'paint') { pushHistory(); d.paint = d.paint === 'L' ? 'R' : 'L'; }
      if (a === 'clear') { pushHistory(); d.segs = []; anchorSet = false; drawing = true; rowsHtml(); }
      if (a === 'addseg') {
        pushHistory();
        if (!anchorSet) { d.origin = { x: 6, y: 13 }; anchorSet = true; }
        d.segs.push({ len: 2, angle: 90, dir: 'L' }); drawing = false; rowsHtml();
        const inputs = tbody.querySelectorAll('input[data-f=len]'); if (inputs.length) inputs[inputs.length - 1].select();
      }
      if (a === 'cancel') { close(); if (opts.onCancel) opts.onCancel(); return; }
      if (a === 'save') { save(); return; }
      draw();
    }
    root.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b) act(b.dataset.a); });

    async function save() {
      d.title = $('#td-title').value.trim(); d.notes = $('#td-notes').value.trim();
      const err = $('.td-err');
      if (!d.segs.length) { err.textContent = 'Draw at least one leg first.'; return; }
      if (!d.title) { err.textContent = 'Give the trim a name.'; $('#td-title').focus(); return; }
      const btn = $('[data-a=save]'); btn.disabled = true; btn.textContent = 'Saving…'; err.textContent = '';
      try {
        const png = await exportPng(d);
        await (opts.onSave ? opts.onSave({ design: JSON.parse(JSON.stringify(d)), png, filename: d.title.replace(/[^\w.\- ]+/g, '_') + '.png', root, stretchOut: stretchOut(d) }) : null);
        close();
      } catch (e) {
        err.textContent = e.message || 'Could not save the drawing.'; btn.disabled = false; btn.textContent = 'Save drawing';
      }
    }

    rowsHtml(); draw();
    if (!d.title) setTimeout(() => $('#td-title').focus(), 50);
    return { close };
  }

  global.TrimDesigner = { open, exportPng, exportSvg, stretchOut, fmtIn, parseIn, normalize };
})(typeof window !== 'undefined' ? window : this);
