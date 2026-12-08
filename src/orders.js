// Shared order helpers
const db = require('./db');
const { buildPoPdf } = require('./pdf');
const { sendMail, fill, splitEmails, parseAddress } = require('./mailer');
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

/** Drawings for a size that should go on the order (image/PDF data). */
async function sizeDrawings(sizeId) {
  if (!sizeId) return [];
  return db.all('SELECT id, filename, mime, data FROM size_drawings WHERE size_id=$1 AND data IS NOT NULL ORDER BY id', [sizeId]);
}
const orderFiles = (orderId) => db.all('SELECT id, filename, mime, data FROM order_files WHERE order_id=$1 ORDER BY id', [orderId]);

/**
 * Who a PO email comes from and who gets it.
 * from_mode 'user': sent as the person placing the order (falls back to the company address if refused).
 * office_copy 'cc' | 'bcc' | 'none': copy of every PO to the main office (company email).
 */
function emailPlan(order, settings, user) {
  const sup = order.supplier_snapshot || {};
  const company = parseAddress(settings.mail_from || settings.smtp_user);
  const asUser = settings.from_mode === 'user' && !!(user && user.email);
  const from = asUser ? { name: user.name || '', address: user.email } : company;
  const seen = new Set();
  const take = (list, e) => { const k = String(e || '').toLowerCase(); if (!k.includes('@') || seen.has(k)) return; seen.add(k); list.push(e); };
  const to = []; splitEmails(sup.email).forEach((e) => take(to, e));
  const cc = []; const bcc = [];
  splitEmails(sup.cc).forEach((e) => take(cc, e));
  const office = String(settings.company_email || '').trim();
  const officeMode = settings.office_copy || 'cc';
  if (office && officeMode === 'cc') take(cc, office);
  if (office && officeMode === 'bcc') take(bcc, office);
  if (settings.cc_user === 'true' && user && user.email && !asUser) take(cc, user.email);
  return { from, company, asUser, to, cc, bcc, office, officeMode, replyTo: (user && user.email) || office || undefined };
}

async function emailOrder(order, settings, sender, files = []) {
  const sup = order.supplier_snapshot || {};
  if (!sup.email) throw new Error('Supplier has no email address.');
  const vars = {
    po: order.po_number, company: settings.company_name, company_phone: settings.company_phone,
    supplier: sup.name, supplier_contact: sup.contact_name || sup.name,
    style: order.order_type === 'custom' ? 'custom order' : order.style_name, size: order.order_type === 'custom' ? '' : order.size_label,
    color: order.color, finish: order.finish, job: order.job_name || '',
    user: sender ? sender.name : '', needed_by: order.needed_by ? String(order.needed_by).slice(0, 10) : '',
  };
  const plan = emailPlan(order, settings, sender);
  const msg = {
    to: plan.to.join(','), cc: plan.cc.join(','), bcc: plan.bcc.join(','), replyTo: plan.replyTo,
    subject: fill(settings.email_subject, vars).replace(/\s{2,}/g, ' ').trim(),
    text: fill(settings.email_body, vars).replace(/[ \t]{2,}/g, ' '),
    attachments: [{ filename: `${order.po_number}.pdf`, content: order.pdf, contentType: 'application/pdf' },
      ...files.map((f) => ({ filename: f.filename, content: f.data, contentType: f.mime }))],
  };
  return sendAsUserOrCompany(settings, plan, msg, sender);
}

/** Try sending as the user; if the mail service refuses, send from the company address "on behalf of" them. */
async function sendAsUserOrCompany(settings, plan, msg, user) {
  try {
    await sendMail(settings, { ...msg, from: plan.from });
    return { to: plan.to.join(', '), fromUser: plan.asUser };
  } catch (e) {
    if (!plan.asUser || !plan.company.address) throw e;
    console.warn(`Sending as ${plan.from.address} was refused (${e.message}); sending from ${plan.company.address} instead.`);
    const name = `${user.name} via ${settings.company_name || plan.company.name || 'the office'}`;
    // Make sure the user still gets a copy when the email can't come from them
    const cc = msg.cc ? msg.cc.split(',') : [];
    if (!cc.concat(msg.to.split(','), msg.bcc ? msg.bcc.split(',') : []).some((x) => x.toLowerCase() === user.email.toLowerCase())) cc.push(user.email);
    await sendMail(settings, { ...msg, cc: cc.join(','), from: { name, address: plan.company.address }, replyTo: user.email });
    return { to: plan.to.join(', '), fromUser: false, fallback: e.message };
  }
}

/** Final placement: assign PO#, render + store PDF, email supplier. */
const PO_RE = /^[A-Za-z0-9][A-Za-z0-9 ._\-\/#]{0,39}$/;
function checkPoFormat(po) {
  if (!PO_RE.test(po)) throw new Error('PO numbers can use letters, numbers, spaces and - . _ / # (up to 40 characters).');
}

async function placeOrder(orderId, user, { poNumber } = {}) {
  const settings = await db.getSettings();
  const client = await db.pool.connect();
  let order; let files = [];
  try {
    await client.query('BEGIN');
    const r = await client.query("SELECT * FROM orders WHERE id=$1 AND status='draft' FOR UPDATE", [orderId]);
    if (!r.rowCount) throw new Error('Order not found or already placed.');
    order = r.rows[0];
    const sup = order.supplier_id ? (await client.query('SELECT * FROM suppliers WHERE id=$1', [order.supplier_id])).rows[0] : null;
    if (!sup) throw new Error('Please choose a supplier before placing the order.');
    const custom = order.order_type === 'custom';
    if (!order.items.some((i) => Number(i.qty) > 0)) throw new Error('Order has no items with a quantity.');
    order.supplier_snapshot = supplierSnapshot(sup);
    // A PO number typed on the preview page wins; otherwise take the next automatic number.
    const wanted = String(poNumber || '').trim();
    const st = (await client.query("SELECT (SELECT value FROM settings WHERE key='po_prefix') AS prefix, (SELECT value FROM settings WHERE key='po_next') AS next")).rows[0];
    const suggested = `${st.prefix || ''}${st.next || ''}`;
    if (wanted && wanted.toLowerCase() !== suggested.toLowerCase()) {
      checkPoFormat(wanted);
      const dup = (await client.query('SELECT 1 FROM orders WHERE lower(po_number)=lower($1)', [wanted])).rowCount;
      if (dup) throw new Error(`PO number ${wanted} is already used by another order.`);
      order.po_number = wanted;
    } else {
      order.po_number = await assignPoNumber(client);
    }
    order.placed_at = new Date();
    // Copy the size's trim drawings onto the order so history keeps them even if the size changes later
    if (custom) {
      // Custom orders carry their own drawings, made while building the order
      files = (await client.query('SELECT id, filename, mime, data FROM order_files WHERE order_id=$1 ORDER BY id', [order.id])).rows;
    } else {
      files = order.attach_drawings ? await sizeDrawings(order.size_id) : [];
      for (const f of files) {
        await client.query('INSERT INTO order_files(order_id, filename, mime, data) VALUES ($1,$2,$3,$4)', [order.id, f.filename, f.mime, f.data]);
      }
    }
    order.pdf = await buildPoPdf(await orderForPdf(order), settings, { drawings: files });
    await client.query(
      "UPDATE orders SET po_number=$1, status='placed', placed_at=$2, supplier_snapshot=$3, pdf=$4, updated_at=now() WHERE id=$5",
      [order.po_number, order.placed_at, order.supplier_snapshot, order.pdf, order.id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  const sendResult = await trySend(order, settings, user, files);
  return { order, ...sendResult };
}

/** Change the PO number on a placed order and rebuild its PDF. */
async function renumberOrder(orderId, newPo) {
  const po = String(newPo || '').trim();
  checkPoFormat(po);
  const order = await db.one("SELECT * FROM orders WHERE id=$1 AND status <> 'draft'", [orderId]);
  if (!order) throw new Error('Order not found.');
  if (order.po_number === po) return order;
  const dup = await db.one('SELECT id FROM orders WHERE lower(po_number)=lower($1) AND id<>$2', [po, orderId]);
  if (dup) throw new Error(`PO number ${po} is already used by another order.`);
  order.po_number = po;
  const files = await orderFiles(order.id);
  const pdf = await buildPoPdf(await orderForPdf(order), await db.getSettings(), { drawings: files });
  await db.q('UPDATE orders SET po_number=$1, pdf=$2, updated_at=now() WHERE id=$3', [po, pdf, order.id]);
  return order;
}

async function trySend(order, settings, user, files) {
  try {
    if (!files) files = await orderFiles(order.id);
    const sent = await emailOrder(order, settings, user, files);
    const to = sent.to;
    await db.q("UPDATE orders SET status=CASE WHEN status='placed' THEN 'sent' ELSE status END, email_status='sent', email_to=$1, email_error=NULL, emailed_at=now() WHERE id=$2", [to, order.id]);
    return { emailed: true, to, fromUser: sent.fromUser, fallback: sent.fallback };
  } catch (e) {
    console.error('Email failed for', order.po_number, e.message);
    await db.q("UPDATE orders SET email_status='failed', email_error=$1 WHERE id=$2", [e.message, order.id]);
    return { emailed: false, error: e.message };
  }
}

function formatAddress(a) {
  return [a.name, a.address, a.contact ? `Attn: ${a.contact}` : '', a.phone].filter((x) => x && String(x).trim()).join('\n');
}

/** Ship-to from an order form: a saved address (ship_choice = id) or a one-time address typed in. */
async function resolveShipTo(b) {
  const id = parseInt(b.ship_choice, 10);
  if (id) {
    const a = await db.one('SELECT * FROM ship_addresses WHERE id=$1', [id]);
    if (a) return { ship_to_id: a.id, ship_to: formatAddress(a) + (a.notes ? `\n${a.notes}` : '') };
  }
  return { ship_to_id: null, ship_to: String(b.ship_to || '').trim() || null };
}
const getAddresses = () => db.all('SELECT * FROM ship_addresses WHERE active ORDER BY is_default DESC, sort, lower(name)');

const STATUS_LABELS = { draft: 'Draft', placed: 'Placed – not emailed', sent: 'Sent', received: 'Received', cancelled: 'Cancelled' };

module.exports = { emailPlan, sendAsUserOrCompany, renumberOrder, formatAddress, resolveShipTo, getAddresses, placeOrder, trySend, sizeDrawings, orderFiles, supplierSnapshot, orderForPdf, STATUS_LABELS, formatLength };
