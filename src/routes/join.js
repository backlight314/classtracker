const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const google = require('../google');
const { findByJoinCode, joinCourse, joinDomainAllowed, JOIN_DOMAIN_TEXT } = require('../join');
const { sendReset } = require('../auth');

const roleHome = { instructor: 'manage', ta: 'ta', student: 'student' };
const bad = (res) => res.status(404).render('error', { title: 'Link not valid', message: 'This join link is invalid or has been turned off. Ask your instructor for the current link.' });

router.get('/join/:code', async (req, res) => {
  const course = await findByJoinCode(req.params.code);
  if (!course) return bad(res);

  if (req.user) {
    delete req.session.pendingJoin;
    const problem = await joinCourse(req.user, course);
    if (problem) return res.status(403).render('error', { title: "Couldn't join", message: problem });
    const m = await db.get('SELECT role FROM course_members WHERE course_id = ? AND user_id = ?', course.id, req.user.id);
    req.flash('ok', `You're in ${course.name}.`);
    return res.redirect(`/c/${course.id}/${roleHome[m?.role || course.joinRole]}`);
  }

  // Not signed in: remember the link and show sign-in / sign-up options.
  req.session.pendingJoin = req.params.code;
  res.render('join', { title: `Join ${course.name}`, joinCourse: course, code: req.params.code, google: google.enabled() });
});

// Password sign-up through a join link (when Google sign-in isn't set up).
router.post('/join/:code/signup', async (req, res) => {
  const course = await findByJoinCode(req.params.code);
  if (!course) return bad(res);
  const back = `/join/${req.params.code}`;
  const name = (req.body.name || '').trim();
  const email = (req.body.email || '').trim().toLowerCase();
  const pw = req.body.password || '';
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || pw.length < 8) {
    req.flash('error', 'Enter your name, email and a password of at least 8 characters.');
    return res.redirect(back);
  }
  if (course.join_cu_only && !joinDomainAllowed(email)) {
    req.flash('error', `Only Columbia and Barnard students can join. Use your ${JOIN_DOMAIN_TEXT} email.`);
    return res.redirect(back);
  }
  if (!google.domainAllowed(email)) {
    req.flash('error', `Use your ${google.allowedDomains().map((d) => '@' + d).join(' or ')} email.`);
    return res.redirect(back);
  }
  const u = await db.get('SELECT * FROM users WHERE email = ?', email);
  if (u?.password_hash) { req.flash('error', 'You already have an account. Log in below and you’ll be added to the class.'); return res.redirect(back); }
  if (u && !u.last_login_at) {
    // Pre-added to a roster but never signed in: let them set a password and join right away,
    // unless the account has staff access somewhere (then they must prove it's theirs by email).
    const staff = await db.get("SELECT 1 FROM course_members WHERE user_id = ? AND role IN ('ta','instructor')", u.id);
    if (!staff && u.site_role === 'user') {
      await db.run('UPDATE users SET password_hash = ?, name = COALESCE(NULLIF(name, \'\'), ?) WHERE id = ?', bcrypt.hashSync(pw, 10), name, u.id);
      return require('./auth').login(req, res, u.id);
    }
  }
  if (u) {
    // Account exists (e.g. on another roster) but has no password: prove it's theirs by email.
    req.session.pendingJoin = req.params.code;
    await sendReset(u);
    req.flash('ok', `We emailed ${email} a link to set your password. Open it in this browser to finish joining ${course.name}.`);
    return res.redirect(back);
  }
  if (course.join_roster_only) { req.flash('error', `${email} isn't on the ${course.name} roster. Use the email your instructor has.`); return res.redirect(back); }
  const r = await db.run('INSERT INTO users (email, name, password_hash, created_at) VALUES (?,?,?,?)', email, name, bcrypt.hashSync(pw, 10), Date.now());
  require('./auth').login(req, res, r.lastInsertRowid); // continues to /join/:code, which adds them
});

module.exports = router;
