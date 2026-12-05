const router = require('express').Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const google = require('../google');
const { sendReset } = require('../auth');
const { findByJoinCode } = require('../join');

const userCount = async () => (await db.get('SELECT COUNT(*) AS c FROM users')).c;

// Logs in, then finishes a pending class join link if there was one.
function login(req, res, userId) {
  const pendingJoin = req.session.pendingJoin;
  req.session.regenerate(async (err) => {
    if (err) return res.status(500).send('Session error');
    await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', Date.now(), userId);
    req.session.userId = userId;
    res.redirect(pendingJoin ? `/join/${pendingJoin}` : '/');
  });
}

// First run: create the site admin (usually the professor).
router.get('/setup', async (req, res) => ((await userCount()) ? res.redirect('/login') : res.render('setup', { title: 'Setup', google: google.enabled() })));
router.post('/setup', async (req, res) => {
  if (await userCount()) return res.redirect('/login');
  const { name, email, password } = req.body;
  if (!name?.trim() || !email?.trim() || !password || password.length < 8) {
    req.flash('error', 'All fields are required and the password must be at least 8 characters.');
    return res.redirect('/setup');
  }
  const r = await db.run("INSERT INTO users (email, name, site_role, password_hash, created_at) VALUES (?,?, 'admin', ?, ?)",
    email.trim(), name.trim(), bcrypt.hashSync(password, 10), Date.now());
  login(req, res, r.lastInsertRowid);
});

router.get('/login', async (req, res) => {
  if (!(await userCount())) return res.redirect('/setup');
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'Log in', google: google.enabled() });
});
router.post('/login', async (req, res) => {
  const u = await db.get('SELECT * FROM users WHERE email = ?', (req.body.email || '').trim());
  if (!u || !u.password_hash || !bcrypt.compareSync(req.body.password || '', u.password_hash)) {
    req.flash('error', google.enabled()
      ? 'Wrong email or password. Students and TAs: use "Sign in with Google".'
      : 'Wrong email or password. New here? Use the link in your invite email.');
    return res.redirect('/login');
  }
  login(req, res, u.id);
});

router.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

// ---------- Google ----------
router.get('/auth/google', (req, res) => {
  if (!google.enabled()) return res.redirect('/login');
  req.session.oauthState = crypto.randomBytes(16).toString('hex');
  req.session.save(() => res.redirect(google.authUrl(req.session.oauthState)));
});

router.get('/auth/google/callback', async (req, res) => {
  const fail = (message) => res.status(403).render('error', { title: "Couldn't sign you in", message });
  if (!google.enabled()) return res.redirect('/login');
  const expected = req.session.oauthState;
  delete req.session.oauthState;
  if (!req.query.code || !expected || req.query.state !== expected) return fail('The sign-in link expired. Please try again.');

  let profile;
  try { profile = await google.profileFromCode(req.query.code); } catch (e) { console.error(e); return fail('Google sign-in failed. Please try again.'); }
  if (!google.domainAllowed(profile.email)) {
    return fail(`Please sign in with your ${google.allowedDomains().map((d) => '@' + d).join(' or ')} account (you used ${profile.email}).`);
  }

  let u = await db.get('SELECT * FROM users WHERE email = ?', profile.email);
  if (!u && (await userCount()) === 0) {
    // Very first sign-in becomes the site admin.
    const r = await db.run("INSERT INTO users (email, name, site_role, created_at) VALUES (?,?, 'admin', ?)", profile.email, profile.name, Date.now());
    u = { id: r.lastInsertRowid };
  }
  if (!u && req.session.pendingJoin) {
    // Joining through a class link: create the account; /join decides whether they may join.
    const course = await findByJoinCode(req.session.pendingJoin);
    if (course && !course.join_roster_only) {
      const r = await db.run('INSERT INTO users (email, name, created_at) VALUES (?,?,?)', profile.email, profile.name, Date.now());
      u = { id: r.lastInsertRowid };
    } else if (course) {
      return fail(`${profile.email} isn't on the ${course.name} roster. Make sure you signed in with the email your instructor has, or ask them to add it.`);
    }
  }
  if (!u) return fail(`${profile.email} isn't on any class roster yet. Use your class's join link, or ask your professor or TA to add this exact email.`);
  login(req, res, u.id);
});

// ---------- Passwords (fallback when Google isn't used) ----------
router.get('/forgot', (req, res) => res.render('forgot', { title: 'Reset password' }));
router.post('/forgot', async (req, res) => {
  const u = await db.get('SELECT * FROM users WHERE email = ?', (req.body.email || '').trim());
  if (u) await sendReset(u);
  req.flash('ok', 'If that email is on a roster, a reset link is on its way.');
  res.redirect('/login');
});

const validToken = (t) => db.get('SELECT * FROM users WHERE invite_token = ? AND invite_expires > ?', t, Date.now());

router.get('/invite/:token', async (req, res) => {
  const u = await validToken(req.params.token);
  if (!u) return res.render('error', { title: 'Link expired', message: 'This link is invalid or expired. Use "Forgot password" to get a new one.' });
  res.render('invite', { title: 'Set password', invitee: u, token: req.params.token });
});
router.post('/invite/:token', async (req, res) => {
  const u = await validToken(req.params.token);
  if (!u) return res.redirect('/login');
  const pw = req.body.password || '';
  if (pw.length < 8 || pw !== req.body.confirm) {
    req.flash('error', 'Passwords must match and be at least 8 characters.');
    return res.redirect(`/invite/${req.params.token}`);
  }
  await db.run('UPDATE users SET password_hash = ?, invite_token = NULL, invite_expires = NULL WHERE id = ?', bcrypt.hashSync(pw, 10), u.id);
  login(req, res, u.id);
});

module.exports = router;
module.exports.login = login;
