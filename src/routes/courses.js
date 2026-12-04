// Class list, class creation, class settings, and site-admin pages.
const router = require('express').Router();
const db = require('../db');
const { requireLogin, requireSiteRole, canCreateCourses, sendWelcome } = require('../auth');

const roleHome = { instructor: 'manage', ta: 'ta', student: 'student' };

router.get('/', requireLogin, async (req, res) => {
  const courses = req.user.site_role === 'admin'
    ? await db.all(`SELECT c.*, COALESCE(m.role, 'instructor') AS role FROM courses c
        LEFT JOIN course_members m ON m.course_id = c.id AND m.user_id = ? ORDER BY c.archived, c.created_at DESC`, req.user.id)
    : await db.all(`SELECT c.*, m.role FROM courses c JOIN course_members m ON m.course_id = c.id
        WHERE m.user_id = ? ORDER BY c.archived, c.created_at DESC`, req.user.id);
  const active = courses.filter((c) => !c.archived);
  // One class and nothing to create: go straight in.
  if (active.length === 1 && !canCreateCourses(req.user) && courses.length === 1) {
    return res.redirect(`/c/${active[0].id}/${roleHome[active[0].role]}`);
  }
  res.render('courses', { title: 'My classes', courses, roleHome, canCreate: canCreateCourses(req.user) });
});

router.post('/courses', requireLogin, async (req, res) => {
  if (!canCreateCourses(req.user)) return res.status(403).render('error', { title: 'Forbidden', message: 'Only professors can create classes.' });
  const name = (req.body.name || '').trim();
  if (!name) { req.flash('error', 'Give the class a name.'); return res.redirect('/'); }
  const now = Date.now();
  const r = await db.run('INSERT INTO courses (name, term, created_by, created_at) VALUES (?,?,?,?)', name, (req.body.term || '').trim() || null, req.user.id, now);
  await db.run("INSERT INTO course_members (course_id, user_id, role, added_at) VALUES (?,?, 'instructor', ?)", r.lastInsertRowid, req.user.id, now);
  req.flash('ok', `Created ${name}. Next: add TAs and students to the roster.`);
  res.redirect(`/c/${r.lastInsertRowid}/manage/roster`);
});

router.get('/c/:cid', requireLogin, async (req, res) => {
  const m = await db.get('SELECT role FROM course_members WHERE course_id = ? AND user_id = ?', req.params.cid, req.user.id);
  const role = m?.role || (req.user.site_role === 'admin' ? 'instructor' : null);
  if (!role) return res.redirect('/');
  res.redirect(`/c/${req.params.cid}/${roleHome[role]}`);
});

// ---------- Site admin ----------
router.get('/site/professors', requireSiteRole('admin'), async (req, res) => {
  const people = await db.all(`SELECT u.*, (SELECT COUNT(*) FROM course_members m WHERE m.user_id = u.id AND m.role = 'instructor') AS classes
    FROM users u WHERE site_role IN ('admin','professor') ORDER BY site_role, name`);
  res.render('site_professors', { title: 'Professors', people });
});

router.post('/site/professors', requireSiteRole('admin'), async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const name = (req.body.name || '').trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) { req.flash('error', 'Enter a valid email.'); return res.redirect('/site/professors'); }
  const u = await db.get('SELECT * FROM users WHERE email = ?', email);
  if (u) await db.run("UPDATE users SET site_role = 'professor' WHERE id = ? AND site_role = 'user'", u.id);
  else {
    if (!name) { req.flash('error', 'Enter a name for the new professor.'); return res.redirect('/site/professors'); }
    await db.run("INSERT INTO users (email, name, site_role, created_at) VALUES (?,?, 'professor', ?)", email, name, Date.now());
  }
  req.flash('ok', `${email} can now create classes. They can sign in at the site's login page.`);
  res.redirect('/site/professors');
});

router.post('/site/professors/:id/remove', requireSiteRole('admin'), async (req, res) => {
  await db.run("UPDATE users SET site_role = 'user' WHERE id = ? AND site_role = 'professor'", req.params.id);
  req.flash('ok', "Removed. They keep access to classes they're already in.");
  res.redirect('/site/professors');
});

router.get('/site/emails', requireSiteRole('admin'), async (req, res) => {
  const emails = await db.all('SELECT * FROM email_log ORDER BY id DESC LIMIT 300');
  res.render('emails', { title: 'Email log', emails, smtp: require('../mailer').configured });
});

module.exports = router;
