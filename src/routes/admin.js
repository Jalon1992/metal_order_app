const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { parse } = require('csv-parse/sync');
const db = require('../db');
const { requireAdmin, flash } = require('../auth');
const { parseLength, formatLength } = require('../units');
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
      FROM styles s LEFT JOIN suppliers sp ON sp.id=s.supplier_id ORDER BY s.sort, s.name`);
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
      FROM sizes z WHERE style_id=$1 ORDER BY sort, label`, [style.id]);
    const suppliers = await db.all('SELECT id, name FROM suppliers WHERE active ORDER BY name');
    res.render('admin/style', { title: style.name, style, sizes, suppliers });
  } catch (e) { next(e); }
});

router.post('/styles/:id', async (req, res, next) => {
  try {
    const b = req.body;
    await db.q('UPDATE styles SET name=$1, description=$2, supplier_id=$3, active=$4, sort=$5 WHERE id=$6',
      [String(b.name).trim(), b.description || null, b.supplier_id || null, bool(b.active), parseInt(b.sort, 10) || 0, req.params.id]);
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
      WHERE z.id <> $1 AND EXISTS (SELECT 1 FROM style_items i WHERE i.size_id=z.id) ORDER BY s.name, z.sort, z.label`, [size.id]);
    const settings = await db.getSettings();
    res.render('admin/size', { title: `${size.style_name} ${size.label}`, size, items, others, settings, formatLength });
  } catch (e) { next(e); }
});

router.post('/sizes/:id', async (req, res, next) => {
  const client = await db.pool.connect();
  try {
    const size = await db.one('SELECT * FROM sizes WHERE id=$1', [req.params.id]);
    if (!size) return next();
    const settings = await db.getSettings();
    const b = req.body;
    const kinds = arr(b.kind), parts = arr(b.part), lens = arr(b.length), qtys = arr(b.qty);
    const errors = [];
    const rows = [];
    parts.forEach((part, i) => {
      part = String(part || '').trim();
      if (!part) return;
      let len = 0;
      if (String(lens[i] || '').trim()) {
        len = parseLength(lens[i], settings.length_default_unit);
        if (!isFinite(len)) { errors.push(`Row ${i + 1}: can't read length "${lens[i]}"`); len = 0; }
      }
      rows.push({ kind: kinds[i] === 'trim' ? 'trim' : 'metal', part, len, qty: Math.max(0, parseInt(qtys[i], 10) || 0) });
    });
    await client.query('BEGIN');
    await client.query('UPDATE sizes SET label=$1, sort=$2 WHERE id=$3', [String(b.label || size.label).trim(), parseInt(b.sort, 10) || 0, size.id]);
    await client.query('DELETE FROM style_items WHERE size_id=$1', [size.id]);
    let s = 0;
    for (const r of rows) await client.query('INSERT INTO style_items(size_id,kind,part,length_in,qty,sort) VALUES ($1,$2,$3,$4,$5,$6)', [size.id, r.kind, r.part, r.len, r.qty, s++]);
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
    await db.q('INSERT INTO style_items(size_id,kind,part,length_in,qty,sort) SELECT $1,kind,part,length_in,qty,sort FROM style_items WHERE size_id=$2', [req.params.id, from]);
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

/* ---------------- CSV import / export ---------------- */
const pick = (row, names) => { for (const n of names) if (row[n] !== undefined && row[n] !== '') return String(row[n]).trim(); return ''; };

router.get('/import', async (req, res, next) => {
  try {
    const styles = await db.all('SELECT id, name FROM styles ORDER BY name');
    res.render('admin/import', { title: 'Import metal & trim', styles, result: null, selected: req.query.style || '' });
  } catch (e) { next(e); }
});

router.get('/import/template.csv', (req, res) => {
  res.set('Content-Type', 'text/csv');
  res.set('Content-Disposition', 'attachment; filename="metal-trim-template.csv"');
  res.send(toCsv(['style', 'size', 'type', 'part', 'length', 'qty'], [
    ['Lofted Barn', '10x12', 'metal', '29ga PBR roof panel', `12' 6"`, 14],
    ['Lofted Barn', '10x12', 'metal', '29ga PBR wall panel', `8' 0"`, 24],
    ['Lofted Barn', '10x12', 'trim', 'Ridge cap', `10' 6"`, 2],
    ['Lofted Barn', '10x12', 'trim', 'Corner trim', `8' 0"`, 4],
    ['Lofted Barn', '10x12', 'trim', 'Pancake screws (bag of 250)', '', 2],
  ]));
});

router.post('/import', upload.single('file'), async (req, res, next) => {
  const client = await db.pool.connect();
  try {
    const styles = await db.all('SELECT id, name FROM styles ORDER BY name');
    if (!req.file) { flash(req, 'error', 'Choose a CSV file to upload.'); return res.redirect('/admin/import'); }
    const settings = await db.getSettings();
    const unit = req.body.unit || settings.length_default_unit;
    const fixedStyle = req.body.style_id ? styles.find((s) => String(s.id) === String(req.body.style_id)) : null;
    const replace = req.body.mode !== 'append';
    let records;
    try {
      records = parse(req.file.buffer.toString('utf8').replace(/^﻿/, ''), {
        columns: (h) => h.map((c) => String(c).trim().toLowerCase().replace(/[^a-z]/g, '')), skip_empty_lines: true, trim: true, relax_column_count: true, relax_quotes: true,
      });
    } catch (e) { flash(req, 'error', 'Could not read CSV: ' + e.message); return res.redirect('/admin/import'); }

    const errors = []; const good = [];
    records.forEach((r, i) => {
      const line = i + 2;
      const style = fixedStyle ? fixedStyle.name : pick(r, ['style', 'shedstyle', 'model']);
      const size = pick(r, ['size', 'shedsize', 'dimensions']);
      const typeRaw = pick(r, ['type', 'kind', 'category']).toLowerCase();
      const part = pick(r, ['part', 'description', 'item', 'name', 'partdescription']);
      const lenRaw = pick(r, ['length', 'len', 'lengthin', 'lengthft', 'cutlength']);
      const qty = parseInt(pick(r, ['qty', 'quantity', 'count', 'pcs']), 10);
      if (!style || !size || !part) return errors.push(`Line ${line}: style, size and part are required`);
      const kind = typeRaw.startsWith('t') ? 'trim' : typeRaw.startsWith('m') || typeRaw.startsWith('p') || !typeRaw ? 'metal' : null;
      if (!kind) return errors.push(`Line ${line}: type must be "metal" or "trim"`);
      let len = 0;
      if (lenRaw) { len = parseLength(lenRaw, unit); if (!isFinite(len)) return errors.push(`Line ${line}: can't read length "${lenRaw}"`); }
      if (!(qty >= 0)) return errors.push(`Line ${line}: qty must be a whole number`);
      good.push({ style, size, kind, part, len, qty });
    });

    let createdStyles = 0, createdSizes = 0, inserted = 0;
    if (good.length && (errors.length === 0 || req.body.skip_errors)) {
      await client.query('BEGIN');
      const sizeIds = new Map();
      const cleared = new Set();
      const sortBySize = new Map();
      for (const g of good) {
        const key = g.style.toLowerCase() + '|' + g.size.toLowerCase();
        let sizeId = sizeIds.get(key);
        if (!sizeId) {
          let st = (await client.query('SELECT id FROM styles WHERE lower(name)=lower($1)', [g.style])).rows[0];
          if (!st) { st = (await client.query('INSERT INTO styles(name) VALUES ($1) RETURNING id', [g.style])).rows[0]; createdStyles++; }
          let sz = (await client.query('SELECT id FROM sizes WHERE style_id=$1 AND lower(label)=lower($2)', [st.id, g.size])).rows[0];
          if (!sz) {
            const m = (await client.query('SELECT COALESCE(MAX(sort),0)+1 AS s FROM sizes WHERE style_id=$1', [st.id])).rows[0].s;
            sz = (await client.query('INSERT INTO sizes(style_id,label,sort) VALUES ($1,$2,$3) RETURNING id', [st.id, g.size, m])).rows[0]; createdSizes++;
          }
          sizeId = sz.id; sizeIds.set(key, sizeId);
          if (replace && !cleared.has(sizeId)) { await client.query('DELETE FROM style_items WHERE size_id=$1', [sizeId]); cleared.add(sizeId); }
          const m = (await client.query('SELECT COALESCE(MAX(sort),-1)+1 AS s FROM style_items WHERE size_id=$1', [sizeId])).rows[0].s;
          sortBySize.set(sizeId, Number(m));
        }
        const s = sortBySize.get(sizeId); sortBySize.set(sizeId, s + 1);
        await client.query('INSERT INTO style_items(size_id,kind,part,length_in,qty,sort) VALUES ($1,$2,$3,$4,$5,$6)', [sizeId, g.kind, g.part, g.len, g.qty, s]);
        inserted++;
      }
      await client.query('COMMIT');
    }
    const result = { total: records.length, inserted, createdStyles, createdSizes, errors, aborted: errors.length > 0 && !req.body.skip_errors };
    res.render('admin/import', { title: 'Import metal & trim', styles, result, selected: req.body.style_id || '' });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); next(e); } finally { client.release(); }
});

router.get('/export.csv', async (req, res, next) => {
  try {
    const rows = await db.all(`SELECT s.name AS style, z.label AS size, i.kind, i.part, i.length_in, i.qty FROM style_items i
      JOIN sizes z ON z.id=i.size_id JOIN styles s ON s.id=z.style_id ORDER BY s.sort, s.name, z.sort, z.label, i.kind, i.sort`);
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', 'attachment; filename="metal-trim-export.csv"');
    res.send(toCsv(['style', 'size', 'type', 'part', 'length', 'qty'], rows.map((r) => [r.style, r.size, r.kind, r.part, formatLength(r.length_in), r.qty])));
  } catch (e) { next(e); }
});

/* ---------------- Suppliers ---------------- */
router.get('/suppliers', async (req, res, next) => {
  try {
    const suppliers = await db.all(`SELECT s.*, (SELECT COUNT(*)::int FROM orders o WHERE o.supplier_id=s.id AND o.status<>'draft') AS n_orders
      FROM suppliers s ORDER BY active DESC, name`);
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

/* ---------------- Users ---------------- */
router.get('/users', async (req, res, next) => {
  try {
    const users = await db.all('SELECT id, name, email, role, active, created_at FROM users ORDER BY active DESC, name');
    res.render('admin/users', { title: 'Users', users });
  } catch (e) { next(e); }
});
router.post('/users', async (req, res, next) => {
  try {
    const { name, email, password, role } = req.body;
    if (!name || !email || !password || password.length < 8) { flash(req, 'error', 'Name, email and a password of at least 8 characters are required.'); return res.redirect('/admin/users'); }
    await db.q('INSERT INTO users(name,email,password_hash,role) VALUES ($1,$2,$3,$4)', [name.trim(), email.toLowerCase().trim(), bcrypt.hashSync(password, 10), role === 'admin' ? 'admin' : 'user']);
    flash(req, 'ok', `User ${email} added.`);
    res.redirect('/admin/users');
  } catch (e) {
    if (e.code === '23505') { flash(req, 'error', 'A user with that email already exists.'); return res.redirect('/admin/users'); }
    next(e);
  }
});
router.post('/users/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { name, email, role, password } = req.body;
    const active = bool(req.body.active);
    if (id === req.user.id && (role !== 'admin' || !active)) { flash(req, 'error', "You can't remove your own admin access or deactivate yourself."); return res.redirect('/admin/users'); }
    await db.q('UPDATE users SET name=$1, email=$2, role=$3, active=$4 WHERE id=$5', [name.trim(), email.toLowerCase().trim(), role === 'admin' ? 'admin' : 'user', active, id]);
    if (password) {
      if (password.length < 8) { flash(req, 'error', 'Password must be at least 8 characters.'); return res.redirect('/admin/users'); }
      await db.q('UPDATE users SET password_hash=$1 WHERE id=$2', [bcrypt.hashSync(password, 10), id]);
    }
    flash(req, 'ok', 'User updated.');
    res.redirect('/admin/users');
  } catch (e) {
    if (e.code === '23505') { flash(req, 'error', 'Another user already has that email.'); return res.redirect('/admin/users'); }
    next(e);
  }
});

/* ---------------- Colors & finishes ---------------- */
router.get('/options', async (req, res, next) => {
  try {
    const opts = await db.all('SELECT * FROM options ORDER BY type, sort, name');
    res.render('admin/options', { title: 'Colors & finishes', colors: opts.filter((o) => o.type === 'color'), finishes: opts.filter((o) => o.type === 'finish') });
  } catch (e) { next(e); }
});
router.post('/options', async (req, res, next) => {
  try {
    const type = req.body.type === 'finish' ? 'finish' : 'color';
    const names = String(req.body.names || '').split(/\n/).map((s) => s.trim()).filter(Boolean);
    const m = await db.one('SELECT COALESCE(MAX(sort),0) AS m FROM options WHERE type=$1', [type]);
    let s = Number(m.m);
    for (const n of names) await db.q('INSERT INTO options(type,name,sort) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [type, n, ++s]);
    flash(req, 'ok', `Added ${names.length} ${type}(s).`);
    res.redirect('/admin/options');
  } catch (e) { next(e); }
});
router.post('/options/:id', async (req, res, next) => {
  try {
    if (req.body.action === 'delete') await db.q('DELETE FROM options WHERE id=$1', [req.params.id]);
    else await db.q('UPDATE options SET name=$1, sort=$2, active=$3 WHERE id=$4', [String(req.body.name).trim(), parseInt(req.body.sort, 10) || 0, bool(req.body.active), req.params.id]);
    res.redirect('/admin/options');
  } catch (e) { next(e); }
});

/* ---------------- Settings ---------------- */
router.get('/settings', async (req, res, next) => {
  try { res.render('admin/settings', { title: 'Settings', s: await db.getSettings() }); } catch (e) { next(e); }
});
router.post('/settings', async (req, res, next) => {
  try {
    const b = { ...req.body };
    b.smtp_secure = bool(b.smtp_secure) ? 'true' : 'false';
    b.bcc_company = bool(b.bcc_company) ? 'true' : 'false';
    b.cc_user = bool(b.cc_user) ? 'true' : 'false';
    if (!b.smtp_pass) delete b.smtp_pass; // blank = keep existing
    if (!b.resend_api_key) delete b.resend_api_key;
    if (b.po_next && !/^\d+$/.test(b.po_next)) { flash(req, 'error', 'Next PO number must be a whole number.'); return res.redirect('/admin/settings'); }
    await db.saveSettings(b);
    flash(req, 'ok', 'Settings saved.');
    res.redirect('/admin/settings');
  } catch (e) { next(e); }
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
