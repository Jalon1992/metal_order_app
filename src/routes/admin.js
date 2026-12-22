const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { parse } = require('csv-parse/sync');
const db = require('../db');
const { requireAdmin, flash } = require('../auth');
const { parseLength, formatLength, formatItemLength } = require('../units');
const { getCatalog, ensureParts, TYPES: CATALOG_TYPES } = require('../catalog');
const { byName, bySize } = require('../sorting');
const { parseMaterialBlock, styleTypos, isTemplateHeader } = require('../templates');
const drawings = require('../drawings');
const { sendMail } = require('../mailer');
const { toCsv } = require('./reports');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
router.use(requireAdmin);

const arr = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const bool = (v) => v === 'on' || v === 'true' || v === true || v === '1';
const back = (req, res, fallback) => res.redirect(req.get('Referer') || fallback);

router.get('/', async (req, res, next) => {
  try {
    const counts = await db.one(`SELECT (SELECT COUNT(*) FROM styles)::int AS styles, (SELECT COUNT(*) FROM sizes)::int AS sizes,
      (SELECT COUNT(*) FROM style_items)::int AS items, (SELECT COUNT(*) FROM suppliers WHERE active)::int AS suppliers,
      (SELECT COUNT(*) FROM users WHERE active)::int AS users`);
    const settings = await db.getSettings();
    res.render('admin/index', { title: 'Admin', counts, settings });
  } catch (e) { next(e); }
});

/* ---------------- Styles & sizes ---------------- */
router.get('/styles', async (req, res, next) => {
  try {
    const styles = await db.all(`SELECT s.*, sp.name AS supplier_name,
        (SELECT COUNT(*)::int FROM sizes z WHERE z.style_id=s.id) AS n_sizes,
        (SELECT COUNT(*)::int FROM style_items i JOIN sizes z ON z.id=i.size_id WHERE z.style_id=s.id) AS n_items
      FROM styles s LEFT JOIN suppliers sp ON sp.id=s.supplier_id ORDER BY ${byName('s.name')}`);
    res.render('admin/styles', { title: 'Shed styles', styles });
  } catch (e) { next(e); }
});

router.post('/styles', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) { flash(req, 'error', 'Style name is required.'); return res.redirect('/admin/styles'); }
    const r = await db.one('INSERT INTO styles(name, description) VALUES ($1,$2) ON CONFLICT (name) DO NOTHING RETURNING id', [name, req.body.description || null]);
    if (!r) { flash(req, 'error', 'A style with that name already exists.'); return res.redirect('/admin/styles'); }
    res.redirect(`/admin/styles/${r.id}`);
  } catch (e) { next(e); }
});

router.get('/styles/:id', async (req, res, next) => {
  try {
    const style = await db.one('SELECT * FROM styles WHERE id=$1', [req.params.id]);
    if (!style) return next();
    const sizes = await db.all(`SELECT z.*, (SELECT COUNT(*)::int FROM style_items i WHERE i.size_id=z.id AND kind='metal') AS n_metal,
      (SELECT COUNT(*)::int FROM style_items i WHERE i.size_id=z.id AND kind='trim') AS n_trim
      FROM sizes z WHERE style_id=$1 ORDER BY ${bySize('z.label')}`, [style.id]);
    const suppliers = await db.all(`SELECT id, name FROM suppliers WHERE active ORDER BY ${byName('name')}`);
    res.render('admin/style', { title: style.name, style, sizes, suppliers });
  } catch (e) { next(e); }
});

router.post('/styles/:id', async (req, res, next) => {
  try {
    const b = req.body;
    await db.q('UPDATE styles SET name=$1, description=$2, supplier_id=$3, active=$4 WHERE id=$5',
      [String(b.name).trim(), b.description || null, b.supplier_id || null, bool(b.active), req.params.id]);
    flash(req, 'ok', 'Style saved.');
    res.redirect(`/admin/styles/${req.params.id}`);
  } catch (e) {
    if (e.code === '23505') { flash(req, 'error', 'Another style already has that name.'); return res.redirect(`/admin/styles/${req.params.id}`); }
    next(e);
  }
});

router.post('/styles/:id/delete', async (req, res, next) => {
  try {
    await db.q('DELETE FROM styles WHERE id=$1', [req.params.id]);
    flash(req, 'ok', 'Style deleted. Past orders keep their style name.');
    res.redirect('/admin/styles');
  } catch (e) { next(e); }
});

router.post('/styles/:id/sizes', async (req, res, next) => {
  try {
    const labels = String(req.body.labels || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    const max = await db.one('SELECT COALESCE(MAX(sort),0) AS m FROM sizes WHERE style_id=$1', [req.params.id]);
    let sort = Number(max.m);
    for (const l of labels) await db.q('INSERT INTO sizes(style_id,label,sort) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [req.params.id, l, ++sort]);
    flash(req, 'ok', `Added ${labels.length} size(s).`);
    res.redirect(`/admin/styles/${req.params.id}`);
  } catch (e) { next(e); }
});

router.get('/sizes/:id', async (req, res, next) => {
  try {
    const size = await db.one('SELECT z.*, s.name AS style_name FROM sizes z JOIN styles s ON s.id=z.style_id WHERE z.id=$1', [req.params.id]);
    if (!size) return next();
    const items = await db.all('SELECT * FROM style_items WHERE size_id=$1 ORDER BY kind, sort, id', [size.id]);
    const others = await db.all(`SELECT z.id, s.name || ' – ' || z.label AS label FROM sizes z JOIN styles s ON s.id=z.style_id
      WHERE z.id <> $1 AND EXISTS (SELECT 1 FROM style_items i WHERE i.size_id=z.id) ORDER BY ${byName('s.name')}, ${bySize('z.label')}`, [size.id]);
    const drawings = await db.all(`SELECT d.id, d.filename, d.mime, d.source_url, d.fetch_error, (d.data IS NOT NULL) AS has_data, d.created_at, d.design,
        (SELECT COUNT(*)::int FROM size_drawings g WHERE g.design_group = d.design_group) AS group_count
      FROM size_drawings d WHERE d.size_id=$1 ORDER BY d.id`, [size.id]);
    const settings = await db.getSettings();
    const catalog = await getCatalog();
    res.render('admin/size', { title: `${size.style_name} ${size.label}`, size, items, others, drawings, settings, catalog, formatLength, formatItemLength });
  } catch (e) { next(e); }
});

router.post('/sizes/:id', async (req, res, next) => {
  const client = await db.pool.connect();
  try {
    const size = await db.one('SELECT * FROM sizes WHERE id=$1', [req.params.id]);
    if (!size) return next();
    const settings = await db.getSettings();
    const b = req.body;
    const kinds = arr(b.kind), parts = arr(b.part), lens = arr(b.length), qtys = arr(b.qty), notes = arr(b.note);
    const errors = [];
    const rows = [];
    parts.forEach((part, i) => {
      part = String(part || '').trim();
      if (!part || part === '__new__') return;
      const kind = kinds[i] === 'trim' ? 'trim' : 'metal';
      let len = 0;
      if (String(lens[i] || '').trim()) {
        len = parseLength(lens[i], settings.length_default_unit);
        if (!isFinite(len)) { errors.push(`${part}: can't read length "${lens[i]}"`); len = 0; }
      }
      rows.push({ kind, part, len, qty: Math.max(0, parseInt(qtys[i], 10) || 0), note: String(notes[i] || '').trim().slice(0, 120) || null });
    });
    await client.query('BEGIN');
    await client.query('UPDATE sizes SET label=$1 WHERE id=$2', [String(b.label || size.label).trim(), size.id]);
    await client.query('DELETE FROM style_items WHERE size_id=$1', [size.id]);
    let s = 0;
    for (const r of rows) await client.query('INSERT INTO style_items(size_id,kind,part,length_in,qty,note,sort) VALUES ($1,$2,$3,$4,$5,$6,$7)', [size.id, r.kind, r.part, r.len, r.qty, r.note, s++]);
    await ensureParts(rows, (t, p) => client.query(t, p));
    await client.query('COMMIT');
    flash(req, errors.length ? 'error' : 'ok', errors.length ? `Saved, with problems: ${errors.join('; ')}` : `Saved ${rows.length} items.`);
    res.redirect(`/admin/sizes/${size.id}`);
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); next(e); } finally { client.release(); }
});

router.post('/sizes/:id/copy', async (req, res, next) => {
  try {
    const from = parseInt(req.body.from_size, 10);
    if (!from) return res.redirect(`/admin/sizes/${req.params.id}`);
    await db.q('DELETE FROM style_items WHERE size_id=$1', [req.params.id]);
    await db.q('INSERT INTO style_items(size_id,kind,part,length_in,qty,note,sort) SELECT $1,kind,part,length_in,qty,note,sort FROM style_items WHERE size_id=$2', [req.params.id, from]);
    flash(req, 'ok', 'Items copied. Adjust lengths and quantities below, then save.');
    res.redirect(`/admin/sizes/${req.params.id}`);
  } catch (e) { next(e); }
});

router.post('/sizes/:id/delete', async (req, res, next) => {
  try {
    const z = await db.one('DELETE FROM sizes WHERE id=$1 RETURNING style_id', [req.params.id]);
    flash(req, 'ok', 'Size deleted.');
    res.redirect(z ? `/admin/styles/${z.style_id}` : '/admin/styles');
  } catch (e) { next(e); }
});

/* ---------------- Trim drawings ---------------- */
const drawingUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: drawings.MAX_BYTES, files: 10 } });
router.post('/sizes/:id/drawings', (req, res, next) => drawingUpload.array('files', 10)(req, res, (err) => {
  if (err) { flash(req, 'error', err.code === 'LIMIT_FILE_SIZE' ? 'Each drawing must be 10 MB or smaller.' : err.message); return res.redirect(`/admin/sizes/${req.params.id}#drawings`); }
  next();
}), async (req, res, next) => {
  try {
    const size = await db.one('SELECT id FROM sizes WHERE id=$1', [req.params.id]);
    if (!size) return next();
    const files = req.files || [];
    if (!files.length) { flash(req, 'error', 'Choose a drawing file to upload.'); return res.redirect(`/admin/sizes/${size.id}#drawings`); }
    const bad = []; let n = 0;
    for (const f of files) {
      const mime = drawings.sniffMime(f.buffer, f.mimetype);
      if (!drawings.isAllowed(mime)) { bad.push(f.originalname); continue; }
      await db.q('INSERT INTO size_drawings(size_id, filename, mime, data) VALUES ($1,$2,$3,$4)', [size.id, drawings.safeName(f.originalname, mime), mime, f.buffer]);
      n++;
    }
    flash(req, bad.length ? 'error' : 'ok', `Uploaded ${n} drawing(s).${bad.length ? ` Skipped ${bad.join(', ')} – use PNG, JPG, GIF, WebP or PDF.` : ''}`);
    res.redirect(`/admin/sizes/${size.id}#drawings`);
  } catch (e) { next(e); }
});
// Save a drawing made in the trim designer (JSON: { id?, design, png, scope: 'size' | 'style' })
router.post('/sizes/:id/drawings/design', async (req, res) => {
  try {
    const size = await db.one('SELECT id, style_id FROM sizes WHERE id=$1', [req.params.id]);
    if (!size) return res.status(404).json({ error: 'Size not found' });
    const design = drawings.cleanDesign(req.body.design);
    if (!design || !design.segs.length) return res.status(400).json({ error: 'The drawing has no legs.' });
    const { mime, data } = drawings.fromDataUrl(req.body.png);
    const filename = drawings.safeName(design.title || 'Trim drawing', mime);
    const allSizes = req.body.scope === 'style';
    let group = null; let count = 0;
    if (req.body.id) {
      const row = await db.one('SELECT * FROM size_drawings WHERE id=$1 AND size_id=$2', [req.body.id, size.id]);
      if (!row) return res.status(404).json({ error: 'Drawing not found' });
      group = row.design_group || (allSizes ? require('crypto').randomUUID() : null);
      if (group) {
        await db.q('UPDATE size_drawings SET design_group=$1 WHERE id=$2', [group, row.id]);
        count = (await db.q('UPDATE size_drawings SET filename=$1, mime=$2, data=$3, design=$4, fetch_error=NULL WHERE design_group=$5', [filename, mime, data, design, group])).rowCount;
      } else {
        count = (await db.q('UPDATE size_drawings SET filename=$1, mime=$2, data=$3, design=$4, fetch_error=NULL WHERE id=$5', [filename, mime, data, design, row.id])).rowCount;
      }
    } else {
      group = allSizes ? require('crypto').randomUUID() : null;
      await db.q('INSERT INTO size_drawings(size_id, filename, mime, data, design, design_group) VALUES ($1,$2,$3,$4,$5,$6)', [size.id, filename, mime, data, design, group]);
      count = 1;
    }
    if (allSizes && group) {
      const r = await db.q(`INSERT INTO size_drawings(size_id, filename, mime, data, design, design_group)
        SELECT z.id, $2, $3, $4, $5, $6 FROM sizes z WHERE z.style_id=$1
          AND NOT EXISTS (SELECT 1 FROM size_drawings d WHERE d.size_id=z.id AND d.design_group=$6)`, [size.style_id, filename, mime, data, design, group]);
      count += r.rowCount;
    }
    flash(req, 'ok', count > 1 ? `Saved "${design.title}" to ${count} sizes.` : `Saved "${design.title}".`);
    res.json({ ok: true, count });
  } catch (e) {
    console.error(e);
    res.status(400).json({ error: e.message });
  }
});
router.post('/drawings/:id/delete', async (req, res, next) => {
  try {
    const row = await db.one('SELECT id, size_id, design_group FROM size_drawings WHERE id=$1', [req.params.id]);
    const all = row && row.design_group && req.body.all === '1';
    const r = all ? await db.q('DELETE FROM size_drawings WHERE design_group=$1', [row.design_group]) : await db.q('DELETE FROM size_drawings WHERE id=$1', [req.params.id]);
    const d = row;
    flash(req, 'ok', `${all ? `Drawing removed from ${r.rowCount} sizes` : 'Drawing removed'}. Past orders keep their copy.`);
    res.redirect(d ? `/admin/sizes/${d.size_id}#drawings` : '/admin/styles');
  } catch (e) { next(e); }
});
router.post('/drawings/:id/retry', async (req, res, next) => {
  try {
    const d = await db.one('SELECT * FROM size_drawings WHERE id=$1', [req.params.id]);
    if (!d) return next();
    try {
      const f = await drawings.fetchDrawing(d.source_url);
      await db.q('UPDATE size_drawings SET filename=$1, mime=$2, data=$3, fetch_error=NULL WHERE id=$4', [f.filename, f.mime, f.data, d.id]);
      flash(req, 'ok', 'Drawing downloaded.');
    } catch (e) {
      await db.q('UPDATE size_drawings SET fetch_error=$1 WHERE id=$2', [e.message, d.id]);
      flash(req, 'error', `Couldn't download the drawing: ${e.message}`);
    }
    res.redirect(`/admin/sizes/${d.size_id}#drawings`);
  } catch (e) { next(e); }
});

/* ---------------- CSV import / export ---------------- */
const pick = (row, names) => { for (const n of names) if (row[n] !== undefined && row[n] !== '') return String(row[n]).trim(); return ''; };

router.get('/import', async (req, res, next) => {
  try {
    const styles = await db.all(`SELECT id, name FROM styles ORDER BY ${byName('name')}`);
    const catalog = await getCatalog();
    res.render('admin/import', { title: 'Import metal & trim', styles, catalog, result: null, selected: req.query.style || '' });
  } catch (e) { next(e); }
});

router.get('/import/template.csv', (req, res) => {
  res.set('Content-Type', 'text/csv');
  res.set('Content-Disposition', 'attachment; filename="metal-trim-template.csv"');
  res.send(toCsv(['style', 'size', 'type', 'part', 'length', 'qty', 'note'], [
    ['Lofted Barn', '10x12', 'metal', 'Metal Panel', '51"', 9, ''],
    ['Lofted Barn', '10x12', 'metal', 'Metal Panel', '33"', 9, ''],
    ['Lofted Barn', '10x12', 'trim', 'Denver Eave', `10'`, 3, '40 degrees'],
    ['Lofted Barn', '10x12', 'trim', 'Upper Gambrel', `10'`, 3, '40 degrees'],
    ['Lofted Barn', '10x12', 'trim', 'Ridge Cap', `10'`, 2, ''],
    ['Lofted Barn', '10x12', 'trim', 'Mini Corners', `10'`, 4, ''],
  ]));
});

// Turn either CSV layout into rows of { style, size, kind, part, len, qty, note, line } plus drawing links per size.
function readRows(records, { fixedStyle, unit, metalPart, fixTypos }) {
  const errors = []; const good = []; const drawingLinks = []; const merges = [];
  const first = records[0] || {};
  if (isTemplateHeader(Object.keys(first))) {
    const names = records.map((r) => pick(r, ['style']));
    const typo = fixTypos ? styleTypos(names) : { map: {}, merges: [] };
    merges.push(...typo.merges);
    records.forEach((r, i) => {
      const line = i + 2;
      let style = fixedStyle ? fixedStyle.name : pick(r, ['style']);
      style = typo.map[style] || style;
      const size = pick(r, ['size']);
      if (!style || !size) return errors.push(`Row ${line}: style and size are required`);
      const parsed = parseMaterialBlock(r.metallengths, metalPart);
      parsed.warnings.forEach((w) => errors.push(`${style} ${size}: ${w}`));
      if (!parsed.items.length) errors.push(`${style} ${size}: no metal or trim lines found`);
      parsed.items.forEach((it) => good.push({ style, size, ...it, line }));
      const link = pick(r, ['trimdrawings', 'trimdrawing', 'drawing']);
      if (link) drawingLinks.push({ style, size, url: link });
    });
    return { format: 'template', good, errors, drawingLinks, merges };
  }
  records.forEach((r, i) => {
    const line = i + 2;
    const style = fixedStyle ? fixedStyle.name : pick(r, ['style', 'shedstyle', 'model']);
    const size = pick(r, ['size', 'shedsize', 'dimensions']);
    const typeRaw = pick(r, ['type', 'kind', 'category']).toLowerCase();
    const part = pick(r, ['part', 'description', 'item', 'name', 'partdescription', 'profile']);
    const lenRaw = pick(r, ['length', 'len', 'lengthin', 'lengthft', 'cutlength']);
    const qty = parseInt(pick(r, ['qty', 'quantity', 'count', 'pcs']), 10);
    const note = pick(r, ['note', 'notes', 'bend', 'pitch', 'angle']);
    if (!style || !size || !part) return errors.push(`Line ${line}: style, size and part are required`);
    const kind = typeRaw.startsWith('t') ? 'trim' : typeRaw.startsWith('m') || typeRaw.startsWith('p') || !typeRaw ? 'metal' : null;
    if (!kind) return errors.push(`Line ${line}: type must be "metal" or "trim"`);
    let len = 0;
    if (lenRaw) { len = parseLength(lenRaw, unit); if (!isFinite(len)) return errors.push(`Line ${line}: can't read length "${lenRaw}"`); }
    if (!(qty >= 0)) return errors.push(`Line ${line}: qty must be a whole number`);
    good.push({ style, size, kind, part, len, qty, note, line });
  });
  return { format: 'simple', good, errors, drawingLinks, merges };
}

router.post('/import', upload.single('file'), async (req, res, next) => {
  const client = await db.pool.connect();
  try {
    const styles = await db.all(`SELECT id, name FROM styles ORDER BY ${byName('name')}`);
    const catalog = await getCatalog();
    const view = (result) => res.render('admin/import', { title: 'Import metal & trim', styles, catalog, result, selected: req.body.style_id || '' });
    if (!req.file) { flash(req, 'error', 'Choose a CSV file to upload.'); return res.redirect('/admin/import'); }
    const settings = await db.getSettings();
    const fixedStyle = req.body.style_id ? styles.find((s) => String(s.id) === String(req.body.style_id)) : null;
    const replace = req.body.mode !== 'append';
    let records;
    try {
      records = parse(req.file.buffer.toString('utf8').replace(/^﻿/, ''), {
        columns: (h) => h.map((c) => String(c).trim().toLowerCase().replace(/[^a-z]/g, '')), skip_empty_lines: true, relax_column_count: true, relax_quotes: true,
      });
    } catch (e) { flash(req, 'error', 'Could not read CSV: ' + e.message); return res.redirect('/admin/import'); }

    const { format, good, errors, drawingLinks, merges } = readRows(records, {
      fixedStyle, unit: req.body.unit || settings.length_default_unit,
      metalPart: (req.body.metal_part || '').trim() || catalog.profile[0] || 'Metal Panel', fixTypos: req.body.fix_typos !== undefined || !req.body.submitted,
    });

    let createdStyles = 0, createdSizes = 0, inserted = 0, sizesTouched = 0;
    const drawingResults = { ok: 0, failed: [], skipped: 0 };
    const aborted = errors.length > 0 && !req.body.skip_errors;
    const sizeIds = new Map();
    if (good.length && !aborted) {
      await client.query('BEGIN');
      const cleared = new Set();
      const sortBySize = new Map();
      const sizeFor = async (styleName, label) => {
        const key = styleName.toLowerCase() + '|' + label.toLowerCase();
        if (sizeIds.has(key)) return sizeIds.get(key);
        let st = (await client.query('SELECT id FROM styles WHERE lower(name)=lower($1)', [styleName])).rows[0];
        if (!st) { st = (await client.query('INSERT INTO styles(name) VALUES ($1) RETURNING id', [styleName])).rows[0]; createdStyles++; }
        let sz = (await client.query('SELECT id FROM sizes WHERE style_id=$1 AND lower(label)=lower($2)', [st.id, label])).rows[0];
        if (!sz) {
          const m = (await client.query('SELECT COALESCE(MAX(sort),0)+1 AS s FROM sizes WHERE style_id=$1', [st.id])).rows[0].s;
          sz = (await client.query('INSERT INTO sizes(style_id,label,sort) VALUES ($1,$2,$3) RETURNING id', [st.id, label, m])).rows[0]; createdSizes++;
        }
        sizeIds.set(key, sz.id);
        return sz.id;
      };
      for (const g of good) {
        const sizeId = await sizeFor(g.style, g.size);
        if (!sortBySize.has(sizeId)) {
          if (replace && !cleared.has(sizeId)) { await client.query('DELETE FROM style_items WHERE size_id=$1', [sizeId]); cleared.add(sizeId); }
          const m = (await client.query('SELECT COALESCE(MAX(sort),-1)+1 AS s FROM style_items WHERE size_id=$1', [sizeId])).rows[0].s;
          sortBySize.set(sizeId, Number(m));
          sizesTouched++;
        }
        const s = sortBySize.get(sizeId); sortBySize.set(sizeId, s + 1);
        await client.query('INSERT INTO style_items(size_id,kind,part,length_in,qty,note,sort) VALUES ($1,$2,$3,$4,$5,$6,$7)', [sizeId, g.kind, g.part, g.len, g.qty, g.note || null, s]);
        inserted++;
      }
      await ensureParts(good, (t, p) => client.query(t, p));
      // Record drawing links; files are downloaded after the commit
      for (const d of drawingLinks) {
        const sizeId = await sizeFor(d.style, d.size);
        const exists = (await client.query('SELECT id FROM size_drawings WHERE size_id=$1 AND source_url=$2', [sizeId, d.url])).rows[0];
        if (exists) { d.id = exists.id; d.existing = true; continue; }
        d.id = (await client.query("INSERT INTO size_drawings(size_id, filename, mime, source_url) VALUES ($1,'drawing','application/octet-stream',$2) RETURNING id", [sizeId, d.url])).rows[0].id;
      }
      await client.query('COMMIT');
      if (req.body.download_drawings !== undefined || !req.body.submitted) {
        for (const d of drawingLinks) {
          const row = await db.one('SELECT (data IS NOT NULL) AS has FROM size_drawings WHERE id=$1', [d.id]);
          if (row && row.has) { drawingResults.skipped++; continue; }
          try {
            const f = await drawings.fetchDrawing(d.url);
            const friendly = drawings.safeName(`${d.style} ${d.size} trim drawing`, f.mime);
            await db.q('UPDATE size_drawings SET filename=$1, mime=$2, data=$3, fetch_error=NULL WHERE id=$4', [friendly, f.mime, f.data, d.id]);
            drawingResults.ok++;
          } catch (e) {
            await db.q('UPDATE size_drawings SET fetch_error=$1 WHERE id=$2', [e.message, d.id]);
            drawingResults.failed.push(`${d.style} ${d.size}: ${e.message}`);
          }
        }
      }
    }
    view({ format, total: records.length, inserted, sizesTouched, createdStyles, createdSizes, errors, aborted, merges, drawingLinks: drawingLinks.length, drawingResults });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); next(e); } finally { client.release(); }
});

router.get('/export.csv', async (req, res, next) => {
  try {
    const rows = await db.all(`SELECT s.name AS style, z.label AS size, i.kind, i.part, i.length_in, i.qty, i.note FROM style_items i
      JOIN sizes z ON z.id=i.size_id JOIN styles s ON s.id=z.style_id ORDER BY ${byName('s.name')}, ${bySize('z.label')}, i.kind, i.sort`);
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', 'attachment; filename="metal-trim-export.csv"');
    res.send(toCsv(['style', 'size', 'type', 'part', 'length', 'qty', 'note'], rows.map((r) => [r.style, r.size, r.kind, r.part, formatItemLength({ kind: r.kind, length_in: r.length_in }, 'in'), r.qty, r.note || ''])));
  } catch (e) { next(e); }
});


/* ---------------- Suppliers ---------------- */
router.get('/suppliers', async (req, res, next) => {
  try {
    const suppliers = await db.all(`SELECT s.*, (SELECT COUNT(*)::int FROM orders o WHERE o.supplier_id=s.id AND o.status<>'draft') AS n_orders
      FROM suppliers s ORDER BY active DESC, ${byName('name')}`);
    res.render('admin/suppliers', { title: 'Suppliers', suppliers });
  } catch (e) { next(e); }
});
router.get('/suppliers/new', (req, res) => res.render('admin/supplier', { title: 'New supplier', s: { active: true } }));
router.get('/suppliers/:id', async (req, res, next) => {
  try {
    const s = await db.one('SELECT * FROM suppliers WHERE id=$1', [req.params.id]);
    if (!s) return next();
    res.render('admin/supplier', { title: s.name, s });
  } catch (e) { next(e); }
});
router.post('/suppliers/:id', async (req, res, next) => {
  try {
    const b = req.body;
    if (!String(b.name || '').trim() || !String(b.email || '').trim()) { flash(req, 'error', 'Name and email are required.'); return back(req, res, '/admin/suppliers'); }
    const vals = [b.name.trim(), b.contact_name || null, b.email.trim(), b.cc || null, b.phone || null, b.address || null, b.account_number || null, b.notes || null, bool(b.is_default), bool(b.active)];
    let id = req.params.id;
    if (id === 'new') {
      id = (await db.one(`INSERT INTO suppliers(name,contact_name,email,cc,phone,address,account_number,notes,is_default,active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, vals)).id;
    } else {
      await db.q(`UPDATE suppliers SET name=$1,contact_name=$2,email=$3,cc=$4,phone=$5,address=$6,account_number=$7,notes=$8,is_default=$9,active=$10 WHERE id=$11`, [...vals, id]);
    }
    if (bool(b.is_default)) await db.q('UPDATE suppliers SET is_default=FALSE WHERE id<>$1', [id]);
    flash(req, 'ok', 'Supplier saved.');
    res.redirect('/admin/suppliers');
  } catch (e) { next(e); }
});
router.post('/suppliers/:id/delete', async (req, res, next) => {
  try {
    const used = await db.one("SELECT COUNT(*)::int AS n FROM orders WHERE supplier_id=$1 AND status<>'draft'", [req.params.id]);
    if (used.n) {
      await db.q('UPDATE suppliers SET active=FALSE WHERE id=$1', [req.params.id]);
      flash(req, 'ok', 'Supplier has past orders, so it was deactivated instead of deleted.');
    } else {
      await db.q('DELETE FROM suppliers WHERE id=$1', [req.params.id]);
      flash(req, 'ok', 'Supplier deleted.');
    }
    res.redirect('/admin/suppliers');
  } catch (e) { next(e); }
});

/* ---------------- Ship-to addresses ---------------- */
router.get('/addresses', async (req, res, next) => {
  try {
    const addresses = await db.all(`SELECT a.*, (SELECT COUNT(*)::int FROM orders o WHERE o.ship_to_id=a.id AND o.status <> 'draft') AS n_orders,
        (SELECT string_agg(u.name, ', ' ORDER BY u.name) FROM users u WHERE u.default_ship_to_id=a.id AND u.active) AS user_names
      FROM ship_addresses a ORDER BY a.active DESC, a.is_default DESC, a.sort, lower(a.name)`);
    res.render('admin/addresses', { title: 'Ship-to addresses', addresses });
  } catch (e) { next(e); }
});
router.get('/addresses/new', (req, res) => res.render('admin/address', { title: 'New ship-to address', a: { active: true }, isNew: true }));
router.get('/addresses/:id', async (req, res, next) => {
  try {
    const a = await db.one('SELECT * FROM ship_addresses WHERE id=$1', [req.params.id]);
    if (!a) return next();
    res.render('admin/address', { title: a.name, a, isNew: false });
  } catch (e) { next(e); }
});
router.post('/addresses/:id', async (req, res, next) => {
  try {
    const b = req.body;
    const name = String(b.name || '').trim(); const address = String(b.address || '').trim();
    const isNew = req.params.id === 'new';
    if (!name || !address) {
      res.locals.flash = { type: 'error', msg: 'Enter a name and the address.' };
      return res.render('admin/address', { title: isNew ? 'New ship-to address' : name, a: { ...b, id: isNew ? null : req.params.id, is_default: bool(b.is_default), active: bool(b.active) }, isNew });
    }
    const vals = [name, address, String(b.contact || '').trim() || null, String(b.phone || '').trim() || null, String(b.notes || '').trim() || null,
      bool(b.is_default), isNew ? true : bool(b.active), parseInt(b.sort, 10) || 0];
    let id = req.params.id;
    if (isNew) {
      id = (await db.one('INSERT INTO ship_addresses(name,address,contact,phone,notes,is_default,active,sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', vals)).id;
    } else {
      await db.q('UPDATE ship_addresses SET name=$1,address=$2,contact=$3,phone=$4,notes=$5,is_default=$6,active=$7,sort=$8 WHERE id=$9', [...vals, id]);
    }
    if (bool(b.is_default)) await db.q('UPDATE ship_addresses SET is_default=FALSE WHERE id<>$1', [id]);
    flash(req, 'ok', `Saved "${name}".`);
    res.redirect('/admin/addresses');
  } catch (e) { next(e); }
});
router.post('/addresses/:id/default', async (req, res, next) => {
  try {
    await db.q('UPDATE ship_addresses SET is_default=(id=$1), active=CASE WHEN id=$1 THEN TRUE ELSE active END', [req.params.id]);
    flash(req, 'ok', 'Default ship-to address updated.');
    res.redirect('/admin/addresses');
  } catch (e) { next(e); }
});
router.post('/addresses/:id/delete', async (req, res, next) => {
  try {
    const a = await db.one('DELETE FROM ship_addresses WHERE id=$1 RETURNING name', [req.params.id]);
    flash(req, 'ok', a ? `Removed "${a.name}". Past orders keep the address they were sent to.` : 'Address removed.');
    res.redirect('/admin/addresses');
  } catch (e) { next(e); }
});

/* ---------------- Users ---------------- */
router.get('/users', async (req, res, next) => {
  try {
    const users = await db.all(`SELECT u.id, u.name, u.email, u.role, u.active, u.created_at, u.last_login_at,
        (SELECT a.name FROM ship_addresses a WHERE a.id=u.default_ship_to_id) AS ship_name,
        (SELECT COUNT(*)::int FROM orders o WHERE o.created_by=u.id AND o.status <> 'draft') AS orders
      FROM users u ORDER BY u.active DESC, u.role, lower(u.name)`);
    res.render('admin/users', { title: 'Users', users });
  } catch (e) { next(e); }
});
const activeAddresses = () => db.all('SELECT id, name, is_default FROM ship_addresses WHERE active ORDER BY is_default DESC, sort, lower(name)');
const shipId = async (v) => { const id = parseInt(v, 10); return id && (await db.one('SELECT id FROM ship_addresses WHERE id=$1', [id])) ? id : null; };
router.get('/users/new', async (req, res, next) => {
  try { res.render('admin/user', { title: 'Add user', u: { role: 'user', active: true }, isNew: true, addresses: await activeAddresses() }); } catch (e) { next(e); }
});
router.get('/users/:id', async (req, res, next) => {
  try {
    const u = await db.one('SELECT id, name, email, role, active, created_at, last_login_at, default_ship_to_id FROM users WHERE id=$1', [req.params.id]);
    if (!u) return next();
    res.render('admin/user', { title: u.name, u, isNew: false, addresses: await activeAddresses() });
  } catch (e) { next(e); }
});
const cleanEmail = (e) => String(e || '').toLowerCase().trim();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
router.post('/users', async (req, res, next) => {
  const { name, password, role } = req.body;
  const email = cleanEmail(req.body.email);
  const back = (msg) => { res.locals.flash = { type: 'error', msg }; activeAddresses().then((addresses) => res.render('admin/user', { title: 'Add user', u: { name, email, role, active: true, default_ship_to_id: parseInt(req.body.default_ship_to_id, 10) || null }, isNew: true, addresses })).catch(next); };
  try {
    if (!String(name || '').trim()) return back('Enter the person\'s name.');
    if (!validEmail(email)) return back('Enter a valid email address.');
    if (!password || password.length < 8) return back('The password must be at least 8 characters.');
    await db.q('INSERT INTO users(name,email,password_hash,role,default_ship_to_id) VALUES ($1,$2,$3,$4,$5)', [name.trim(), email, bcrypt.hashSync(password, 10), role === 'admin' ? 'admin' : 'user', await shipId(req.body.default_ship_to_id)]);
    flash(req, 'ok', `Added ${name.trim()}. They can sign in with ${email} and the password you set.`);
    res.redirect('/admin/users');
  } catch (e) {
    if (e.code === '23505') return back('Someone already uses that email address.');
    next(e);
  }
});
router.post('/users/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const u = await db.one('SELECT * FROM users WHERE id=$1', [id]);
    if (!u) return next();
    const name = String(req.body.name || '').trim() || u.name;
    const email = cleanEmail(req.body.email) || u.email;
    const role = req.body.role === 'admin' ? 'admin' : 'user';
    const active = bool(req.body.active);
    const { password } = req.body;
    const fail = (msg) => { flash(req, 'error', msg); res.redirect(`/admin/users/${id}`); };
    if (id === req.user.id && (role !== 'admin' || !active)) return fail("You can't remove your own admin access or turn off your own account.");
    if (!validEmail(email)) return fail('Enter a valid email address.');
    if (password && password.length < 8) return fail('The new password must be at least 8 characters.');
    if (u.role === 'admin' && (role !== 'admin' || !active)) {
      const others = await db.one("SELECT COUNT(*)::int AS n FROM users WHERE role='admin' AND active AND id<>$1", [id]);
      if (!others.n) return fail('There must be at least one active admin.');
    }
    await db.q('UPDATE users SET name=$1, email=$2, role=$3, active=$4, default_ship_to_id=$5 WHERE id=$6', [name, email, role, active, await shipId(req.body.default_ship_to_id), id]);
    if (password) await db.q('UPDATE users SET password_hash=$1 WHERE id=$2', [bcrypt.hashSync(password, 10), id]);
    flash(req, 'ok', `Saved ${name}.${password ? ' Their password was changed.' : ''}`);
    res.redirect('/admin/users');
  } catch (e) {
    if (e.code === '23505') { flash(req, 'error', 'Someone else already uses that email address.'); return res.redirect(`/admin/users/${req.params.id}`); }
    next(e);
  }
});

/* ---------------- Catalog: profiles, trim pieces, colors, finishes ---------------- */
router.get('/options', async (req, res, next) => {
  try {
    const opts = await db.all(`SELECT o.*, CASE WHEN o.type IN ('profile','trim') THEN
        (SELECT COUNT(*)::int FROM style_items i WHERE i.part=o.name AND i.kind = CASE WHEN o.type='profile' THEN 'metal' ELSE 'trim' END) END AS used
      FROM options o ORDER BY type, ${byName('o.name')}`);
    const lists = {};
    Object.keys(CATALOG_TYPES).forEach((t) => { lists[t] = opts.filter((o) => o.type === t); });
    res.render('admin/options', { title: 'Catalog', lists, TYPES: CATALOG_TYPES });
  } catch (e) { next(e); }
});
router.post('/options', async (req, res, next) => {
  try {
    const type = CATALOG_TYPES[req.body.type] ? req.body.type : 'color';
    const names = String(req.body.names || '').split(/\n/).map((s) => s.trim()).filter(Boolean);
    const m = await db.one('SELECT COALESCE(MAX(sort),0) AS m FROM options WHERE type=$1', [type]);
    let s = Number(m.m);
    for (const n of names) await db.q('INSERT INTO options(type,name,sort) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [type, n, ++s]);
    flash(req, 'ok', `Added ${names.length} ${CATALOG_TYPES[type].one}(s).`);
    res.redirect('/admin/options#' + type);
  } catch (e) { next(e); }
});
router.post('/options/:id', async (req, res, next) => {
  try {
    const o = await db.one('SELECT * FROM options WHERE id=$1', [req.params.id]);
    if (!o) return next();
    if (req.body.action === 'delete') {
      await db.q('DELETE FROM options WHERE id=$1', [o.id]);
      flash(req, 'ok', `Removed "${o.name}" from the list. Material lists that use it are unchanged.`);
    } else {
      const name = String(req.body.name || '').trim() || o.name;
      await db.q('UPDATE options SET name=$1, active=$2 WHERE id=$3', [name, bool(req.body.active), o.id]);
      if (name !== o.name && (o.type === 'profile' || o.type === 'trim')) {
        const r = await db.q('UPDATE style_items SET part=$1 WHERE part=$2 AND kind=$3', [name, o.name, o.type === 'profile' ? 'metal' : 'trim']);
        flash(req, 'ok', `Renamed to "${name}" and updated ${r.rowCount} material line(s).`);
      }
    }
    res.redirect('/admin/options#' + o.type);
  } catch (e) {
    if (e.code === '23505') { flash(req, 'error', 'That name is already in the list.'); return res.redirect('/admin/options'); }
    next(e);
  }
});


/* ---------------- Settings ---------------- */
router.get('/settings', async (req, res, next) => {
  try {
    const logo = await db.getLogo();
    res.render('admin/settings', { title: 'Settings', s: await db.getSettings(), logo: logo ? { filename: logo.filename, v: new Date(logo.updated_at).getTime() } : null });
  } catch (e) { next(e); }
});
router.post('/settings', async (req, res, next) => {
  try {
    const b = { ...req.body };
    b.smtp_secure = bool(b.smtp_secure) ? 'true' : 'false';
    b.bcc_company = bool(b.bcc_company) ? 'true' : 'false';
    b.cc_user = bool(b.cc_user) ? 'true' : 'false';
    b.logo_hide_name = bool(b.logo_hide_name) ? 'true' : 'false';
    if (!b.smtp_pass) delete b.smtp_pass; // blank = keep existing
    if (!b.resend_api_key) delete b.resend_api_key;
    if (b.po_next && !/^\d+$/.test(b.po_next)) { flash(req, 'error', 'Next PO number must be a whole number.'); return res.redirect('/admin/settings'); }
    await db.saveSettings(b);
    flash(req, 'ok', 'Settings saved.');
    res.redirect('/admin/settings');
  } catch (e) { next(e); }
});
/* ---- Company logo (printed on POs) ---- */
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
router.get('/logo', async (req, res, next) => {
  try {
    const l = await db.getLogo();
    if (!l) return res.status(404).end();
    res.set('Content-Type', l.mime); res.set('Cache-Control', 'no-cache');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"); // SVGs can't run scripts
    res.send(l.data);
  } catch (e) { next(e); }
});
router.post('/settings/logo', (req, res, next) => logoUpload.single('logo')(req, res, (err) => {
  if (err) { flash(req, 'error', err.code === 'LIMIT_FILE_SIZE' ? 'The logo must be 5 MB or smaller.' : err.message); return res.redirect('/admin/settings#logo'); }
  next();
}), async (req, res, next) => {
  try {
    const f = req.file;
    if (!f) { flash(req, 'error', 'Choose a logo image to upload.'); return res.redirect('/admin/settings#logo'); }
    const mime = drawings.sniffMime(f.buffer, f.mimetype);
    if (!['image/png', 'image/jpeg', 'image/svg+xml'].includes(mime)) { flash(req, 'error', 'Upload the logo as an SVG, PNG or JPG image. (Export it in one of those formats from your design program if it is a PDF, AI or other file.)'); return res.redirect('/admin/settings#logo'); }
    // Make sure the PDF library can draw it before saving
    try {
      const PDFDocument = require('pdfkit');
      const doc = new PDFDocument();
      if (mime === 'image/svg+xml') {
        let warned = null;
        require('svg-to-pdfkit')(doc, f.buffer.toString('utf8'), 0, 0, { width: 200, height: 80, assumePt: true, warningCallback: (w) => { warned = warned || w; } });
      } else doc.openImage(f.buffer);
    } catch (e) { flash(req, 'error', `That image couldn't be read (${e.message}). Try exporting it again as SVG or PNG.`); return res.redirect('/admin/settings#logo'); }
    await db.setLogo(drawings.safeName(f.originalname, mime), mime, f.buffer);
    flash(req, 'ok', 'Logo uploaded. It will appear on new purchase orders.');
    res.redirect('/admin/settings#logo');
  } catch (e) { next(e); }
});
router.post('/settings/logo/delete', async (req, res, next) => {
  try { await db.deleteLogo(); flash(req, 'ok', 'Logo removed.'); res.redirect('/admin/settings#logo'); } catch (e) { next(e); }
});

router.post('/settings/test-email', async (req, res) => {
  try {
    const s = await db.getSettings();
    const to = req.body.to || req.user.email;
    await sendMail(s, { to, subject: `Test email from ${s.company_name}`, text: 'Your metal ordering app can send email. 🎉' });
    flash(req, 'ok', `Test email sent to ${to}.`);
  } catch (e) { flash(req, 'error', 'Test email failed: ' + e.message); }
  res.redirect('/admin/settings#email');
});

module.exports = router;
