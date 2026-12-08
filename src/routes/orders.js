const express = require('express');
const db = require('../db');
const { requireLogin, requireAdmin, flash } = require('../auth');
const { buildPoPdf } = require('../pdf');
const { parseLength } = require('../units');
const { emailPlan, renumberOrder, placeOrder, trySend, supplierSnapshot, orderForPdf, sizeDrawings, resolveShipTo, getAddresses, formatAddress, STATUS_LABELS } = require('../orders');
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
  const addresses = (await getAddresses()).map((a) => ({ ...a, text: formatAddress(a) }));
  return { styles, sizes, suppliers, colors: colors.map((c) => c.name), finishes: finishes.map((f) => f.name), settings, catalog, addresses };
}

/* ---------------- Custom orders ---------------- */
router.get('/orders/custom', async (req, res, next) => {
  try {
    const data = await formData();
    let draft = null; let files = [];
    if (req.query.draft) {
      draft = await db.one("SELECT * FROM orders WHERE id=$1 AND status='draft' AND order_type='custom'", [req.query.draft]);
      if (draft) files = (await db.all('SELECT id, filename, design FROM order_files WHERE order_id=$1 ORDER BY id', [draft.id]))
        .map((f) => ({ id: f.id, filename: f.filename, design: f.design, url: `/orders/${draft.id}/files/${f.id}` }));
    }
    res.render('custom_order', { title: draft ? 'Edit custom order' : 'Custom order', ...data, draft, files });
  } catch (e) { next(e); }
});

router.post('/orders/custom/preview', async (req, res, next) => {
  const client = await db.pool.connect();
  try {
    const b = req.body;
    const settings = await db.getSettings();
    const sup = b.supplier_id ? await db.one('SELECT * FROM suppliers WHERE id=$1', [b.supplier_id]) : null;
    const items = cleanItems(b.items_json, settings.length_default_unit);
    let drawingsIn = [];
    try { drawingsIn = JSON.parse(b.drawings_json || '[]'); } catch { drawingsIn = []; }
    if (!Array.isArray(drawingsIn)) drawingsIn = [];
    const ship = await resolveShipTo(b);
    const vals = [sup ? sup.id : null, supplierSnapshot(sup), b.color || null, b.finish || null, (b.job_name || '').trim() || null,
      ship.ship_to, b.needed_by || null, (b.notes || '').trim() || null, JSON.stringify(items), ship.ship_to_id];
    await client.query('BEGIN');
    let id = b.id && (await client.query("SELECT id FROM orders WHERE id=$1 AND status='draft' AND order_type='custom'", [b.id])).rows[0] ? b.id : null;
    if (id) {
      await client.query(`UPDATE orders SET supplier_id=$1, supplier_snapshot=$2, color=$3, finish=$4, job_name=$5, ship_to=$6, needed_by=$7,
        notes=$8, items=$9, ship_to_id=$10, updated_at=now() WHERE id=$11`, [...vals, id]);
    } else {
      id = (await client.query(`INSERT INTO orders(order_type, style_name, size_label, attach_drawings, supplier_id, supplier_snapshot, color, finish,
        job_name, ship_to, needed_by, notes, items, ship_to_id, created_by) VALUES ('custom','Custom order','',TRUE,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [...vals, req.user.id])).rows[0].id;
    }
    // Sync the order's drawings with what the form sent
    const keep = [];
    for (const dIn of drawingsIn.slice(0, 20)) {
      const design = drawings.cleanDesign(dIn.design);
      const fileId = parseInt(dIn.id, 10) || null;
      if (fileId && !dIn.png) { keep.push(fileId); continue; }
      if (!design) continue;
      const { mime, data } = drawings.fromDataUrl(dIn.png);
      const filename = drawings.safeName(design.title || 'Custom trim', mime);
      if (fileId) {
        const r = await client.query('UPDATE order_files SET filename=$1, mime=$2, data=$3, design=$4 WHERE id=$5 AND order_id=$6 RETURNING id', [filename, mime, data, design, fileId, id]);
        if (r.rowCount) { keep.push(fileId); continue; }
      }
      keep.push((await client.query('INSERT INTO order_files(order_id, filename, mime, data, design) VALUES ($1,$2,$3,$4,$5) RETURNING id', [id, filename, mime, data, design])).rows[0].id);
    }
    await client.query('DELETE FROM order_files WHERE order_id=$1 AND NOT (id = ANY($2::int[]))', [id, keep]);
    await client.query('COMMIT');
    res.redirect(`/orders/${id}/preview`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (/drawing/i.test(e.message)) { flash(req, 'error', e.message); return res.redirect('/orders/custom' + (req.body.id ? '?draft=' + req.body.id : '')); }
    next(e);
  } finally { client.release(); }
});

router.get('/orders/new', async (req, res, next) => {
  try {
    const data = await formData();
    let draft = null;
    if (req.query.draft) draft = await db.one("SELECT * FROM orders WHERE id=$1 AND status='draft'", [req.query.draft]);
    if (draft && draft.order_type === 'custom') return res.redirect(`/orders/custom?draft=${draft.id}`);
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
    const ship = await resolveShipTo(b);
    const vals = [style.id, size.id, style.name, size.label, sup ? sup.id : null, supplierSnapshot(sup), b.color || null,
      null, b.finish || null, (b.job_name || '').trim() || null, ship.ship_to,
      b.needed_by || null, (b.notes || '').trim() || null, JSON.stringify(items), b.attach_drawings === 'on', ship.ship_to_id];
    let id = b.id;
    if (id && await db.one("SELECT id FROM orders WHERE id=$1 AND status='draft'", [id])) {
      await db.q(`UPDATE orders SET style_id=$1,size_id=$2,style_name=$3,size_label=$4,supplier_id=$5,supplier_snapshot=$6,color=$7,
        trim_color=$8,finish=$9,job_name=$10,ship_to=$11,needed_by=$12,notes=$13,items=$14,attach_drawings=$15,ship_to_id=$16,updated_at=now() WHERE id=$17`, [...vals, id]);
    } else {
      const r = await db.one(`INSERT INTO orders(style_id,size_id,style_name,size_label,supplier_id,supplier_snapshot,color,trim_color,finish,
        job_name,ship_to,needed_by,notes,items,attach_drawings,ship_to_id,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`, [...vals, req.user.id]);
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
    if (order.order_type === 'custom' && order.items.some((i) => i.qty > 0 && !(i.length_in > 0) && i.kind === 'metal')) problems.push('Some metal lines have no length.');
    const peek = `${settings.po_prefix}${settings.po_next}`;
    const custom = order.order_type === 'custom';
    const sizeFiles = custom
      ? (await db.all('SELECT id, filename, mime FROM order_files WHERE order_id=$1 ORDER BY id', [order.id])).map((f) => ({ ...f, url: `/orders/${order.id}/files/${f.id}` }))
      : (await db.all('SELECT id, filename, mime FROM size_drawings WHERE size_id=$1 AND data IS NOT NULL ORDER BY id', [order.size_id || 0])).map((f) => ({ ...f, url: `/drawings/${f.id}` }));
    const editUrl = custom ? `/orders/custom?draft=${order.id}` : `/orders/new?draft=${order.id}`;
    const plan = emailPlan(order, settings, req.user);
    res.render('order_preview', { title: 'Preview purchase order', plan, order, problems, peek, settings, files: custom || order.attach_drawings ? sizeFiles : [], sizeFiles, editUrl, custom });
  } catch (e) { next(e); }
});

router.get('/orders/:id/pdf', async (req, res, next) => {
  try {
    const order = await db.one('SELECT * FROM orders WHERE id=$1', [req.params.id]);
    if (!order) return next();
    let pdf = order.pdf;
    if (!pdf) {
      const files = order.order_type === 'custom' ? await db.all('SELECT filename, mime, data FROM order_files WHERE order_id=$1 ORDER BY id', [order.id])
        : order.attach_drawings ? await sizeDrawings(order.size_id) : [];
      pdf = await buildPoPdf(await orderForPdf(order), await db.getSettings(), { draft: true, drawings: files });
    }
    const name = `${order.po_number || 'PO-preview-' + order.id}.pdf`;
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
    res.set('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (e) { next(e); }
});

const fallbackNote = (r, user) => (r.fallback
  ? ` The mail service wouldn't send as ${user.email}, so it went from the company address with your name and you were copied. (${r.fallback})`
  : '');

router.post('/orders/:id/place', async (req, res, next) => {
  try {
    const r = await placeOrder(req.params.id, req.user, { poNumber: req.body.po_number });
    if (r.emailed) flash(req, r.fallback ? 'warn' : 'ok', `Order ${r.order.po_number} placed and emailed to ${r.to}${r.fromUser ? ` from ${req.user.email}` : ''}.${fallbackNote(r, req.user)}`);
    else flash(req, 'error', `Order ${r.order.po_number} was saved, but the email failed: ${r.error}. Fix email settings and click "Resend email".`);
    res.redirect(`/orders/${req.params.id}`);
  } catch (e) {
    flash(req, 'error', e.message);
    res.redirect(`/orders/${req.params.id}/preview`);
  }
});

router.post('/orders/:id/po', requireAdmin, async (req, res, next) => {
  try {
    const old = await db.one('SELECT po_number FROM orders WHERE id=$1', [req.params.id]);
    const o = await renumberOrder(req.params.id, req.body.po_number);
    flash(req, 'ok', old && old.po_number !== o.po_number
      ? `PO number changed from ${old.po_number} to ${o.po_number} and the PDF was updated. Use "Resend email" if the supplier needs the new copy.`
      : 'PO number unchanged.');
  } catch (e) { flash(req, 'error', e.message); }
  res.redirect(`/orders/${req.params.id}`);
});

router.post('/orders/:id/resend', async (req, res, next) => {
  try {
    const order = await db.one("SELECT * FROM orders WHERE id=$1 AND pdf IS NOT NULL", [req.params.id]);
    if (!order) return next();
    const r = await trySend(order, await db.getSettings(), req.user);
    flash(req, !r.emailed ? 'error' : r.fallback ? 'warn' : 'ok', r.emailed ? `Emailed ${order.po_number} to ${r.to}${r.fromUser ? ` from ${req.user.email}` : ''}.${fallbackNote(r, req.user)}` : `Email failed: ${r.error}`);
    res.redirect(`/orders/${order.id}`);
  } catch (e) { next(e); }
});

router.post('/orders/:id/duplicate', async (req, res, next) => {
  try {
    const o = await db.one('SELECT * FROM orders WHERE id=$1', [req.params.id]);
    if (!o) return next();
    const r = await db.one(`INSERT INTO orders(style_id,size_id,style_name,size_label,supplier_id,supplier_snapshot,color,trim_color,finish,
      job_name,ship_to,notes,items,attach_drawings,order_type,created_by,ship_to_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [o.style_id, o.size_id, o.style_name, o.size_label, o.supplier_id, o.supplier_snapshot, o.color, null, o.finish,
      o.job_name, o.ship_to, o.notes, JSON.stringify(o.items), o.attach_drawings, o.order_type, req.user.id, o.ship_to_id]);
    if (o.order_type === 'custom') {
      await db.q('INSERT INTO order_files(order_id, filename, mime, data, design) SELECT $1, filename, mime, data, design FROM order_files WHERE order_id=$2', [r.id, o.id]);
    }
    flash(req, 'ok', `Copied ${o.po_number || 'order'} into a new draft.`);
    res.redirect(o.order_type === 'custom' ? `/orders/custom?draft=${r.id}` : `/orders/new?draft=${r.id}`);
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
