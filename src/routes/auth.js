const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const { sendInvite } = require('../auth');

const userCount = () => db.prepare('SELECT COUNT(*) c FROM users').get().c;
const home = { admin: '/admin', ta: '/ta', student: '/student' };

function login(req, res, userId) {
  req.session.regenerate((err) => {
    if (err) throw err;
    req.session.userId = userId;
    res.redirect('/');
  });
}

router.get('/', (req, res) => {
  if (!req.user) return res.redirect(userCount() ? '/login' : '/setup');
  res.redirect(home[req.user.role]);
});

// First run: create the professor/admin account.
router.get('/setup', (req, res) => (userCount() ? res.redirect('/login') : res.render('setup', { title: 'Setup' })));
router.post('/setup', (req, res) => {
  if (userCount()) return res.redirect('/login');
  const { name, email, password } = req.body;
  if (!name?.trim() || !email?.trim() || !password || password.length < 8) {
    req.flash('error', 'All fields are required and the password must be at least 8 characters.');
    return res.redirect('/setup');
  }
  const r = db.prepare("INSERT INTO users (email, name, role, password_hash, created_at) VALUES (?,?, 'admin', ?, ?)")
    .run(email.trim(), name.trim(), bcrypt.hashSync(password, 10), Date.now());
  login(req, res, r.lastInsertRowid);
});

router.get('/login', (req, res) => {
  if (!userCount()) return res.redirect('/setup');
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'Log in' });
});
router.post('/login', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get((req.body.email || '').trim());
  if (!u || !u.password_hash || !bcrypt.compareSync(req.body.password || '', u.password_hash)) {
    req.flash('error', 'Wrong email or password. New here? Use the link in your invite email.');
    return res.redirect('/login');
  }
  login(req, res, u.id);
});

router.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

router.get('/forgot', (req, res) => res.render('forgot', { title: 'Reset password' }));
router.post('/forgot', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get((req.body.email || '').trim());
  if (u) sendInvite(u, true);
  req.flash('ok', 'If that email is on the roster, a reset link is on its way.');
  res.redirect('/login');
});

const validToken = (t) => db.prepare('SELECT * FROM users WHERE invite_token = ? AND invite_expires > ?').get(t, Date.now());

router.get('/invite/:token', (req, res) => {
  const u = validToken(req.params.token);
  if (!u) return res.render('error', { title: 'Link expired', message: 'This link is invalid or expired. Use "Forgot password" to get a new one.' });
  res.render('invite', { title: 'Set password', invitee: u, token: req.params.token });
});
router.post('/invite/:token', (req, res) => {
  const u = validToken(req.params.token);
  if (!u) return res.redirect('/login');
  const pw = req.body.password || '';
  if (pw.length < 8 || pw !== req.body.confirm) {
    req.flash('error', 'Passwords must match and be at least 8 characters.');
    return res.redirect(`/invite/${req.params.token}`);
  }
  db.prepare('UPDATE users SET password_hash = ?, invite_token = NULL, invite_expires = NULL WHERE id = ?')
    .run(bcrypt.hashSync(pw, 10), u.id);
  login(req, res, u.id);
});

module.exports = router;
