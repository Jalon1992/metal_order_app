const express = require('express');
const db = require('../db');
const { requireLogin } = require('../auth');
const { formatLength } = require('../units');
const { byName } = require('../sorting');
const router = express.Router();
router.use(requireLogin);

function filters(qs) {
  const where = ["o.status IN ('placed','sent','received')"]; const p = [];
  const add = (sql, v) => { p.push(v); where.push(sql.replace('?', '$' + p.length)); };
  if (qs.from) add('o.placed_at >= ?::date', qs.from);
  if (qs.to) add("o.placed_at < (?::date + interval '1 day')", qs.to);
  if (qs.supplier) add('o.supplier_id = ?', qs.supplier);
  if (qs.style) add('o.style_id = ?', qs.style);
  if (qs.user) add('o.created_by = ?', qs.user);
  return { where: 'WHERE ' + where.join(' AND '), p };
}

const LINES = (where) => `WITH o AS (SELECT o.* FROM orders o ${where}),
  l AS (SELECT o.id, i->>'kind' AS kind, i->>'part' AS part, (i->>'length_in')::numeric AS len, (i->>'qty')::int AS qty, i->>'note' AS note
        FROM o, jsonb_array_elements(o.items) i WHERE (i->>'qty')::int > 0)`;

router.get('/', async (req, res, next) => {
  try {
    const qs = { ...req.query };
    if (!('from' in req.query)) {
      const d = new Date(); d.setMonth(d.getMonth() - 11); d.setDate(1);
      qs.from = d.toISOString().slice(0, 10);
    }
    const { where, p } = filters(qs);
    const L = LINES(where);
    const totals = await db.one(`${L} SELECT (SELECT COUNT(*)::int FROM o) AS orders,
        COALESCE(SUM(qty) FILTER (WHERE kind='metal'),0)::int AS metal_pcs,
        COALESCE(SUM(qty*len) FILTER (WHERE kind='metal'),0)/12 AS metal_lf,
        COALESCE(SUM(qty) FILTER (WHERE kind='trim'),0)::int AS trim_pcs,
        COALESCE(SUM(qty*len) FILTER (WHERE kind='trim'),0)/12 AS trim_lf FROM l`, p);
    const monthly = await db.all(`${L} SELECT to_char(date_trunc('month', o.placed_at),'YYYY-MM') AS m, COUNT(DISTINCT o.id)::int AS orders,
        COALESCE(SUM(l.qty*l.len),0)/12 AS lf FROM o LEFT JOIN l ON l.id=o.id GROUP BY 1 ORDER BY 1`, p);
    const bySupplier = await db.all(`${L} SELECT COALESCE(o.supplier_snapshot->>'name','(none)') AS name, COUNT(DISTINCT o.id)::int AS orders,
        COALESCE(SUM(l.qty),0)::int AS pcs, COALESCE(SUM(l.qty*l.len),0)/12 AS lf, MAX(o.placed_at) AS last
        FROM o LEFT JOIN l ON l.id=o.id GROUP BY 1 ORDER BY orders DESC`, p);
    const byStyle = await db.all(`SELECT style_name, size_label, COUNT(*)::int AS orders FROM orders o ${where}
        GROUP BY 1,2 ORDER BY orders DESC, style_name, size_label LIMIT 25`, p);
    const byColor = await db.all(`SELECT COALESCE(color,'(none)') AS color, COALESCE(finish,'(none)') AS finish, COUNT(*)::int AS orders
        FROM orders o ${where} GROUP BY 1,2 ORDER BY orders DESC LIMIT 25`, p);
    const byUser = await db.all(`SELECT COALESCE(u.name,'(deleted user)') AS name, COUNT(*)::int AS orders FROM orders o
        LEFT JOIN users u ON u.id=o.created_by ${where} GROUP BY 1 ORDER BY orders DESC`, p);
    const parts = await db.all(`${L} SELECT kind, part, SUM(qty)::int AS pcs, SUM(qty*len)/12 AS lf, COUNT(DISTINCT id)::int AS orders
        FROM l GROUP BY 1,2 ORDER BY kind, lf DESC NULLS LAST, pcs DESC LIMIT 60`, p);
    const suppliers = await db.all(`SELECT id, name FROM suppliers ORDER BY ${byName('name')}`);
    const styles = await db.all(`SELECT id, name FROM styles ORDER BY ${byName('name')}`);
    const users = await db.all(`SELECT id, name FROM users ORDER BY ${byName('name')}`);
    res.render('reports', { title: 'Reports', qs, totals, monthly, bySupplier, byStyle, byColor, byUser, parts, suppliers, styles, users });
  } catch (e) { next(e); }
});

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // avoid spreadsheet formula injection
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const toCsv = (header, rows) => [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');

router.get('/orders.csv', async (req, res, next) => {
  try {
    const { where, p } = filters(req.query);
    const rows = await db.all(`${LINES(where)} SELECT o.po_number, o.placed_at, o.status, o.supplier_snapshot->>'name' AS supplier, o.style_name,
        o.size_label, o.color, o.finish, o.job_name, u.name AS ordered_by,
        COALESCE(SUM(l.qty),0) AS pcs, ROUND(COALESCE(SUM(l.qty*l.len),0)/12,2) AS lf
        FROM o LEFT JOIN l ON l.id=o.id LEFT JOIN users u ON u.id=o.created_by GROUP BY o.id, o.po_number, o.placed_at, o.status,
        o.supplier_snapshot, o.style_name, o.size_label, o.color, o.finish, o.job_name, u.name ORDER BY o.placed_at DESC`, p);
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', 'attachment; filename="orders.csv"');
    res.send(toCsv(['PO', 'Placed', 'Status', 'Supplier', 'Style', 'Size', 'Color', 'Finish', 'Job', 'Ordered by', 'Pieces', 'Linear ft'],
      rows.map((r) => [r.po_number, r.placed_at, r.status, r.supplier, r.style_name, r.size_label, r.color, r.finish, r.job_name, r.ordered_by, r.pcs, r.lf])));
  } catch (e) { next(e); }
});

router.get('/lines.csv', async (req, res, next) => {
  try {
    const { where, p } = filters(req.query);
    const rows = await db.all(`${LINES(where)} SELECT o.po_number, o.placed_at, o.supplier_snapshot->>'name' AS supplier, o.style_name, o.size_label,
        o.color, o.finish, l.kind, l.part, l.note, l.len, l.qty, ROUND(l.qty*l.len/12,2) AS lf
        FROM l JOIN o ON o.id=l.id ORDER BY o.placed_at DESC, l.kind`, p);
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', 'attachment; filename="order-lines.csv"');
    res.send(toCsv(['PO', 'Placed', 'Supplier', 'Style', 'Size', 'Color', 'Finish', 'Type', 'Part', 'Bend / pitch', 'Length (in)', 'Length', 'Qty', 'Linear ft'],
      rows.map((r) => [r.po_number, r.placed_at, r.supplier, r.style_name, r.size_label, r.color, r.finish, r.kind, r.part, r.note || '', Number(r.len), formatLength(r.len), r.qty, r.lf])));
  } catch (e) { next(e); }
});

module.exports = router;
module.exports.toCsv = toCsv;
