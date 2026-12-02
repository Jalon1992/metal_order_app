// Parser for the "Style, Size, MetalLengths, TrimDrawings" template export.
// MetalLengths is free text, e.g.
//   9 pcs. 51”                      -> metal panel, qty 9, 51 in
//   Denver Eave: 3 pcs. 10’  40 degrees  -> trim "Denver Eave", qty 3, 10 ft, note "40 degrees"
//                2 pcs. 12’               -> continuation of the previous trim piece
//   Denver Eave:  6/12 Pitch              -> header note applied to the lines that follow
const { parseLength } = require('./units');

const QTY_LEN = /^(\d+)\s*pcs?\.?\s*([\d.]+)\s*(’|'|′|”|"|″)?\s*(.*)$/i;

function clean(s) {
  return String(s || '').replace(/\t/g, ' ').replace(/\s+/g, ' ').trim();
}
function tidyNote(s) {
  return clean(s).replace(/^[\/\-–,]+\s*/, '').trim();
}

/** Returns { items:[{kind,part,len,qty,note}], warnings:[string] } */
function parseMaterialBlock(text, metalPart = 'Metal Panel') {
  const items = []; const warnings = [];
  let current = null; let headerNote = '';
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = clean(raw);
    if (!line || /^["”]+$/.test(line)) continue;
    let name = null; let rest = line;
    const panels = line.match(/^panels\s*:?\s*(.*)$/i);
    if (panels) { name = '__metal__'; rest = panels[1]; }
    else {
      // split on the first colon that is followed by text (trim piece name)
      const i = line.indexOf(':');
      if (i > 0) { name = clean(line.slice(0, i)); rest = clean(line.slice(i + 1)); }
    }
    if (name && name !== '__metal__') { current = name; headerNote = ''; }
    const m = rest.match(QTY_LEN);
    if (!m) {
      if (name && name !== '__metal__' && rest) { headerNote = tidyNote(rest); continue; }
      if (name && !rest) continue;
      warnings.push(`Couldn't read line: "${line}"`);
      continue;
    }
    const qty = parseInt(m[1], 10);
    const unitMark = m[3] || '';
    const isMetal = name === '__metal__' || (!name && !current);
    const isFeet = /[’'′]/.test(unitMark) || (!unitMark && !isMetal);
    const len = parseLength(`${m[2]}${isFeet ? "'" : '"'}`);
    let note = tidyNote(m[4]);
    if (!note && !isMetal) note = headerNote;
    if (!isFinite(len)) { warnings.push(`Couldn't read length in "${line}"`); continue; }
    items.push(isMetal
      ? { kind: 'metal', part: metalPart, len, qty, note }
      : { kind: 'trim', part: current, len, qty, note });
  }
  return { items, warnings };
}

// Levenshtein distance for spotting typos like "Carraige House"
function dist(a, b) {
  a = a.toLowerCase(); b = b.toLowerCase();
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Map rare style names onto a close, more common spelling. Returns {map, merges:[{from,to}]} */
function styleTypos(names) {
  const counts = {};
  names.forEach((n) => { counts[n] = (counts[n] || 0) + 1; });
  const uniq = Object.keys(counts);
  const map = {}; const merges = [];
  for (const n of uniq) {
    const better = uniq.filter((o) => o !== n && counts[o] > counts[n] && dist(o, n) <= 2 && Math.min(o.length, n.length) >= 6)
      .sort((a, b) => counts[b] - counts[a])[0];
    if (better) { map[n] = better; merges.push({ from: n, to: better, rows: counts[n] }); }
  }
  return { map, merges };
}

const isTemplateHeader = (cols) => cols.includes('metallengths');

module.exports = { parseMaterialBlock, styleTypos, isTemplateHeader };
