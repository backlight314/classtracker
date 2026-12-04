const crypto = require('crypto');
const db = require('./db');
const notify = require('./notify');

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  if (!roles.includes(req.user.role)) return res.status(403).render('error', { title: 'Forbidden', message: "You don't have access to this page." });
  next();
};

function sendInvite(user, reset = false) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('UPDATE users SET invite_token = ?, invite_expires = ? WHERE id = ?')
    .run(token, Date.now() + 14 * 24 * 3600e3, user.id);
  notify.invite(user, token, reset);
}

module.exports = { requireRole, sendInvite };
