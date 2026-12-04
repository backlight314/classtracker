require('dotenv').config({ quiet: true });
if (process.env.TIMEZONE) process.env.TZ = process.env.TIMEZONE;

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const db = require('./db');
const DbStore = require('./sessionStore');
const jobs = require('./jobs');
const util = require('./util');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);

app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/healthz', (req, res) => res.send('ok'));

// Called by an external scheduler (e.g. cron-job.org) every 10–15 min.
// Auth: header "Authorization: Bearer <CRON_SECRET>" or ?key=<CRON_SECRET>.
app.all('/jobs/run', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '') || req.query.key;
  if (!secret || given !== secret) return res.status(403).json({ ok: false });
  res.json({ ok: true, ...(await jobs.run()) });
});

if (!process.env.SESSION_SECRET) console.warn('WARNING: SESSION_SECRET not set; using an insecure default.');
app.use(session({
  store: new DbStore(),
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', maxAge: 7 * 24 * 3600e3 },
}));

app.use(async (req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(16).toString('hex');
  Object.assign(res.locals, util, {
    user: null,
    flash: null,
    csrfField: () => `<input type="hidden" name="_csrf" value="${req.session.csrf}">`,
    now: Date.now(),
    path: req.path,
  });
  if (req.method === 'POST' && (req.body || {})._csrf !== req.session.csrf) {
    return res.status(403).render('error', { title: 'Expired form', message: 'This form expired. Go back, reload the page and try again.' });
  }
  req.user = req.session.userId
    ? (await db.get('SELECT id, email, name, role FROM users WHERE id = ?', req.session.userId)) || null
    : null;
  req.flash = (type, msg) => { req.session.flash = { type, msg }; };
  res.locals.user = req.user;
  res.locals.flash = req.session.flash || null;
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

db.init().then(() => {
  jobs.start();
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`ClassTracker running on ${util.baseUrl()} (port ${port}) · db: ${db.url.startsWith('file:') ? 'local file' : 'remote'}`));
}).catch((e) => { console.error('Database init failed:', e); process.exit(1); });
