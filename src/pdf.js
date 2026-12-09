const PDFDocument = require('pdfkit');
const { formatItemLength, linearFeet, fmtNum } = require('./units');
const { canEmbedInPdf } = require('./drawings');
const SVGtoPDF = require('svg-to-pdfkit');

/** Width/height of an SVG from its viewBox (or width/height attributes). */
function svgSize(svg) {
  const root = (svg.match(/<svg\b[^>]*>/i) || [''])[0];
  const vb = root.match(/viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (vb && +vb[1] > 0 && +vb[2] > 0) return { w: +vb[1], h: +vb[2] };
  const w = parseFloat((root.match(/\swidth\s*=\s*["']([\d.]+)/i) || [])[1]);
  const h = parseFloat((root.match(/\sheight\s*=\s*["']([\d.]+)/i) || [])[1]);
  return w > 0 && h > 0 ? { w, h } : { w: 300, h: 100 };
}

const INK = '#1f2933';
const MUTED = '#6b7785';
const LINE = '#d5dae0';
const ACCENT = '#1f4e79';
const BAND = '#eef2f6';

function fmtDate(d) {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt)) return String(d);
  return dt.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * Build a purchase-order PDF. Returns a Promise<Buffer>.
 * order: { po_number, placed_at, created_at, supplier_snapshot, style_name, size_label, color,
 *          finish, job_name, ship_to, needed_by, notes, items:[{kind,part,length_in,qty}], ordered_by }
 */
async function buildPoPdf(order, settings, opts = {}) {
  let logo = null;
  try { logo = await require('./db').getLogo(); } catch (e) { logo = null; }
  return renderPoPdf(order, settings, { ...opts, logo });
}

function renderPoPdf(order, settings, { draft = false, drawings = [], logo = null } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 48, bottom: 56, left: 48, right: 48 }, bufferPages: true,
      info: { Title: `Purchase Order ${order.po_number || ''}`, Author: settings.company_name } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const L = doc.page.margins.left;
    const R = doc.page.width - doc.page.margins.right;
    const W = R - L;
    const sup = order.supplier_snapshot || {};

    // ---- Header
    let nameY = 48;
    if (logo && logo.data) {
      // Logo at top-left, up to 210 × 80 pt, keeping its proportions
      try {
        if (logo.mime === 'image/svg+xml') {
          const svg = logo.data.toString('utf8');
          const { w, h: sh } = svgSize(svg);
          const scale = Math.min(210 / w, 80 / sh);
          SVGtoPDF(doc, svg, L, 36, { width: w * scale, height: sh * scale, preserveAspectRatio: 'xMinYMin meet', assumePt: true });
          nameY = 36 + sh * scale + 8;
        } else {
          const img = doc.openImage(logo.data);
          const scale = Math.min(210 / img.width, 80 / img.height);
          const h = img.height * scale;
          doc.image(img, L, 36, { width: img.width * scale, height: h });
          nameY = 36 + h + 8;
        }
      } catch (e) { console.warn('Logo could not be drawn on the PO:', e.message); }
    }
    const hideName = logo && logo.data && settings.logo_hide_name === 'true';
    if (!hideName) doc.fillColor(INK).font('Helvetica-Bold').fontSize(nameY > 48 ? 14 : 18).text(settings.company_name || '', L, nameY, { width: W * 0.55 });
    else doc.y = nameY - 2;
    doc.font('Helvetica').fontSize(9).fillColor(MUTED);
    const compLines = [settings.company_address, settings.company_phone, settings.company_email].filter(Boolean).join('\n');
    if (compLines) doc.text(compLines, L, doc.y + 2, { width: W * 0.55 });
    const headerBottom = doc.y;

    doc.font('Helvetica-Bold').fontSize(20).fillColor(ACCENT).text('PURCHASE ORDER', L + W * 0.5, 48, { width: W * 0.5, align: 'right' });
    doc.font('Helvetica').fontSize(10).fillColor(INK);
    const meta = [
      ['PO #', order.po_number || (draft ? 'Assigned on placement' : '')],
      ['Date', fmtDate(order.placed_at || order.created_at || new Date())],
    ];
    if (order.needed_by) meta.push(['Needed by', fmtDate(order.needed_by)]);
    if (order.ordered_by) meta.push(['Ordered by', order.ordered_by]);
    let my = 76;
    for (const [k, v] of meta) {
      doc.font('Helvetica').fillColor(MUTED).text(k, L + W * 0.5, my, { width: W * 0.25, align: 'right' });
      doc.font('Helvetica-Bold').fillColor(INK).text(v, L + W * 0.75 + 6, my, { width: W * 0.25 - 6, align: 'right' });
      my += 14;
    }

    let y = Math.max(headerBottom, my) + 14;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(1.5).strokeColor(ACCENT).stroke();
    y += 14;

    // ---- Vendor / Ship-to boxes
    const boxW = (W - 16) / 2;
    const vendorText = [sup.name, sup.contact_name ? `Attn: ${sup.contact_name}` : '', sup.address, sup.phone, sup.email,
      sup.account_number ? `Account #: ${sup.account_number}` : ''].filter(Boolean).join('\n');
    const shipText = [order.job_name ? `Job: ${order.job_name}` : '', order.ship_to || settings.company_address].filter(Boolean).join('\n');
    const box = (x, title, body) => {
      doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text(title.toUpperCase(), x, y, { width: boxW, characterSpacing: 0.6 });
      doc.font('Helvetica').fontSize(10).fillColor(INK).text(body || '—', x, y + 13, { width: boxW });
      return doc.y;
    };
    const b1 = box(L, 'Vendor', vendorText);
    const b2 = box(L + boxW + 16, 'Ship to', shipText);
    y = Math.max(b1, b2) + 16;

    // ---- Order spec band
    const spec = [
      ['Style', order.style_name], ['Size', order.size_label], ['Color', order.color], ['Finish', order.finish],
    ];
    const cellW = W / spec.length;
    doc.rect(L, y, W, 40).fill(BAND);
    spec.forEach(([k, v], i) => {
      const x = L + i * cellW + 10;
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(MUTED).text(k.toUpperCase(), x, y + 8, { width: cellW - 14, characterSpacing: 0.5 });
      doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(v || '—', x, y + 20, { width: cellW - 14, ellipsis: true, lineBreak: false });
    });
    y += 56;

    // ---- Item tables
    const hasNotes = (order.items || []).some((it) => it.note && Number(it.qty) > 0);
    const noteW = hasNotes ? 120 : 0;
    const cols = [
      { key: 'n', label: '#', w: 28, align: 'left' },
      { key: 'part', label: 'Part / Description', w: W - 28 - noteW - 90 - 60, align: 'left' },
      ...(hasNotes ? [{ key: 'note', label: 'Bend / pitch', w: noteW, align: 'left' }] : []),
      { key: 'len', label: 'Length', w: 90, align: 'right' },
      { key: 'qty', label: 'Qty', w: 60, align: 'right' },
    ];
    const bottomLimit = () => doc.page.height - doc.page.margins.bottom - 20;
    const drawHead = () => {
      let x = L;
      doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED);
      for (const c of cols) { doc.text(c.label.toUpperCase(), x + 4, y, { width: c.w - 8, align: c.align, characterSpacing: 0.4 }); x += c.w; }
      y += 13;
      doc.moveTo(L, y).lineTo(R, y).lineWidth(0.8).strokeColor(INK).stroke();
      y += 5;
    };
    const ensure = (h, redrawHead) => {
      if (y + h > bottomLimit()) { doc.addPage(); y = doc.page.margins.top; if (redrawHead) drawHead(); }
    };

    const grand = { pieces: 0, lf: 0 };
    const sections = [['metal', 'Metal Panels'], ['trim', 'Trim & Accessories']];
    for (const [kind, title] of sections) {
      const rows = (order.items || []).filter((it) => it.kind === kind && Number(it.qty) > 0);
      if (!rows.length) continue;
      ensure(60, false);
      doc.font('Helvetica-Bold').fontSize(12).fillColor(ACCENT).text(title, L, y);
      y += 18;
      drawHead();
      let pcs = 0, lf = 0;
      rows.forEach((it, i) => {
        doc.font('Helvetica').fontSize(10);
        const noteCol = cols.find((c) => c.key === 'note');
        const h = Math.max(16, doc.heightOfString(it.part || '', { width: cols[1].w - 8 }) + 6,
          noteCol ? doc.heightOfString(it.note || '', { width: noteCol.w - 8 }) + 6 : 0);
        ensure(h, true);
        if (i % 2 === 1) doc.rect(L, y - 2, W, h).fill('#f7f9fb');
        const itemLf = it.length_in > 0 ? linearFeet(it.length_in, it.qty) : 0;
        const vals = { n: String(i + 1), part: it.part || '', note: it.note || '', len: formatItemLength(it, settings.metal_length_format) || '—', qty: String(it.qty), lf: itemLf ? fmtNum(itemLf) : '—' };
        let x = L;
        for (const c of cols) {
          doc.font(c.key === 'qty' ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor(c.key === 'n' ? MUTED : INK)
            .text(vals[c.key], x + 4, y + 2, { width: c.w - 8, align: c.align });
          x += c.w;
        }
        y += h;
        pcs += Number(it.qty); lf += itemLf;
      });
      doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor(LINE).stroke();
      y += 5;
      doc.font('Helvetica-Bold').fontSize(10).fillColor(INK);
      const qtyCol = cols[cols.length - 1];
      const beforeQty = cols.slice(0, -1).reduce((a, c) => a + c.w, 0);
      doc.text(`${title} total pieces`, L + 4, y, { width: beforeQty - 8, align: 'right' });
      doc.text(String(pcs), L + beforeQty + 4, y, { width: qtyCol.w - 8, align: 'right' });
      y += 26;
      grand.pieces += pcs; grand.lf += lf;
    }

    ensure(40, false);
    doc.rect(L, y, W, 26).fill(BAND);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK)
      .text(`Total pieces: ${grand.pieces}`, L + 10, y + 8, { width: W - 20, align: 'right' });
    y += 42;

    const block = (title, body) => {
      if (!body) return;
      doc.font('Helvetica').fontSize(9.5);
      ensure(doc.heightOfString(body, { width: W }) + 24, false);
      doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text(title.toUpperCase(), L, y, { characterSpacing: 0.6 });
      doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(body, L, y + 12, { width: W });
      y = doc.y + 14;
    };
    block('Notes', order.notes);
    if (drawings.length) {
      const names = drawings.map((d) => d.filename).join(', ');
      block('Trim drawing', `Attached: ${names}${drawings.some((d) => canEmbedInPdf(d.mime)) ? ' (printed on the following page)' : ''}`);
    }
    block('Terms', settings.po_terms);

    // ---- Trim drawing pages
    for (const d of drawings) {
      if (!canEmbedInPdf(d.mime) || !d.data) continue;
      doc.addPage();
      const top = doc.page.margins.top;
      doc.font('Helvetica-Bold').fontSize(14).fillColor(ACCENT).text('Trim drawing', L, top);
      doc.font('Helvetica').fontSize(10).fillColor(MUTED)
        .text(`${order.po_number || 'Preview'}  ·  ${order.style_name || ''} ${order.size_label || ''}  ·  ${order.color || ''}`, L, top + 20, { width: W });
      const imgTop = top + 44;
      const maxH = doc.page.height - doc.page.margins.bottom - 24 - imgTop;
      try {
        doc.image(d.data, L, imgTop, { fit: [W, maxH], align: 'center', valign: 'top' });
      } catch (e) {
        doc.font('Helvetica').fontSize(11).fillColor(INK).text(`The drawing "${d.filename}" is attached to the email as a separate file.`, L, imgTop, { width: W });
      }
    }

    // ---- Footer / watermark on every page
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0; // allow writing in the footer area without triggering a new page
      if (draft) {
        doc.save();
        doc.rotate(-35, { origin: [doc.page.width / 2, doc.page.height / 2] });
        doc.font('Helvetica-Bold').fontSize(110).fillColor('#c0392b').opacity(0.08)
          .text('PREVIEW', 0, doc.page.height / 2 - 60, { width: doc.page.width, align: 'center', lineBreak: false });
        doc.restore();
        doc.opacity(1);
      }
      const fy = doc.page.height - 36;
      doc.font('Helvetica').fontSize(8).fillColor(MUTED);
      doc.text(`${settings.company_name || ''}  ·  ${order.po_number || 'PREVIEW'}`, L, fy, { width: W / 2, lineBreak: false });
      doc.text(`Page ${i - range.start + 1} of ${range.count}`, L + W / 2, fy, { width: W / 2, align: 'right', lineBreak: false });
      doc.page.margins.bottom = savedBottom;
    }
    doc.end();
  });
}

module.exports = { buildPoPdf, fmtDate };
