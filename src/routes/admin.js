const router = require('express').Router();
const db = require('../db');
const notify = require('../notify');
const { requireRole, sendInvite } = require('../auth');
const { parseLocal, toInput } = require('../util');

router.use(requireRole('admin'));

// ---------- Rounds ----------
router.get('/', (req, res) => {
  const rounds = db.prepare(`
    SELECT r.*,
      (SELECT COUNT(*) FROM round_students WHERE round_id = r.id) AS selected,
      (SELECT COUNT(*) FROM bookings WHERE round_id = r.id) AS booked,
      (SELECT COUNT(*) FROM bookings WHERE round_id = r.id AND status = 'completed') AS completed,
      (SELECT COUNT(*) FROM slots WHERE round_id = r.id) AS slots
    FROM rounds r ORDER BY r.booking_deadline DESC`).all();
  res.render('admin_index', { title: 'Rounds', rounds, defaultDeadline: toInput(Date.now() + 7 * 24 * 3600e3) });
});

function readRound(body) {
  const deadline = parseLocal(body.booking_deadline);
  const cutoff = parseInt(body.cancel_cutoff_hours, 10);
  const minutes = parseInt(body.slot_minutes, 10);
  if (!body.name?.trim() || !deadline || !(cutoff >= 0) || !(minutes >= 5 && minutes <= 240)) return null;
  return { name: body.name.trim(), description: (body.description || '').trim(), deadline, cutoff, minutes };
}

router.post('/rounds', (req, res) => {
  const r = readRound(req.body);
  if (!r) { req.flash('error', 'Please fill in a name, a deadline, a cutoff ≥ 0 and a slot length of 5–240 minutes.'); return res.redirect('/admin'); }
  const out = db.prepare('INSERT INTO rounds (name, description, booking_deadline, cancel_cutoff_hours, slot_minutes, created_at) VALUES (?,?,?,?,?,?)')
    .run(r.name, r.description, r.deadline, r.cutoff, r.minutes, Date.now());
  req.flash('ok', 'Round created. Now select students and ask TAs to add availability.');
  res.redirect(`/admin/rounds/${out.lastInsertRowid}`);
});

const getRound = (id) => db.prepare('SELECT * FROM rounds WHERE id = ?').get(id);

router.get('/rounds/:id', (req, res) => {
  const round = getRound(req.params.id);
  if (!round) return res.redirect('/admin');
  const selected = db.prepare(`
    SELECT u.id, u.name, u.email, rs.notified, b.id AS booking_id, b.status, b.score,
           s.start_at, ta.name AS ta_name
    FROM round_students rs
    JOIN users u ON u.id = rs.student_id
    LEFT JOIN bookings b ON b.round_id = rs.round_id AND b.student_id = u.id
    LEFT JOIN slots s ON s.id = b.slot_id
    LEFT JOIN users ta ON ta.id = s.ta_id
    WHERE rs.round_id = ? ORDER BY (b.id IS NOT NULL), u.name`).all(round.id);
  const others = db.prepare(`
    SELECT u.id, u.name, u.email,
      (SELECT COUNT(*) FROM round_students x WHERE x.student_id = u.id) AS times_selected
    FROM users u WHERE u.role = 'student'
      AND u.id NOT IN (SELECT student_id FROM round_students WHERE round_id = ?)
    ORDER BY u.name`).all(round.id);
  const taLoad = db.prepare(`
    SELECT ta.name, COUNT(s.id) AS slots, COUNT(b.id) AS booked
    FROM slots s JOIN users ta ON ta.id = s.ta_id LEFT JOIN bookings b ON b.slot_id = s.id
    WHERE s.round_id = ? GROUP BY ta.id ORDER BY ta.name`).all(round.id);
  const events = db.prepare(`
    SELECT e.*, a.name AS actor_name, st.name AS student_name FROM events e
    LEFT JOIN users a ON a.id = e.actor_id LEFT JOIN users st ON st.id = e.student_id
    WHERE e.round_id = ? ORDER BY e.created_at DESC LIMIT 100`).all(round.id);
  res.render('admin_round', { title: round.name, round, selected, others, taLoad, events });
});

router.post('/rounds/:id/edit', (req, res) => {
  const r = readRound(req.body);
  if (!r) req.flash('error', 'Invalid values.');
  else {
    db.prepare('UPDATE rounds SET name=?, description=?, booking_deadline=?, cancel_cutoff_hours=?, slot_minutes=? WHERE id=?')
      .run(r.name, r.description, r.deadline, r.cutoff, r.minutes, req.params.id);
    req.flash('ok', 'Round updated.');
  }
  res.redirect(`/admin/rounds/${req.params.id}`);
});

router.post('/rounds/:id/delete', (req, res) => {
  db.prepare('DELETE FROM rounds WHERE id = ?').run(req.params.id);
  req.flash('ok', 'Round deleted.');
  res.redirect('/admin');
});

const addStudents = db.transaction((roundId, ids) => {
  const ins = db.prepare("INSERT OR IGNORE INTO round_students (round_id, student_id) SELECT ?, id FROM users WHERE id = ? AND role = 'student'");
  return ids.reduce((n, id) => n + ins.run(roundId, id).changes, 0);
});

router.post('/rounds/:id/students', (req, res) => {
  const ids = [].concat(req.body.student_ids || []).map(Number).filter(Boolean);
  const n = addStudents(req.params.id, ids);
  req.flash('ok', `Selected ${n} student(s). Click "Email selected students" to notify them.`);
  res.redirect(`/admin/rounds/${req.params.id}`);
});

// Pick N students, favouring those selected the fewest times so far.
router.post('/rounds/:id/random', (req, res) => {
  const n = Math.max(0, parseInt(req.body.count, 10) || 0);
  const ids = db.prepare(`
    SELECT u.id FROM users u WHERE u.role = 'student'
      AND u.id NOT IN (SELECT student_id FROM round_students WHERE round_id = ?)
    ORDER BY (SELECT COUNT(*) FROM round_students x WHERE x.student_id = u.id), RANDOM() LIMIT ?`)
    .all(req.params.id, n).map((r) => r.id);
  const added = addStudents(req.params.id, ids);
  req.flash('ok', `Randomly selected ${added} student(s) (fewest past reviews first).`);
  res.redirect(`/admin/rounds/${req.params.id}`);
});

router.post('/rounds/:id/students/:sid/remove', (req, res) => {
  const b = db.prepare('SELECT id FROM bookings WHERE round_id = ? AND student_id = ?').get(req.params.id, req.params.sid);
  if (b) {
    const info = notify.bookingInfo(b.id);
    db.prepare('DELETE FROM bookings WHERE id = ?').run(b.id);
    notify.cancelled(info, true);
  }
  db.prepare('DELETE FROM round_students WHERE round_id = ? AND student_id = ?').run(req.params.id, req.params.sid);
  db.logEvent(req.params.id, req.user.id, req.params.sid, 'unselected', b ? 'booking cancelled' : null);
  req.flash('ok', 'Student removed from this round.');
  res.redirect(`/admin/rounds/${req.params.id}`);
});

router.post('/rounds/:id/notify', (req, res) => {
  const round = getRound(req.params.id);
  const pending = db.prepare(`
    SELECT u.* FROM round_students rs JOIN users u ON u.id = rs.student_id
    WHERE rs.round_id = ? AND rs.notified = 0`).all(round.id);
  const mark = db.prepare('UPDATE round_students SET notified = 1 WHERE round_id = ? AND student_id = ?');
  for (const s of pending) { notify.selected(round, s); mark.run(round.id, s.id); }
  req.flash('ok', `Emailed ${pending.length} newly selected student(s).`);
  res.redirect(`/admin/rounds/${round.id}`);
});

// ---------- Roster ----------
router.get('/users', (req, res) => {
  const users = db.prepare(`SELECT *, (password_hash IS NOT NULL) AS active FROM users
    ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'ta' THEN 1 ELSE 2 END, name`).all();
  res.render('admin_users', { title: 'Roster', users });
});

// Bulk import. One per line: email, name, role (role optional, defaults to student).
router.post('/users/import', (req, res) => {
  const lines = (req.body.rows || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const exists = db.prepare('SELECT id FROM users WHERE email = ?');
  const ins = db.prepare('INSERT INTO users (email, name, role, created_at) VALUES (?,?,?,?)');
  const errors = [];
  const created = [];
  for (const line of lines) {
    const [email, name, roleRaw] = line.split(/[,\t]/).map((s) => (s || '').trim());
    const role = (roleRaw || 'student').toLowerCase();
    if (/^email$/i.test(email)) continue; // header row
    if (!/^\S+@\S+\.\S+$/.test(email) || !name || !['admin', 'ta', 'student'].includes(role)) { errors.push(line); continue; }
    if (exists.get(email)) continue;
    const r = ins.run(email, name, role, Date.now());
    created.push({ id: r.lastInsertRowid, email, name });
  }
  if (req.body.send_invites) created.forEach((u) => sendInvite(u));
  req.flash(errors.length ? 'error' : 'ok',
    `Added ${created.length} user(s)${req.body.send_invites ? ' and emailed invites' : ''}.` +
    (errors.length ? ` Skipped ${errors.length} invalid line(s): ${errors.slice(0, 3).join(' | ')}` : ''));
  res.redirect('/admin/users');
});

router.post('/users/:id/invite', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (u) { sendInvite(u, !!u.password_hash); req.flash('ok', `Link emailed to ${u.email}.`); }
  res.redirect('/admin/users');
});

router.post('/users/:id/role', (req, res) => {
  if (Number(req.params.id) === req.user.id) { req.flash('error', "You can't change your own role."); return res.redirect('/admin/users'); }
  if (['admin', 'ta', 'student'].includes(req.body.role)) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(req.body.role, req.params.id);
  res.redirect('/admin/users');
});

router.post('/users/:id/delete', (req, res) => {
  if (Number(req.params.id) === req.user.id) { req.flash('error', "You can't delete yourself."); return res.redirect('/admin/users'); }
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  req.flash('ok', 'User deleted.');
  res.redirect('/admin/users');
});

// ---------- Gradebook ----------
function gradebook() {
  const rounds = db.prepare('SELECT * FROM rounds ORDER BY booking_deadline').all();
  const students = db.prepare("SELECT id, name, email FROM users WHERE role = 'student' ORDER BY name").all();
  const sel = new Set(db.prepare('SELECT round_id, student_id FROM round_students').all().map((r) => `${r.round_id}:${r.student_id}`));
  const bookings = new Map(db.prepare('SELECT round_id, student_id, status, score, feedback FROM bookings').all()
    .map((b) => [`${b.round_id}:${b.student_id}`, b]));
  const now = Date.now();
  const cell = (r, s) => {
    const k = `${r.id}:${s.id}`, b = bookings.get(k);
    if (b?.status === 'completed') return { text: String(b.score ?? ''), cls: 'done', title: b.feedback || '' };
    if (b?.status === 'no_show') return { text: 'No-show', cls: 'bad' };
    if (b) return { text: 'Booked', cls: 'pending' };
    if (sel.has(k)) return r.booking_deadline < now ? { text: 'Never booked', cls: 'bad' } : { text: 'Not booked', cls: 'warn' };
    return { text: '', cls: '' };
  };
  return { rounds, rows: students.map((s) => ({ ...s, cells: rounds.map((r) => cell(r, s)) })) };
}

router.get('/gradebook', (req, res) => res.render('gradebook', { title: 'Gradebook', ...gradebook() }));

router.get('/gradebook.csv', (req, res) => {
  const { rounds, rows } = gradebook();
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [['email', 'name', ...rounds.map((r) => r.name)].map(q).join(',')]
    .concat(rows.map((s) => [s.email, s.name, ...s.cells.map((c) => c.text)].map(q).join(',')))
    .join('\n');
  res.attachment('gradebook.csv').type('text/csv').send(csv);
});

// ---------- Email log ----------
router.get('/emails', (req, res) => {
  const emails = db.prepare('SELECT * FROM email_log ORDER BY id DESC LIMIT 200').all();
  res.render('emails', { title: 'Email log', emails, smtp: require('../mailer').configured });
});

module.exports = router;
