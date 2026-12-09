const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

// Find the database connection. Railway exposes it as DATABASE_URL (or a few other names),
// or as separate PG* variables when those are referenced instead.
function databaseUrl() {
  const e = process.env;
  for (const k of ['DATABASE_URL', 'DATABASE_PRIVATE_URL', 'DATABASE_PUBLIC_URL', 'POSTGRES_URL', 'POSTGRESQL_URL', 'PG_URL']) {
    const v = (e[k] || '').trim();
    if (v && !v.includes('${{')) return { url: v, from: k };
  }
  if (e.PGHOST && e.PGUSER) {
    const url = `postgresql://${encodeURIComponent(e.PGUSER)}:${encodeURIComponent(e.PGPASSWORD || '')}@${e.PGHOST}:${e.PGPORT || 5432}/${e.PGDATABASE || 'railway'}`;
    return { url, from: 'PGHOST/PGUSER/PGPASSWORD' };
  }
  return null;
}

const found = databaseUrl();
if (!found) {
  const e = process.env;
  const related = Object.keys(e).filter((k) => /DATABASE|POSTGRES|^PG/i.test(k)).sort();
  console.error('No database connection found.');
  console.error('Database-related variables this service can see: ' + (related.length
    ? related.map((k) => `${k}=${!e[k] ? '(empty)' : e[k].includes('${{') ? '(unresolved reference: ' + e[k] + ')' : '(set)'}`).join(', ')
    : 'none'));
  console.error('Fix: in Railway, open this app service > Variables, add DATABASE_URL with the value ${{Postgres.DATABASE_URL}} (use your database service\'s exact name), save, then Deploy.');
  process.exit(1);
}
console.log(`Using database connection from ${found.from}`);

const pool = new Pool({
  connectionString: found.url,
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
  type TEXT NOT NULL CHECK (type IN ('color','finish','profile','trim')),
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

-- v2: notes on lines, catalog types, trim drawings
ALTER TABLE style_items ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE options DROP CONSTRAINT IF EXISTS options_type_check;
ALTER TABLE options ADD CONSTRAINT options_type_check CHECK (type IN ('color','finish','profile','trim'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS attach_drawings BOOLEAN NOT NULL DEFAULT TRUE;
CREATE TABLE IF NOT EXISTS size_drawings (
  id SERIAL PRIMARY KEY,
  size_id INTEGER NOT NULL REFERENCES sizes(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BYTEA,
  source_url TEXT,
  fetch_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS size_drawings_size_idx ON size_drawings(size_id);
CREATE TABLE IF NOT EXISTS order_files (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_files_order_idx ON order_files(order_id);

-- v3: drawings made in the trim designer, custom orders
ALTER TABLE size_drawings ADD COLUMN IF NOT EXISTS design JSONB;
ALTER TABLE size_drawings ADD COLUMN IF NOT EXISTS design_group TEXT;
ALTER TABLE order_files ADD COLUMN IF NOT EXISTS design JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_type TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

-- v4: saved ship-to addresses
CREATE TABLE IF NOT EXISTS ship_addresses (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  contact TEXT,
  phone TEXT,
  notes TEXT,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_to_id INTEGER REFERENCES ship_addresses(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_ship_to_id INTEGER REFERENCES ship_addresses(id) ON DELETE SET NULL;

-- v5: company logo (and any future images)
CREATE TABLE IF NOT EXISTS company_assets (
  key TEXT PRIMARY KEY,
  filename TEXT,
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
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
  metal_length_format: 'in',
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
  logo_hide_name: 'false',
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
  const seeds = {
    color: ['Galvalume', 'White', 'Light Stone', 'Tan', 'Clay', 'Burnished Slate', 'Charcoal', 'Black', 'Barn Red', 'Rustic Red', 'Hunter Green', 'Gallery Blue'],
    finish: ['Standard Paint', 'Premium (PVDF)', 'Textured / Matte', 'Bare Galvalume'],
    profile: ['Metal Panel'],
    trim: ['Denver Eave', 'Ridge Cap', 'Mini Corners', 'Upper Gambrel', 'Lower Gambrel'],
  };
  for (const [type, names] of Object.entries(seeds)) {
    const has = await one('SELECT COUNT(*)::int AS n FROM options WHERE type=$1', [type]);
    if (has.n) continue;
    let i = 0;
    for (const n of names) await q('INSERT INTO options(type,name,sort) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [type, n, i++]);
  }
  // Start the ship-to list from the old single default address, if one was set
  const addrCount = await one('SELECT COUNT(*)::int AS n FROM ship_addresses');
  if (!addrCount.n) {
    const st = await one("SELECT (SELECT value FROM settings WHERE key='default_ship_to') AS ship, (SELECT value FROM settings WHERE key='company_address') AS addr");
    const text = (st && (st.ship || st.addr) || '').trim();
    if (text) await q("INSERT INTO ship_addresses(name, address, is_default) VALUES ('Main location', $1, TRUE)", [text]);
  }
  // Any part already used in a material list belongs in the catalog
  await q(`INSERT INTO options(type,name,sort) SELECT DISTINCT CASE WHEN kind='metal' THEN 'profile' ELSE 'trim' END, part, 100
    FROM style_items ON CONFLICT DO NOTHING`);
  await q('UPDATE options SET sort=100 WHERE sort >= 999');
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

// The logo is read for every PO, so keep it in memory and refresh it when it changes
let logoCache;
async function getLogo() {
  if (logoCache === undefined) logoCache = await one("SELECT filename, mime, data, updated_at FROM company_assets WHERE key='logo'");
  return logoCache;
}
async function setLogo(filename, mime, data) {
  await q(`INSERT INTO company_assets(key, filename, mime, data) VALUES ('logo',$1,$2,$3)
    ON CONFLICT (key) DO UPDATE SET filename=EXCLUDED.filename, mime=EXCLUDED.mime, data=EXCLUDED.data, updated_at=now()`, [filename, mime, data]);
  logoCache = undefined;
}
async function deleteLogo() { await q("DELETE FROM company_assets WHERE key='logo'"); logoCache = undefined; }

module.exports = { pool, q, one, all, migrate, getSettings, saveSettings, getLogo, setLogo, deleteLogo };
