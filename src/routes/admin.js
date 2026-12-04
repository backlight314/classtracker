const router = require('express').Router();
const db = require('../db');
const notify = require('../notify');
const { requireRole, sendInvite } = require('../auth');
const { parseLocal, toInput } = require('../util');

router.use(requireRole('admin'));

// ---------- Rounds ----------
router.get('/', async (req, res) => {
  const rounds = await db.all(`
    SELECT r.*,
      (SELECT COUNT(*) FROM round_students WHERE round_id = r.id) AS selected,
      (SELECT COUNT(*) FROM bookings WHERE round_id = r.id) AS booked,
      (SELECT COUNT(*) FROM bookings WHERE round_id = r.id AND status = 'completed') AS completed,
      (SELECT COUNT(*) FROM slots WHERE round_id = r.id) AS slots
    FROM rounds r ORDER BY r.booking_deadline DESC`);
  res.render('admin_index', { title: 'Rounds', rounds, defaultDeadline: toInput(Date.now() + 7 * 24 * 3600e3) });
});

function readRound(body) {
  const deadline = parseLocal(body.booking_deadline);
  const cutoff = parseInt(body.cancel_cutoff_hours, 10);
  const minutes = parseInt(body.slot_minutes, 10);
  if (!body.name?.trim() || !deadline || !(cutoff >= 0) || !(minutes >= 5 && minutes <= 240)) return null;
  return { name: body.name.trim(), description: (body.description || '').trim(), deadline, cutoff, minutes };
}

router.post('/rounds', async (req, res) => {
  const r = readRound(req.body);
  if (!r) { req.flash('error', 'Please fill in a name, a deadline, a cutoff ≥ 0 and a slot length of 5–240 minutes.'); return res.redirect('/admin'); }
  const out = await db.run('INSERT INTO rounds (name, description, booking_deadline, cancel_cutoff_hours, slot_minutes, created_at) VALUES (?,?,?,?,?,?)',
    r.name, r.description, r.deadline, r.cutoff, r.minutes, Date.now());
  req.flash('ok', 'Round created. Now select students and ask TAs to add availability.');
  res.redirect(`/admin/rounds/${out.lastInsertRowid}`);
});

const getRound = (id) => db.get('SELECT * FROM rounds WHERE id = ?', id);

router.get('/rounds/:id', async (req, res) => {
  const round = await getRound(req.params.id);
  if (!round) return res.redirect('/admin');
  const [selected, others, taLoad, events] = await Promise.all([
    db.all(`
      SELECT u.id, u.name, u.email, rs.notified, b.id AS booking_id, b.status, b.score,
             s.start_at, ta.name AS ta_name
      FROM round_students rs
      JOIN users u ON u.id = rs.student_id
      LEFT JOIN bookings b ON b.round_id = rs.round_id AND b.student_id = u.id
      LEFT JOIN slots s ON s.id = b.slot_id
      LEFT JOIN users ta ON ta.id = s.ta_id
      WHERE rs.round_id = ? ORDER BY (b.id IS NOT NULL), u.name`, round.id),
    db.all(`
      SELECT u.id, u.name, u.email,
        (SELECT COUNT(*) FROM round_students x WHERE x.student_id = u.id) AS times_selected
      FROM users u WHERE u.role = 'student'
        AND u.id NOT IN (SELECT student_id FROM round_students WHERE round_id = ?)
      ORDER BY u.name`, round.id),
    db.all(`
      SELECT ta.name, COUNT(s.id) AS slots, COUNT(b.id) AS booked
      FROM slots s JOIN users ta ON ta.id = s.ta_id LEFT JOIN bookings b ON b.slot_id = s.id
      WHERE s.round_id = ? GROUP BY ta.id ORDER BY ta.name`, round.id),
    db.all(`
      SELECT e.*, a.name AS actor_name, st.name AS student_name FROM events e
      LEFT JOIN users a ON a.id = e.actor_id LEFT JOIN users st ON st.id = e.student_id
      WHERE e.round_id = ? ORDER BY e.created_at DESC LIMIT 100`, round.id),
  ]);
  res.render('admin_round', { title: round.name, round, selected, others, taLoad, events });
});

router.post('/rounds/:id/edit', async (req, res) => {
  const r = readRound(req.body);
  if (!r) req.flash('error', 'Invalid values.');
  else {
    await db.run('UPDATE rounds SET name=?, description=?, booking_deadline=?, cancel_cutoff_hours=?, slot_minutes=? WHERE id=?',
      r.name, r.description, r.deadline, r.cutoff, r.minutes, req.params.id);
    req.flash('ok', 'Round updated.');
  }
  res.redirect(`/admin/rounds/${req.params.id}`);
});

router.post('/rounds/:id/delete', async (req, res) => {
  const id = req.params.id;
  await db.batch([
    ['DELETE FROM reminders WHERE round_id = ?', id],
    ['DELETE FROM bookings WHERE round_id = ?', id],
    ['DELETE FROM slots WHERE round_id = ?', id],
    ['DELETE FROM round_students WHERE round_id = ?', id],
    ['DELETE FROM events WHERE round_id = ?', id],
    ['DELETE FROM rounds WHERE id = ?', id],
  ]);
  req.flash('ok', 'Round deleted.');
  res.redirect('/admin');
});

async function addStudents(roundId, ids) {
  if (!ids.length) return 0;
  const rs = await db.batch(ids.map((id) =>
    ["INSERT OR IGNORE INTO round_students (round_id, student_id) SELECT ?, id FROM users WHERE id = ? AND role = 'student'", roundId, id]));
  return rs.reduce((n, r) => n + r.changes, 0);
}

router.post('/rounds/:id/students', async (req, res) => {
  const ids = [].concat(req.body.student_ids || []).map(Number).filter(Boolean);
  const n = await addStudents(req.params.id, ids);
  req.flash('ok', `Selected ${n} student(s). Use the "Email selected students" button to notify them.`);
  res.redirect(`/admin/rounds/${req.params.id}`);
});

// Pick N students, favouring those selected the fewest times so far.
router.post('/rounds/:id/random', async (req, res) => {
  const n = Math.max(0, parseInt(req.body.count, 10) || 0);
  const ids = (await db.all(`
    SELECT u.id FROM users u WHERE u.role = 'student'
      AND u.id NOT IN (SELECT student_id FROM round_students WHERE round_id = ?)
    ORDER BY (SELECT COUNT(*) FROM round_students x WHERE x.student_id = u.id), RANDOM() LIMIT ?`, req.params.id, n)).map((r) => r.id);
  const added = await addStudents(req.params.id, ids);
  req.flash('ok', `Randomly selected ${added} student(s) (fewest past reviews first).`);
  res.redirect(`/admin/rounds/${req.params.id}`);
});

router.post('/rounds/:id/students/:sid/remove', async (req, res) => {
  const { id, sid } = req.params;
  const b = await db.get('SELECT id FROM bookings WHERE round_id = ? AND student_id = ?', id, sid);
  if (b) {
    const info = await notify.bookingInfo(b.id);
    await db.run('DELETE FROM bookings WHERE id = ?', b.id);
    notify.cancelled(info, true);
  }
  await db.run('DELETE FROM round_students WHERE round_id = ? AND student_id = ?', id, sid);
  await db.logEvent(id, req.user.id, sid, 'unselected', b ? 'booking cancelled' : null);
  req.flash('ok', 'Student removed from this round.');
  res.redirect(`/admin/rounds/${id}`);
});

router.post('/rounds/:id/notify', async (req, res) => {
  const round = await getRound(req.params.id);
  if (!round) return res.redirect('/admin');
  const pending = await db.all(`
    SELECT u.* FROM round_students rs JOIN users u ON u.id = rs.student_id
    WHERE rs.round_id = ? AND rs.notified = 0`, round.id);
  for (const s of pending) {
    notify.selected(round, s);
    await db.run('UPDATE round_students SET notified = 1 WHERE round_id = ? AND student_id = ?', round.id, s.id);
  }
  req.flash('ok', `Emailed ${pending.length} newly selected student(s).`);
  res.redirect(`/admin/rounds/${round.id}`);
});

// ---------- Roster ----------
router.get('/users', async (req, res) => {
  const users = await db.all(`SELECT *, (password_hash IS NOT NULL) AS active FROM users
    ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'ta' THEN 1 ELSE 2 END, name`);
  res.render('admin_users', { title: 'Roster', users });
});

// Bulk import. One per line: email, name, role (role optional, defaults to student).
router.post('/users/import', async (req, res) => {
  const lines = (req.body.rows || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errors = [];
  const created = [];
  for (const line of lines) {
    const [email, name, roleRaw] = line.split(/[,\t]/).map((s) => (s || '').trim());
    const role = (roleRaw || 'student').toLowerCase();
    if (/^email$/i.test(email)) continue; // header row
    if (!/^\S+@\S+\.\S+$/.test(email) || !name || !['admin', 'ta', 'student'].includes(role)) { errors.push(line); continue; }
    if (await db.get('SELECT id FROM users WHERE email = ?', email)) continue;
    const r = await db.run('INSERT INTO users (email, name, role, created_at) VALUES (?,?,?,?)', email, name, role, Date.now());
    created.push({ id: r.lastInsertRowid, email, name });
  }
  if (req.body.send_invites) for (const u of created) await sendInvite(u);
  req.flash(errors.length ? 'error' : 'ok',
    `Added ${created.length} user(s)${req.body.send_invites ? ' and emailed invites' : ''}.` +
    (errors.length ? ` Skipped ${errors.length} invalid line(s): ${errors.slice(0, 3).join(' | ')}` : ''));
  res.redirect('/admin/users');
});

router.post('/users/:id/invite', async (req, res) => {
  const u = await db.get('SELECT * FROM users WHERE id = ?', req.params.id);
  if (u) { await sendInvite(u, !!u.password_hash); req.flash('ok', `Link emailed to ${u.email}.`); }
  res.redirect('/admin/users');
});

router.post('/users/:id/role', async (req, res) => {
  if (Number(req.params.id) === req.user.id) { req.flash('error', "You can't change your own role."); return res.redirect('/admin/users'); }
  if (['admin', 'ta', 'student'].includes(req.body.role)) await db.run('UPDATE users SET role = ? WHERE id = ?', req.body.role, req.params.id);
  res.redirect('/admin/users');
});

router.post('/users/:id/delete', async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) { req.flash('error', "You can't delete yourself."); return res.redirect('/admin/users'); }
  await db.batch([
    ['DELETE FROM bookings WHERE student_id = ? OR slot_id IN (SELECT id FROM slots WHERE ta_id = ?)', id, id],
    ['DELETE FROM slots WHERE ta_id = ?', id],
    ['DELETE FROM round_students WHERE student_id = ?', id],
    ['DELETE FROM reminders WHERE student_id = ?', id],
    ['UPDATE events SET actor_id = NULL WHERE actor_id = ?', id],
    ['UPDATE events SET student_id = NULL WHERE student_id = ?', id],
    ['DELETE FROM users WHERE id = ?', id],
  ]);
  req.flash('ok', 'User deleted.');
  res.redirect('/admin/users');
});

// ---------- Gradebook ----------
async function gradebook() {
  const [rounds, students, selRows, bookingRows] = await Promise.all([
    db.all('SELECT * FROM rounds ORDER BY booking_deadline'),
    db.all("SELECT id, name, email FROM users WHERE role = 'student' ORDER BY name"),
    db.all('SELECT round_id, student_id FROM round_students'),
    db.all('SELECT round_id, student_id, status, score, feedback FROM bookings'),
  ]);
  const sel = new Set(selRows.map((r) => `${r.round_id}:${r.student_id}`));
  const bookings = new Map(bookingRows.map((b) => [`${b.round_id}:${b.student_id}`, b]));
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

router.get('/gradebook', async (req, res) => res.render('gradebook', { title: 'Gradebook', ...(await gradebook()) }));

router.get('/gradebook.csv', async (req, res) => {
  const { rounds, rows } = await gradebook();
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [['email', 'name', ...rounds.map((r) => r.name)].map(q).join(',')]
    .concat(rows.map((s) => [s.email, s.name, ...s.cells.map((c) => c.text)].map(q).join(',')))
    .join('\n');
  res.attachment('gradebook.csv').type('text/csv').send(csv);
});

// ---------- Email log ----------
router.get('/emails', async (req, res) => {
  const emails = await db.all('SELECT * FROM email_log ORDER BY id DESC LIMIT 200');
  res.render('emails', { title: 'Email log', emails, smtp: require('../mailer').configured });
});

module.exports = router;
