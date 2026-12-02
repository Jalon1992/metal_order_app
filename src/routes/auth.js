const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireLogin, flash } = require('../auth');
const router = express.Router();

const attempts = new Map(); // simple brute-force throttle per IP
router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'Sign in', next: req.query.next || '/', error: null, email: '' });
});
router.post('/login', async (req, res, next) => {
  try {
    const ip = req.ip;
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60 * 1000) { a.n = 0; a.t = Date.now(); }
    const email = String(req.body.email || '').toLowerCase().trim();
    const n = String(req.body.next || '/');
    const dest = n.startsWith('/') && !n.startsWith('//') ? n : '/';
    if (a.n >= 10) return res.status(429).render('login', { title: 'Sign in', next: dest, email, error: 'Too many attempts. Try again in 15 minutes.' });
    const u = await db.one('SELECT * FROM users WHERE email=$1 AND active', [email]);
    if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
      a.n++; attempts.set(ip, a);
      return res.status(401).render('login', { title: 'Sign in', next: dest, email, error: 'Invalid email or password.' });
    }
    attempts.delete(ip);
    req.session.uid = u.id;
    db.q('UPDATE users SET last_login_at=now() WHERE id=$1', [u.id]).catch(() => {});
    res.redirect(dest);
  } catch (e) { next(e); }
});
router.post('/logout', (req, res) => { req.session = null; res.redirect('/login'); });

router.get('/account', requireLogin, async (req, res, next) => {
  try {
    const addresses = await db.all('SELECT id, name, is_default FROM ship_addresses WHERE active ORDER BY is_default DESC, sort, lower(name)');
    res.render('account', { title: 'My account', addresses });
  } catch (e) { next(e); }
});
router.post('/account', requireLogin, async (req, res, next) => {
  try {
    const u = await db.one('SELECT * FROM users WHERE id=$1', [req.user.id]);
    const { current, password, confirm, name } = req.body;
    if (name && name.trim()) await db.q('UPDATE users SET name=$1 WHERE id=$2', [name.trim(), u.id]);
    if ('default_ship_to_id' in req.body) {
      const id = parseInt(req.body.default_ship_to_id, 10);
      const ok = id ? await db.one('SELECT id FROM ship_addresses WHERE id=$1 AND active', [id]) : null;
      await db.q('UPDATE users SET default_ship_to_id=$1 WHERE id=$2', [ok ? id : null, u.id]);
    }
    if (password) {
      if (!bcrypt.compareSync(current || '', u.password_hash)) { flash(req, 'error', 'Current password is incorrect.'); return res.redirect('/account'); }
      if (password.length < 8 || password !== confirm) { flash(req, 'error', 'New passwords must match and be at least 8 characters.'); return res.redirect('/account'); }
      await db.q('UPDATE users SET password_hash=$1 WHERE id=$2', [bcrypt.hashSync(password, 10), u.id]);
    }
    flash(req, 'ok', 'Account updated.');
    res.redirect('/account');
  } catch (e) { next(e); }
});
module.exports = router;
