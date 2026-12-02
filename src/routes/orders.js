const express = require('express');
const db = require('../db');
const { requireLogin, requireAdmin, flash } = require('../auth');
const { buildPoPdf } = require('../pdf');
const { parseLength } = require('../units');
const { placeOrder, trySend, supplierSnapshot, orderForPdf, sizeDrawings, STATUS_LABELS } = require('../orders');
const { getCatalog } = require('../catalog');
const drawings = require('../drawings');
const router = express.Router();

router.use(requireLogin);

router.get('/', async (req, res, next) => {
  try {
    const recent = await db.all(`SELECT o.id, o.po_number, o.status, o.style_name, o.size_label, o.color, o.job_name, o.placed_at, o.created_at,
        o.supplier_snapshot->>'name' AS supplier_name, s.name AS supplier_live
      FROM orders o LEFT JOIN suppliers s ON s.id=o.supplier_id ORDER BY COALESCE(o.placed_at, o.created_at) DESC LIMIT 10`);
    const stats = await db.one(`SELECT
        COUNT(*) FILTER (WHERE status IN ('placed','sent','received') AND placed_at >= date_trunc('month', now()))::int AS month_orders,
        COUNT(*) FILTER (WHERE status='draft')::int AS drafts,
        COUNT(*) FILTER (WHERE email_status='failed' AND status <> 'cancelled')::int AS failed,
        COUNT(*) FILTER (WHERE status='sent')::int AS open_orders
      FROM orders`);
    res.render('home', { title: 'Dashboard', recent, stats, STATUS_LABELS });
  } catch (e) { next(e); }
});

async function formData() {
  const styles = await db.all('SELECT id, name, description, supplier_id FROM styles WHERE active ORDER BY sort, name');
  const sizes = await db.all(`SELECT z.id, z.style_id, z.label, (SELECT COUNT(*)::int FROM style_items i WHERE i.size_id=z.id) AS n
    FROM sizes z JOIN styles s ON s.id=z.style_id WHERE s.active ORDER BY z.sort, z.label`);
  const suppliers = await db.all('SELECT id, name, email, is_default FROM suppliers WHERE active ORDER BY is_default DESC, name');
  const colors = await db.all("SELECT name FROM options WHERE type='color' AND active ORDER BY sort, name");
  const finishes = await db.all("SELECT name FROM options WHERE type='finish' AND active ORDER BY sort, name");
  const settings = await db.getSettings();
  const catalog = await getCatalog();
  return { styles, sizes, suppliers, colors: colors.map((c) => c.name), finishes: finishes.map((f) => f.name), settings, catalog };
}

router.get('/orders/new', async (req, res, next) => {
  try {
    const data = await formData();
    let draft = null;
    if (req.query.draft) draft = await db.one("SELECT * FROM orders WHERE id=$1 AND status='draft'", [req.query.draft]);
    res.render('order_form', { title: draft ? 'Edit order' : 'New order', ...data, draft });
  } catch (e) { next(e); }
});

router.get('/api/sizes/:id/items', async (req, res, next) => {
  try {
    const items = await db.all('SELECT kind, part, length_in::float AS length_in, qty, note FROM style_items WHERE size_id=$1 ORDER BY kind, sort, id', [req.params.id]);
    const files = await db.all('SELECT id, filename, mime FROM size_drawings WHERE size_id=$1 AND data IS NOT NULL ORDER BY id', [req.params.id]);
    res.json({ items, drawings: files });
  } catch (e) { next(e); }
});

function cleanItems(raw, unit) {
  let list = [];
  try { list = JSON.parse(raw || '[]'); } catch { list = []; }
  return list.map((it) => {
    const len = typeof it.length_in === 'number' ? it.length_in : parseLength(it.length, unit);
    return {
      kind: it.kind === 'trim' ? 'trim' : 'metal',
      part: String(it.part || '').trim().slice(0, 200),
      length_in: isFinite(len) && len > 0 ? Math.round(len * 10000) / 10000 : 0,
      qty: Math.max(0, parseInt(it.qty, 10) || 0),
      note: String(it.note || '').trim().slice(0, 120),
    };
  }).filter((it) => it.part);
}

router.post('/orders/preview', async (req, res, next) => {
  try {
    const b = req.body;
    const settings = await db.getSettings();
    const style = b.style_id ? await db.one('SELECT * FROM styles WHERE id=$1', [b.style_id]) : null;
    const size = b.size_id ? await db.one('SELECT * FROM sizes WHERE id=$1 AND style_id=$2', [b.size_id, b.style_id]) : null;
    const sup = b.supplier_id ? await db.one('SELECT * FROM suppliers WHERE id=$1', [b.supplier_id]) : null;
    if (!style || !size) { flash(req, 'error', 'Please choose a shed style and size.'); return res.redirect('/orders/new' + (b.id ? '?draft=' + b.id : '')); }
    const items = cleanItems(b.items_json, settings.length_default_unit);
    const vals = [style.id, size.id, style.name, size.label, sup ? sup.id : null, supplierSnapshot(sup), b.color || null,
      null, b.finish || null, (b.job_name || '').trim() || null, (b.ship_to || '').trim() || null,
      b.needed_by || null, (b.notes || '').trim() || null, JSON.stringify(items), b.attach_drawings === 'on'];
    let id = b.id;
    if (id && await db.one("SELECT id FROM orders WHERE id=$1 AND status='draft'", [id])) {
      await db.q(`UPDATE orders SET style_id=$1,size_id=$2,style_name=$3,size_label=$4,supplier_id=$5,supplier_snapshot=$6,color=$7,
        trim_color=$8,finish=$9,job_name=$10,ship_to=$11,needed_by=$12,notes=$13,items=$14,attach_drawings=$15,updated_at=now() WHERE id=$16`, [...vals, id]);
    } else {
      const r = await db.one(`INSERT INTO orders(style_id,size_id,style_name,size_label,supplier_id,supplier_snapshot,color,trim_color,finish,
        job_name,ship_to,needed_by,notes,items,attach_drawings,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`, [...vals, req.user.id]);
      id = r.id;
    }
    res.redirect(`/orders/${id}/preview`);
  } catch (e) { next(e); }
});

async function getOrder(id) {
  return db.one(`SELECT o.*, u.name AS created_by_name, (o.pdf IS NOT NULL) AS has_pdf FROM orders o
    LEFT JOIN users u ON u.id=o.created_by WHERE o.id=$1`, [id]);
}

router.get('/orders/:id/preview', async (req, res, next) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) return next();
    if (order.status !== 'draft') return res.redirect(`/orders/${order.id}`);
    const settings = await db.getSettings();
    const problems = [];
    if (!order.supplier_id) problems.push('No supplier selected.');
    else if (!(order.supplier_snapshot || {}).email) problems.push('The selected supplier has no email address.');
    if (!order.color) problems.push('No color selected.');
    if (!order.finish) problems.push('No finish selected.');
    if (!order.items.some((i) => i.qty > 0)) problems.push('No items have a quantity.');
    const peek = `${settings.po_prefix}${settings.po_next}`;
    const sizeFiles = await db.all('SELECT id, filename, mime FROM size_drawings WHERE size_id=$1 AND data IS NOT NULL ORDER BY id', [order.size_id || 0]);
    res.render('order_preview', { title: 'Preview purchase order', order, problems, peek, settings, files: order.attach_drawings ? sizeFiles : [], sizeFiles });
  } catch (e) { next(e); }
});

router.get('/orders/:id/pdf', async (req, res, next) => {
  try {
    const order = await db.one('SELECT * FROM orders WHERE id=$1', [req.params.id]);
    if (!order) return next();
    let pdf = order.pdf;
    if (!pdf) {
      const files = order.attach_drawings ? await sizeDrawings(order.size_id) : [];
      pdf = await buildPoPdf(await orderForPdf(order), await db.getSettings(), { draft: true, drawings: files });
    }
    const name = `${order.po_number || 'PO-preview-' + order.id}.pdf`;
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
    res.set('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (e) { next(e); }
});

router.post('/orders/:id/place', async (req, res, next) => {
  try {
    const r = await placeOrder(req.params.id, req.user);
    if (r.emailed) flash(req, 'ok', `Order ${r.order.po_number} placed and emailed to ${r.to}.`);
    else flash(req, 'error', `Order ${r.order.po_number} was saved, but the email failed: ${r.error}. Fix email settings and click "Resend email".`);
    res.redirect(`/orders/${req.params.id}`);
  } catch (e) {
    flash(req, 'error', e.message);
    res.redirect(`/orders/${req.params.id}/preview`);
  }
});

router.post('/orders/:id/resend', async (req, res, next) => {
  try {
    const order = await db.one("SELECT * FROM orders WHERE id=$1 AND pdf IS NOT NULL", [req.params.id]);
    if (!order) return next();
    const r = await trySend(order, await db.getSettings(), req.user);
    flash(req, r.emailed ? 'ok' : 'error', r.emailed ? `Emailed ${order.po_number} to ${r.to}.` : `Email failed: ${r.error}`);
    res.redirect(`/orders/${order.id}`);
  } catch (e) { next(e); }
});

router.post('/orders/:id/duplicate', async (req, res, next) => {
  try {
    const o = await db.one('SELECT * FROM orders WHERE id=$1', [req.params.id]);
    if (!o) return next();
    const r = await db.one(`INSERT INTO orders(style_id,size_id,style_name,size_label,supplier_id,supplier_snapshot,color,trim_color,finish,
      job_name,ship_to,notes,items,attach_drawings,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [o.style_id, o.size_id, o.style_name, o.size_label, o.supplier_id, o.supplier_snapshot, o.color, null, o.finish,
      o.job_name, o.ship_to, o.notes, JSON.stringify(o.items), o.attach_drawings, req.user.id]);
    flash(req, 'ok', `Copied ${o.po_number || 'order'} into a new draft.`);
    res.redirect(`/orders/new?draft=${r.id}`);
  } catch (e) { next(e); }
});

router.post('/orders/:id/status', async (req, res, next) => {
  try {
    const st = req.body.status;
    if (!['sent', 'received', 'cancelled', 'placed'].includes(st)) return res.redirect(`/orders/${req.params.id}`);
    if (st === 'cancelled' && req.user.role !== 'admin') { flash(req, 'error', 'Only admins can cancel orders.'); return res.redirect(`/orders/${req.params.id}`); }
    await db.q("UPDATE orders SET status=$1, updated_at=now() WHERE id=$2 AND status <> 'draft'", [st, req.params.id]);
    flash(req, 'ok', `Status updated to ${STATUS_LABELS[st]}.`);
    res.redirect(`/orders/${req.params.id}`);
  } catch (e) { next(e); }
});

router.post('/orders/:id/delete', async (req, res, next) => {
  try {
    const o = await db.one('SELECT id, status, created_by FROM orders WHERE id=$1', [req.params.id]);
    if (!o) return next();
    if (o.status !== 'draft' && req.user.role !== 'admin') { flash(req, 'error', 'Only drafts can be deleted.'); return res.redirect(`/orders/${o.id}`); }
    await db.q('DELETE FROM orders WHERE id=$1', [o.id]);
    flash(req, 'ok', o.status === 'draft' ? 'Draft discarded.' : 'Order deleted.');
    res.redirect('/orders');
  } catch (e) { next(e); }
});

router.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) return next();
    if (order.status === 'draft') return res.redirect(`/orders/${order.id}/preview`);
    const files = await db.all('SELECT id, filename, mime FROM order_files WHERE order_id=$1 ORDER BY id', [order.id]);
    res.render('order_view', { title: order.po_number, order, files, STATUS_LABELS });
  } catch (e) { next(e); }
});

router.get('/drawings/:id', async (req, res, next) => {
  try {
    const d = await db.one('SELECT filename, mime, data FROM size_drawings WHERE id=$1 AND data IS NOT NULL', [req.params.id]);
    if (!d) return next();
    drawings.sendFile(res, d, req.query.download);
  } catch (e) { next(e); }
});

router.get('/orders/:id/files/:fid', async (req, res, next) => {
  try {
    const f = await db.one('SELECT filename, mime, data FROM order_files WHERE id=$1 AND order_id=$2', [req.params.fid, req.params.id]);
    if (!f) return next();
    drawings.sendFile(res, f, req.query.download);
  } catch (e) { next(e); }
});

// Order history with filters
function orderFilters(qs) {
  const where = []; const p = [];
  const add = (sql, v) => { p.push(v); where.push(sql.replace('?', '$' + p.length)); };
  if (qs.status === 'draft') where.push("o.status='draft'");
  else if (qs.status) add('o.status = ?', qs.status);
  else where.push("o.status <> 'draft'");
  if (qs.supplier) add('o.supplier_id = ?', qs.supplier);
  if (qs.style) add('o.style_id = ?', qs.style);
  if (qs.from) add('COALESCE(o.placed_at,o.created_at) >= ?::date', qs.from);
  if (qs.to) add("COALESCE(o.placed_at,o.created_at) < (?::date + interval '1 day')", qs.to);
  if (qs.q) add("(o.po_number ILIKE ? OR o.job_name ILIKE $X OR o.style_name ILIKE $X OR o.color ILIKE $X OR o.supplier_snapshot->>'name' ILIKE $X)".replace(/\$X/g, '$' + (p.length + 1)), '%' + qs.q + '%');
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', p };
}

router.get('/orders', async (req, res, next) => {
  try {
    const qs = req.query;
    const { where, p } = orderFilters(qs);
    const page = Math.max(1, parseInt(qs.page, 10) || 1);
    const per = 50;
    const total = (await db.one(`SELECT COUNT(*)::int AS n FROM orders o ${where}`, p)).n;
    const orders = await db.all(`SELECT o.id, o.po_number, o.status, o.style_name, o.size_label, o.color, o.finish, o.job_name,
        o.placed_at, o.created_at, o.email_status, o.supplier_snapshot->>'name' AS supplier_name, u.name AS created_by_name,
        (SELECT COALESCE(SUM((i->>'qty')::int),0) FROM jsonb_array_elements(o.items) i) AS pieces,
        (SELECT COALESCE(SUM((i->>'qty')::numeric * (i->>'length_in')::numeric)/12,0) FROM jsonb_array_elements(o.items) i) AS lf
      FROM orders o LEFT JOIN users u ON u.id=o.created_by ${where}
      ORDER BY COALESCE(o.placed_at,o.created_at) DESC LIMIT ${per} OFFSET ${(page - 1) * per}`, p);
    const suppliers = await db.all('SELECT id, name FROM suppliers ORDER BY name');
    const styles = await db.all('SELECT id, name FROM styles ORDER BY name');
    res.render('orders', { title: 'Purchase orders', orders, qs, suppliers, styles, page, pages: Math.ceil(total / per) || 1, total, STATUS_LABELS });
  } catch (e) { next(e); }
});

module.exports = router;
module.exports.orderFilters = orderFilters;
