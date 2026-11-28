function requireLogin(req, res, next) {
  if (!req.user) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not logged in' });
    return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  if (req.user.role !== 'admin') return res.status(403).render('error', { title: 'Admins only', message: 'You need an admin account to access this page.' });
  next();
}
function flash(req, type, msg) { req.session.flash = { type, msg }; }
module.exports = { requireLogin, requireAdmin, flash };
