const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add a PostgreSQL database in Railway and reference its DATABASE_URL.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
});

const q = (text, params) => pool.query(text, params);
const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
const all = async (text, params) => (await pool.query(text, params)).rows;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS suppliers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  contact_name TEXT,
  email TEXT NOT NULL,
  cc TEXT,
  phone TEXT,
  address TEXT,
  account_number TEXT,
  notes TEXT,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS styles (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sizes (
  id SERIAL PRIMARY KEY,
  style_id INTEGER NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  UNIQUE (style_id, label)
);
CREATE TABLE IF NOT EXISTS style_items (
  id SERIAL PRIMARY KEY,
  size_id INTEGER NOT NULL REFERENCES sizes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('metal','trim')),
  part TEXT NOT NULL,
  length_in NUMERIC(10,4) NOT NULL DEFAULT 0,
  qty INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS style_items_size_idx ON style_items(size_id);
CREATE TABLE IF NOT EXISTS options (
  id SERIAL PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('color','finish')),
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (type, name)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  po_number TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft',
  supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  supplier_snapshot JSONB,
  style_id INTEGER REFERENCES styles(id) ON DELETE SET NULL,
  size_id INTEGER REFERENCES sizes(id) ON DELETE SET NULL,
  style_name TEXT,
  size_label TEXT,
  color TEXT,
  trim_color TEXT,
  finish TEXT,
  job_name TEXT,
  ship_to TEXT,
  needed_by DATE,
  notes TEXT,
  items JSONB NOT NULL DEFAULT '[]',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  placed_at TIMESTAMPTZ,
  email_to TEXT,
  email_status TEXT,
  email_error TEXT,
  emailed_at TIMESTAMPTZ,
  pdf BYTEA
);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);
CREATE INDEX IF NOT EXISTS orders_placed_idx ON orders(placed_at);
`;

const DEFAULT_SETTINGS = {
  company_name: 'My Shed Company',
  company_address: '',
  company_phone: '',
  company_email: '',
  default_ship_to: '',
  po_prefix: 'PO-',
  po_next: '1001',
  length_default_unit: 'in',
  email_provider: 'smtp',
  smtp_host: '',
  smtp_port: '587',
  smtp_secure: 'false',
  smtp_user: '',
  smtp_pass: '',
  mail_from: '',
  resend_api_key: '',
  bcc_company: 'true',
  cc_user: 'true',
  email_subject: 'Purchase Order {po} from {company}',
  email_body:
    'Hello {supplier_contact},\n\nPlease find attached purchase order {po} for a {style} {size} ({color} / {finish}).\n\nPlease reply to confirm receipt and expected ship date.\n\nThank you,\n{user}\n{company}\n{company_phone}',
  po_terms: 'Please confirm receipt of this order and the expected delivery date. Contact us with any questions regarding colors, lengths or quantities before cutting.',
};

async function migrate() {
  await pool.query(SCHEMA);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await q('INSERT INTO settings(key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING', [k, v]);
  }
  const { rows } = await q('SELECT COUNT(*)::int AS n FROM users');
  if (rows[0].n === 0) {
    const email = (process.env.ADMIN_EMAIL || 'admin@example.com').toLowerCase().trim();
    const password = process.env.ADMIN_PASSWORD || 'changeme123';
    await q("INSERT INTO users(name,email,password_hash,role) VALUES ($1,$2,$3,'admin')", [
      'Administrator', email, bcrypt.hashSync(password, 10),
    ]);
    console.log(`Created initial admin user ${email}${process.env.ADMIN_PASSWORD ? '' : ' with password "changeme123" (change it!)'}`);
  }
  const opt = await one('SELECT COUNT(*)::int AS n FROM options');
  if (opt.n === 0) {
    const colors = ['Galvalume', 'White', 'Light Stone', 'Tan', 'Clay', 'Burnished Slate', 'Charcoal', 'Black', 'Barn Red', 'Rustic Red', 'Hunter Green', 'Gallery Blue'];
    const finishes = ['Standard Paint', 'Premium (PVDF)', 'Textured / Matte', 'Bare Galvalume'];
    let i = 0;
    for (const c of colors) await q("INSERT INTO options(type,name,sort) VALUES ('color',$1,$2)", [c, i++]);
    i = 0;
    for (const f of finishes) await q("INSERT INTO options(type,name,sort) VALUES ('finish',$1,$2)", [f, i++]);
  }
}

// Env vars override DB settings for email so secrets can live in Railway variables.
const ENV_OVERRIDES = {
  email_provider: 'EMAIL_PROVIDER',
  smtp_host: 'SMTP_HOST',
  smtp_port: 'SMTP_PORT',
  smtp_secure: 'SMTP_SECURE',
  smtp_user: 'SMTP_USER',
  smtp_pass: 'SMTP_PASS',
  mail_from: 'MAIL_FROM',
  resend_api_key: 'RESEND_API_KEY',
};

async function getSettings() {
  const rows = await all('SELECT key, value FROM settings');
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) s[r.key] = r.value ?? '';
  s._env = {};
  for (const [k, env] of Object.entries(ENV_OVERRIDES)) {
    if (process.env[env]) { s[k] = process.env[env]; s._env[k] = true; }
  }
  return s;
}

async function saveSettings(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    await q('INSERT INTO settings(key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, v]);
  }
}

module.exports = { pool, q, one, all, migrate, getSettings, saveSettings };
