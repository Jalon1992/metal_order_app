const db = require('./db');
const { byName } = require('./sorting');

const TYPES = {
  profile: { label: 'Metal profiles', one: 'metal profile', hint: 'Panel profiles used for metal lines (e.g. 29ga PBR, Ag Panel).' },
  trim: { label: 'Trim pieces', one: 'trim piece', hint: 'Trim and accessory pieces used for trim lines.' },
  color: { label: 'Colors', one: 'color', hint: 'One color per order, used for panels and trim.' },
  finish: { label: 'Finishes', one: 'finish', hint: 'Metal finishes chosen on each order.' },
};
const kindToType = (kind) => (kind === 'metal' ? 'profile' : 'trim');

async function getCatalog(activeOnly = true) {
  const rows = await db.all(`SELECT type, name FROM options ${activeOnly ? 'WHERE active' : ''} ORDER BY type, ${byName('name')}`);
  const c = { profile: [], trim: [], color: [], finish: [] };
  rows.forEach((r) => c[r.type] && c[r.type].push(r.name));
  return c;
}

/** Add any part names not yet in the catalog. `run` is db.q or a client.query. */
async function ensureParts(items, run = db.q) {
  const seen = new Set();
  for (const it of items) {
    const type = kindToType(it.kind); const key = type + '|' + it.part;
    if (!it.part || seen.has(key)) continue;
    seen.add(key);
    await run(`INSERT INTO options(type,name,sort) SELECT $1::text, $2::text, COALESCE(MAX(sort),0)+1 FROM options WHERE type=$1::text
      ON CONFLICT DO NOTHING`, [type, it.part]);
  }
}

module.exports = { TYPES, kindToType, getCatalog, ensureParts };
