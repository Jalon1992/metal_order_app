// Shared order helpers
const db = require('./db');
const { buildPoPdf } = require('./pdf');
const { sendMail, fill } = require('./mailer');
const { formatLength } = require('./units');

function supplierSnapshot(s) {
  if (!s) return {};
  const { id, name, contact_name, email, cc, phone, address, account_number } = s;
  return { id, name, contact_name, email, cc, phone, address, account_number };
}

async function orderForPdf(order) {
  const u = order.created_by ? await db.one('SELECT name FROM users WHERE id=$1', [order.created_by]) : null;
  return { ...order, ordered_by: u ? u.name : '' };
}

async function assignPoNumber(client) {
  const r = await client.query("SELECT value FROM settings WHERE key='po_next' FOR UPDATE");
  const pre = await client.query("SELECT value FROM settings WHERE key='po_prefix'");
  let n = parseInt(r.rows[0] && r.rows[0].value, 10) || 1001;
  const prefix = (pre.rows[0] && pre.rows[0].value) || '';
  // Skip numbers that already exist (e.g. if the counter was lowered)
  for (;;) {
    const ex = await client.query('SELECT 1 FROM orders WHERE po_number=$1', [prefix + n]);
    if (!ex.rowCount) break;
    n++;
  }
  await client.query("UPDATE settings SET value=$1 WHERE key='po_next'", [String(n + 1)]);
  return prefix + n;
}

async function emailOrder(order, settings, sender) {
  const sup = order.supplier_snapshot || {};
  if (!sup.email) throw new Error('Supplier has no email address.');
  const vars = {
    po: order.po_number, company: settings.company_name, company_phone: settings.company_phone,
    supplier: sup.name, supplier_contact: sup.contact_name || sup.name, style: order.style_name, size: order.size_label,
    color: order.color, finish: order.finish, job: order.job_name || '',
    user: sender ? sender.name : '', needed_by: order.needed_by ? String(order.needed_by).slice(0, 10) : '',
  };
  const bcc = [];
  if (settings.bcc_company === 'true' && settings.company_email) bcc.push(settings.company_email);
  const cc = [sup.cc];
  if (settings.cc_user === 'true' && sender && sender.email) cc.push(sender.email);
  await sendMail(settings, {
    to: sup.email,
    cc: cc.filter(Boolean).join(','),
    bcc: bcc.join(','),
    replyTo: (sender && sender.email) || settings.company_email || undefined,
    subject: fill(settings.email_subject, vars),
    text: fill(settings.email_body, vars),
    attachments: [{ filename: `${order.po_number}.pdf`, content: order.pdf, contentType: 'application/pdf' }],
  });
  return sup.email;
}

/** Final placement: assign PO#, render + store PDF, email supplier. */
async function placeOrder(orderId, user) {
  const settings = await db.getSettings();
  const client = await db.pool.connect();
  let order;
  try {
    await client.query('BEGIN');
    const r = await client.query("SELECT * FROM orders WHERE id=$1 AND status='draft' FOR UPDATE", [orderId]);
    if (!r.rowCount) throw new Error('Order not found or already placed.');
    order = r.rows[0];
    const sup = order.supplier_id ? (await client.query('SELECT * FROM suppliers WHERE id=$1', [order.supplier_id])).rows[0] : null;
    if (!sup) throw new Error('Please choose a supplier before placing the order.');
    if (!order.items.some((i) => Number(i.qty) > 0)) throw new Error('Order has no items with a quantity.');
    order.supplier_snapshot = supplierSnapshot(sup);
    order.po_number = await assignPoNumber(client);
    order.placed_at = new Date();
    order.pdf = await buildPoPdf(await orderForPdf(order), settings);
    await client.query(
      "UPDATE orders SET po_number=$1, status='placed', placed_at=$2, supplier_snapshot=$3, pdf=$4, updated_at=now() WHERE id=$5",
      [order.po_number, order.placed_at, order.supplier_snapshot, order.pdf, order.id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  const sendResult = await trySend(order, settings, user);
  return { order, ...sendResult };
}

async function trySend(order, settings, user) {
  try {
    const to = await emailOrder(order, settings, user);
    await db.q("UPDATE orders SET status=CASE WHEN status='placed' THEN 'sent' ELSE status END, email_status='sent', email_to=$1, email_error=NULL, emailed_at=now() WHERE id=$2", [to, order.id]);
    return { emailed: true, to };
  } catch (e) {
    console.error('Email failed for', order.po_number, e.message);
    await db.q("UPDATE orders SET email_status='failed', email_error=$1 WHERE id=$2", [e.message, order.id]);
    return { emailed: false, error: e.message };
  }
}

const STATUS_LABELS = { draft: 'Draft', placed: 'Placed – not emailed', sent: 'Sent', received: 'Received', cancelled: 'Cancelled' };

module.exports = { placeOrder, trySend, supplierSnapshot, orderForPdf, STATUS_LABELS, formatLength };
