const crypto = require('crypto');
const db = require('./db');
const notify = require('./notify');
const google = require('./google');

const forbid = (res, message = "You don't have access to this page.") =>
  res.status(403).render('error', { title: 'Forbidden', message });

const requireLogin = (req, res, next) => (req.user ? next() : res.redirect('/login'));

const requireSiteRole = (...roles) => (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  if (!roles.includes(req.user.site_role)) return forbid(res);
  next();
};

const canCreateCourses = (u) => u && (u.site_role === 'admin' || u.site_role === 'professor');

// Loads /c/:cid and the user's role in it. Site admins act as instructors everywhere.
async function loadCourse(req, res, next) {
  if (!req.user) return res.redirect('/login');
  const course = await db.get('SELECT * FROM courses WHERE id = ?', Number(req.params.cid));
  if (!course) return res.status(404).render('error', { title: 'Not found', message: 'That class does not exist.' });
  let role = (await db.get('SELECT role FROM course_members WHERE course_id = ? AND user_id = ?', course.id, req.user.id))?.role;
  if (!role && req.user.site_role === 'admin') role = 'instructor';
  if (!role) return forbid(res, "You're not on this class's roster.");
  req.course = course;
  req.courseRole = role;
  Object.assign(res.locals, { course, courseRole: role, cbase: `/c/${course.id}` });
  next();
}

const requireCourseRole = (...roles) => (req, res, next) =>
  (roles.includes(req.courseRole) ? next() : forbid(res));

async function createToken(user) {
  const token = crypto.randomBytes(24).toString('hex');
  await db.run('UPDATE users SET invite_token = ?, invite_expires = ? WHERE id = ?', token, Date.now() + 14 * 24 * 3600e3, user.id);
  return token;
}

// Tell someone they were added to a class. New users without Google sign-in get a set-password link.
async function sendWelcome(user, course, role) {
  const fresh = await db.get('SELECT * FROM users WHERE id = ?', user.id);
  const token = !google.enabled() && !fresh.password_hash ? await createToken(fresh) : null;
  notify.welcome(fresh, course, role, token);
}

async function sendReset(user) {
  notify.invite(user, await createToken(user), true);
}

module.exports = { requireLogin, requireSiteRole, canCreateCourses, loadCourse, requireCourseRole, sendWelcome, sendReset, createToken };
