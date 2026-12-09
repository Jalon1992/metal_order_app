// Trim drawings: images or PDFs attached to a shed size and copied onto orders.
const path = require('path');

const ALLOWED = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf',
};
const MAX_BYTES = 10 * 1024 * 1024;
const isAllowed = (mime) => Object.prototype.hasOwnProperty.call(ALLOWED, mime);
const canEmbedInPdf = (mime) => mime === 'image/png' || mime === 'image/jpeg';

function sniffMime(buf, fallback) {
  if (!buf || buf.length < 4) return fallback;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.slice(0, 4).toString() === '%PDF') return 'application/pdf';
  if (buf.slice(0, 3).toString() === 'GIF') return 'image/gif';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  const head = buf.slice(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return fallback;
}

function safeName(name, mime) {
  let base = path.basename(String(name || 'drawing')).replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'drawing';
  if (!path.extname(base) && ALLOWED[mime]) base += ALLOWED[mime];
  return base;
}

/** Download a drawing from a link (e.g. the TrimDrawings column). */
async function fetchDrawing(url) {
  let u;
  try { u = new URL(String(url).trim()); } catch { throw new Error('Not a valid link'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) links can be downloaded');
  const res = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_BYTES) throw new Error('File is larger than 10 MB');
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > MAX_BYTES) throw new Error('File is larger than 10 MB');
  const mime = sniffMime(data, (res.headers.get('content-type') || '').split(';')[0].trim());
  if (!isAllowed(mime)) throw new Error(`Unsupported file type (${mime || 'unknown'})`);
  return { filename: safeName(decodeURIComponent(u.pathname.split('/').pop()), mime), mime, data };
}

function sendFile(res, f, download) {
  res.set('Content-Type', f.mime);
  res.set('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${f.filename.replace(/"/g, '')}"`);
  res.set('Cache-Control', 'private, max-age=300');
  if (f.mime !== 'application/pdf') res.set('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  res.send(f.data);
}

/** Decode a PNG/JPEG data URL from the trim designer. */
function fromDataUrl(url) {
  const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(url || ''));
  if (!m) throw new Error('The drawing image is missing or not a PNG.');
  const data = Buffer.from(m[2], 'base64');
  if (data.length > MAX_BYTES) throw new Error('Drawing is larger than 10 MB');
  const mime = sniffMime(data, m[1]);
  if (mime !== 'image/png' && mime !== 'image/jpeg') throw new Error('The drawing image is not a PNG.');
  return { mime, data };
}

/** Keep only the design fields we use, so stored JSON stays small and predictable. */
function cleanDesign(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.segs) || d.segs.length > 200) return null;
  const num = (v, def = 0) => (isFinite(Number(v)) ? Number(v) : def);
  return {
    v: 1, title: String(d.title || '').slice(0, 120), notes: String(d.notes || '').slice(0, 200),
    origin: { x: num(d.origin && d.origin.x, 6), y: num(d.origin && d.origin.y, 13) }, dir0: num(d.dir0),
    segs: d.segs.map((s) => ({ len: Math.max(0, num(s.len)), angle: Math.min(180, Math.max(0, num(s.angle, 90))), dir: s.dir === 'R' ? 'R' : 'L' })),
    hemStart: ['closed', 'open'].includes(d.hemStart) ? d.hemStart : 'none', hemEnd: ['closed', 'open'].includes(d.hemEnd) ? d.hemEnd : 'none',
    hemLen: Math.max(0, num(d.hemLen, 0.5)), paint: d.paint === 'R' ? 'R' : 'L',
  };
}
const stretchOut = (d) => (d ? d.segs.reduce((a, s) => a + s.len, 0) + ((d.hemStart !== 'none') + (d.hemEnd !== 'none')) * d.hemLen : 0);

module.exports = { fromDataUrl, cleanDesign, stretchOut, ALLOWED, MAX_BYTES, isAllowed, canEmbedInPdf, sniffMime, safeName, fetchDrawing, sendFile };
