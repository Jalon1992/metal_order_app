const path = require('path');
const express = require('express');
const cookieSession = require('cookie-session');
const db = require('./src/db');
const { formatLength, fmtNum } = require('./src/units');
const { fmtDate } = require('./src/pdf');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);

if (!process.env.SESSION_SECRET) console.warn('WARNING: SESSION_SECRET not set – using an insecure default. Set it in Railway variables.');
app.use(cookieSession({
  name: 'mo_sess',
  keys: [process.env.SESSION_SECRET || 'dev-insecure-secret'],
  maxAge: 1000 * 60 * 60 * 12,
  sameSite: 'lax',
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
}));
// Drawings from the trim designer arrive as PNG data URLs, so allow larger bodies
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(express.json({ limit: '20mb' }));
app.get('/public/units.js', (req, res) => res.type('js').sendFile(path.join(__dirname, 'src', 'units.js')));
app.use('/public', express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

app.get('/health', (req, res) => res.json({ ok: true }));

// Load the current user + view helpers
app.use(async (req, res, next) => {
  try {
    res.locals.user = null;
    if (req.session && req.session.uid) {
      const u = await db.one('SELECT id, name, email, role, default_ship_to_id FROM users WHERE id=$1 AND active', [req.session.uid]);
      if (u) { req.user = u; res.locals.user = u; } else req.session = null;
    }
    res.locals.path = req.path;
    res.locals.flash = req.session && req.session.flash;
    if (req.session) req.session.flash = null;
    res.locals.formatLength = formatLength;
    res.locals.fmtNum = fmtNum;
    res.locals.fmtDate = fmtDate;
    res.locals.fmtDateTime = (d) => (d ? new Date(d).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: process.env.TZ || 'America/New_York' }) : '');
    next();
  } catch (e) { next(e); }
});

app.use(require('./src/routes/auth'));
app.use(require('./src/routes/orders'));
app.use('/reports', require('./src/routes/reports'));
app.use('/admin', require('./src/routes/admin'));

app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'That page does not exist.' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { title: 'Error', message: err.message || 'Something went wrong.' });
});

const PORT = process.env.PORT || 3000;
db.migrate()
  .then(() => app.listen(PORT, () => console.log(`Metal order app listening on :${PORT}`)))
  .catch((e) => { console.error('Database migration failed', e); process.exit(1); });
