require('dotenv').config();
if (process.env.TIMEZONE) process.env.TZ = process.env.TIMEZONE;

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const SqliteStore = require('better-sqlite3-session-store')(session);
const db = require('./db');
const util = require('./util');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);

app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '..', 'public')));

if (!process.env.SESSION_SECRET) console.warn('WARNING: SESSION_SECRET not set; using an insecure default.');
app.use(session({
  store: new SqliteStore({ client: db, expired: { clear: true, intervalMs: 15 * 60e3 } }),
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', maxAge: 7 * 24 * 3600e3 },
}));

app.use((req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(16).toString('hex');
  if (req.method === 'POST' && (req.body || {})._csrf !== req.session.csrf) {
    return res.status(403).render('error', { title: 'Expired form', message: 'This form expired. Go back, reload the page and try again.', user: null, flash: null });
  }
  req.user = req.session.userId
    ? db.prepare('SELECT id, email, name, role FROM users WHERE id = ?').get(req.session.userId)
    : null;
  req.flash = (type, msg) => { req.session.flash = { type, msg }; };
  Object.assign(res.locals, util, {
    user: req.user,
    flash: req.session.flash || null,
    csrfField: () => `<input type="hidden" name="_csrf" value="${req.session.csrf}">`,
    now: Date.now(),
    path: req.path,
  });
  delete req.session.flash;
  next();
});

app.use(require('./routes/auth'));
app.use('/admin', require('./routes/admin'));
app.use('/ta', require('./routes/ta'));
app.use('/student', require('./routes/student'));

app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'Page not found.' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { title: 'Error', message: 'Something went wrong.' });
});

require('./jobs').start();

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`ClassTracker running on ${util.baseUrl()} (port ${port})`));
