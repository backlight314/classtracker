// Instructor pages for one class: rounds, roster, gradebook, settings. Mounted at /c/:cid/manage.
const router = require('express').Router({ mergeParams: true });
const db = require('../db');
const notify = require('../notify');
const { loadCourse, requireCourseRole, sendWelcome } = require('../auth');
const { parseLocal, toInput, baseUrl, parseDates } = require('../util');
const { newCode } = require('../join');

router.use(loadCourse, requireCourseRole('instructor'));

const base = (req) => `/c/${req.course.id}/manage`;
const getRound = (req, id = req.params.rid) => db.get('SELECT * FROM rounds WHERE id = ? AND course_id = ?', id, req.course.id);

// ---------- Rounds ----------
router.get('/', async (req, res) => {
  const rounds = await db.all(`
    SELECT r.*,
      (SELECT COUNT(*) FROM round_students WHERE round_id = r.id) AS selected,
      (SELECT COUNT(*) FROM bookings WHERE round_id = r.id) AS booked,
      (SELECT COUNT(*) FROM bookings WHERE round_id = r.id AND status = 'completed') AS completed,
      (SELECT COUNT(*) FROM slots WHERE round_id = r.id) AS slots
    FROM rounds r WHERE r.course_id = ? ORDER BY r.booking_deadline DESC`, req.course.id);
  const counts = await db.get(`SELECT SUM(role = 'student') AS students, SUM(role = 'ta') AS tas FROM course_members WHERE course_id = ?`, req.course.id);
  res.render('manage_index', { title: req.course.name, rounds, counts, defaultDeadline: toInput(Date.now() + 7 * 24 * 3600e3) });
});

// Start/end date -> stored list of every day in between (inclusive), max 90 days. Empty = any day.
function reviewRange(body) {
  const [start, end] = parseDates(`${body.review_start || ''},${body.review_end || ''}`).length === 2
    ? [body.review_start, body.review_end].sort() : [body.review_start || body.review_end, body.review_start || body.review_end];
  if (!start || !parseDates(start).length) return null;
  const days = [];
  for (let d = new Date(`${start}T12:00`); days.length < 90; d.setDate(d.getDate() + 1)) {
    const k = toInput(d.getTime()).slice(0, 10);
    days.push(k);
    if (k >= end) break;
  }
  return days.join(',');
}

function readRound(body) {
  const deadline = parseLocal(body.booking_deadline);
  const cutoff = parseInt(body.cancel_cutoff_hours, 10);
  const minutes = parseInt(body.slot_minutes, 10);
  if (!body.name?.trim() || !deadline || !(cutoff >= 0) || !(minutes >= 5 && minutes <= 240)) return null;
  return { name: body.name.trim(), description: (body.description || '').trim(), deadline, cutoff, minutes, dates: reviewRange(body) };
}

router.post('/rounds', async (req, res) => {
  const r = readRound(req.body);
  if (!r) { req.flash('error', 'Please fill in a name, a deadline, a cutoff ≥ 0 and a slot length of 5–240 minutes.'); return res.redirect(base(req)); }
  const out = await db.run('INSERT INTO rounds (course_id, name, description, booking_deadline, cancel_cutoff_hours, slot_minutes, review_dates, created_at) VALUES (?,?,?,?,?,?,?,?)',
    req.course.id, r.name, r.description, r.deadline, r.cutoff, r.minutes, r.dates, Date.now());
  req.flash('ok', 'Round created. Now select students and ask TAs to add availability.');
  res.redirect(`${base(req)}/rounds/${out.lastInsertRowid}`);
});

router.get('/rounds/:rid', async (req, res) => {
  const round = await getRound(req);
  if (!round) return res.redirect(base(req));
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
        (SELECT COUNT(*) FROM round_students x JOIN rounds xr ON xr.id = x.round_id
          WHERE x.student_id = u.id AND xr.course_id = m.course_id) AS times_selected
      FROM course_members m JOIN users u ON u.id = m.user_id
      WHERE m.course_id = ? AND m.role = 'student'
        AND u.id NOT IN (SELECT student_id FROM round_students WHERE round_id = ?)
      ORDER BY u.name`, req.course.id, round.id),
    db.all(`
      SELECT ta.name, COUNT(s.id) AS slots, COUNT(b.id) AS booked
      FROM slots s JOIN users ta ON ta.id = s.ta_id LEFT JOIN bookings b ON b.slot_id = s.id
      WHERE s.round_id = ? GROUP BY ta.id ORDER BY ta.name`, round.id),
    db.all(`
      SELECT e.*, a.name AS actor_name, st.name AS student_name FROM events e
      LEFT JOIN users a ON a.id = e.actor_id LEFT JOIN users st ON st.id = e.student_id
      WHERE e.round_id = ? ORDER BY e.created_at DESC LIMIT 100`, round.id),
  ]);
  res.render('manage_round', { title: round.name, round, selected, others, taLoad, events });
});

router.post('/rounds/:rid/edit', async (req, res) => {
  const round = await getRound(req);
  const r = readRound(req.body);
  if (!round || !r) req.flash('error', 'Invalid values.');
  else {
    await db.run('UPDATE rounds SET name=?, description=?, booking_deadline=?, cancel_cutoff_hours=?, slot_minutes=?, review_dates=? WHERE id=?',
      r.name, r.description, r.deadline, r.cutoff, r.minutes, r.dates, round.id);
    req.flash('ok', 'Round updated.');
  }
  res.redirect(`${base(req)}/rounds/${req.params.rid}`);
});

const deleteRoundStmts = (sqlRounds, ...args) => [
  [`DELETE FROM reminders WHERE round_id IN (${sqlRounds})`, ...args],
  [`DELETE FROM bookings WHERE round_id IN (${sqlRounds})`, ...args],
  [`DELETE FROM slots WHERE round_id IN (${sqlRounds})`, ...args],
  [`DELETE FROM round_students WHERE round_id IN (${sqlRounds})`, ...args],
  [`DELETE FROM events WHERE round_id IN (${sqlRounds})`, ...args],
];

router.post('/rounds/:rid/delete', async (req, res) => {
  const round = await getRound(req);
  if (round) await db.batch([...deleteRoundStmts('?', round.id), ['DELETE FROM rounds WHERE id = ?', round.id]]);
  req.flash('ok', 'Round deleted.');
  res.redirect(base(req));
});

async function addStudents(req, roundId, ids) {
  if (!ids.length) return 0;
  const rs = await db.batch(ids.map((id) => [
    `INSERT OR IGNORE INTO round_students (round_id, student_id)
     SELECT ?, user_id FROM course_members WHERE course_id = ? AND user_id = ? AND role = 'student'`, roundId, req.course.id, id]));
  return rs.reduce((n, r) => n + r.changes, 0);
}

router.post('/rounds/:rid/students', async (req, res) => {
  const round = await getRound(req);
  if (!round) return res.redirect(base(req));
  const n = await addStudents(req, round.id, [].concat(req.body.student_ids || []).map(Number).filter(Boolean));
  req.flash('ok', `Selected ${n} student(s). Use the "Email selected students" button to notify them.`);
  res.redirect(`${base(req)}/rounds/${round.id}`);
});

// Pick N students from this class, favouring those selected the fewest times in this class.
router.post('/rounds/:rid/random', async (req, res) => {
  const round = await getRound(req);
  if (!round) return res.redirect(base(req));
  const n = Math.max(0, parseInt(req.body.count, 10) || 0);
  const ids = (await db.all(`
    SELECT m.user_id AS id FROM course_members m
    WHERE m.course_id = ? AND m.role = 'student'
      AND m.user_id NOT IN (SELECT student_id FROM round_students WHERE round_id = ?)
    ORDER BY (SELECT COUNT(*) FROM round_students x JOIN rounds xr ON xr.id = x.round_id
              WHERE x.student_id = m.user_id AND xr.course_id = m.course_id), RANDOM()
    LIMIT ?`, req.course.id, round.id, n)).map((r) => r.id);
  const added = await addStudents(req, round.id, ids);
  req.flash('ok', `Randomly selected ${added} student(s) (fewest past reviews first).`);
  res.redirect(`${base(req)}/rounds/${round.id}`);
});

router.post('/rounds/:rid/students/:sid/remove', async (req, res) => {
  const round = await getRound(req);
  if (!round) return res.redirect(base(req));
  const sid = Number(req.params.sid);
  const b = await db.get('SELECT id FROM bookings WHERE round_id = ? AND student_id = ?', round.id, sid);
  if (b) {
    const info = await notify.bookingInfo(b.id);
    await db.run('DELETE FROM bookings WHERE id = ?', b.id);
    notify.cancelled(info, true);
  }
  await db.run('DELETE FROM round_students WHERE round_id = ? AND student_id = ?', round.id, sid);
  await db.logEvent(round.id, req.user.id, sid, 'unselected', b ? 'booking cancelled' : null);
  req.flash('ok', 'Student removed from this round.');
  res.redirect(`${base(req)}/rounds/${round.id}`);
});

router.post('/rounds/:rid/notify', async (req, res) => {
  const round = await getRound(req);
  if (!round) return res.redirect(base(req));
  const pending = await db.all(`
    SELECT u.* FROM round_students rs JOIN users u ON u.id = rs.student_id
    WHERE rs.round_id = ? AND rs.notified = 0`, round.id);
  for (const s of pending) {
    notify.selected(req.course, round, s);
    await db.run('UPDATE round_students SET notified = 1 WHERE round_id = ? AND student_id = ?', round.id, s.id);
  }
  req.flash('ok', `Emailed ${pending.length} newly selected student(s).`);
  res.redirect(`${base(req)}/rounds/${round.id}`);
});

// ---------- Roster ----------
router.get('/roster', async (req, res) => {
  const members = await db.all(`
    SELECT u.id, u.name, u.email, m.role, (u.last_login_at IS NOT NULL OR u.password_hash IS NOT NULL) AS joined
    FROM course_members m JOIN users u ON u.id = m.user_id WHERE m.course_id = ?
    ORDER BY CASE m.role WHEN 'instructor' THEN 0 WHEN 'ta' THEN 1 ELSE 2 END, u.name`, req.course.id);
  const google = require('../google');
  res.render('manage_roster', {
    title: `Roster · ${req.course.name}`, members, googleOn: google.enabled(), domains: google.allowedDomains(),
    studentLink: req.course.join_code ? `${baseUrl()}/join/${req.course.join_code}` : null,
    taLink: req.course.ta_join_code ? `${baseUrl()}/join/${req.course.ta_join_code}` : null,
  });
});

// Join links: turn on / reset / turn off, separately for students and TAs.
router.post('/join-links', async (req, res) => {
  const col = req.body.which === 'ta' ? 'ta_join_code' : 'join_code';
  const { action } = req.body;
  if (action === 'on' || action === 'reset') await db.run(`UPDATE courses SET ${col} = ? WHERE id = ?`, newCode(), req.course.id);
  else if (action === 'off') await db.run(`UPDATE courses SET ${col} = NULL WHERE id = ?`, req.course.id);
  else if (action === 'cu_only') await db.run('UPDATE courses SET join_cu_only = ? WHERE id = ?', req.body.value === '1' ? 1 : 0, req.course.id);
  else if (action === 'roster_only') await db.run('UPDATE courses SET join_roster_only = ? WHERE id = ?', req.body.value === '1' ? 1 : 0, req.course.id);
  req.flash('ok', { on: 'Join link created.', reset: 'New link created. The old link no longer works.', off: 'Join link turned off.', roster_only: 'Saved.', cu_only: 'Saved.' }[action] || 'Saved.');
  res.redirect(`${base(req)}/roster`);
});

const ROLE_ALIASES = { student: 'student', s: 'student', ta: 'ta', 'teaching assistant': 'ta', instructor: 'instructor', professor: 'instructor', prof: 'instructor' };

// Bulk add. One per line: email, name, role (role optional, defaults to student).
router.post('/roster/import', async (req, res) => {
  const lines = (req.body.rows || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errors = [], added = [];
  let already = 0;
  for (const line of lines) {
    const [email, name, roleRaw] = line.split(/[,\t]/).map((s) => (s || '').trim());
    if (/^e-?mail$/i.test(email)) continue; // header row
    const role = ROLE_ALIASES[(roleRaw || 'student').toLowerCase()];
    if (!/^\S+@\S+\.\S+$/.test(email) || !role) { errors.push(line); continue; }
    let u = await db.get('SELECT * FROM users WHERE email = ?', email);
    if (!u) {
      if (!name) { errors.push(line); continue; }
      const r = await db.run('INSERT INTO users (email, name, created_at) VALUES (?,?,?)', email.toLowerCase(), name, Date.now());
      u = { id: r.lastInsertRowid, email, name };
    }
    const r = await db.run('INSERT OR IGNORE INTO course_members (course_id, user_id, role, added_at) VALUES (?,?,?,?)', req.course.id, u.id, role, Date.now());
    if (r.changes) added.push({ u, role }); else already++;
  }
  if (req.body.send_invites) for (const { u, role } of added) await sendWelcome(u, req.course, role);
  req.flash(errors.length ? 'error' : 'ok',
    `Added ${added.length} people${req.body.send_invites && added.length ? ' and emailed them' : ''}.` +
    (already ? ` ${already} were already in this class.` : '') +
    (errors.length ? ` Skipped ${errors.length} invalid line(s) (new people need a name): ${errors.slice(0, 3).join(' | ')}` : ''));
  res.redirect(`${base(req)}/roster`);
});

const member = (req) => db.get('SELECT * FROM course_members WHERE course_id = ? AND user_id = ?', req.course.id, req.params.uid);
const instructorCount = async (req) => (await db.get("SELECT COUNT(*) AS n FROM course_members WHERE course_id = ? AND role = 'instructor'", req.course.id)).n;

router.post('/roster/:uid/role', async (req, res) => {
  const m = await member(req);
  const role = ROLE_ALIASES[req.body.role];
  if (m && role && role !== m.role) {
    if (m.role === 'instructor' && (await instructorCount(req)) <= 1) req.flash('error', 'A class needs at least one instructor.');
    else await db.run('UPDATE course_members SET role = ? WHERE course_id = ? AND user_id = ?', role, req.course.id, m.user_id);
  }
  res.redirect(`${base(req)}/roster`);
});

router.post('/roster/:uid/welcome', async (req, res) => {
  const m = await member(req);
  if (m) {
    const u = await db.get('SELECT * FROM users WHERE id = ?', m.user_id);
    await sendWelcome(u, req.course, m.role);
    req.flash('ok', `Email sent to ${u.email}.`);
  }
  res.redirect(`${base(req)}/roster`);
});

// Removes someone from this class only: their selections, bookings and slots here go too.
router.post('/roster/:uid/remove', async (req, res) => {
  const m = await member(req);
  if (!m) return res.redirect(`${base(req)}/roster`);
  if (m.role === 'instructor' && (await instructorCount(req)) <= 1) { req.flash('error', 'A class needs at least one instructor.'); return res.redirect(`${base(req)}/roster`); }
  const uid = m.user_id, cr = 'SELECT id FROM rounds WHERE course_id = ?';
  const affected = await db.all(`SELECT b.id FROM bookings b JOIN slots s ON s.id = b.slot_id
    WHERE b.round_id IN (${cr}) AND b.status = 'booked' AND s.ta_id = ? AND b.student_id != ?`, req.course.id, uid, uid);
  const infos = await Promise.all(affected.map((b) => notify.bookingInfo(b.id)));
  // Completed / no-show reviews they ran are kept (with the slot) so scores aren't lost.
  await db.batch([
    [`DELETE FROM bookings WHERE round_id IN (${cr}) AND student_id = ?`, req.course.id, uid],
    [`DELETE FROM bookings WHERE round_id IN (${cr}) AND status = 'booked' AND slot_id IN (SELECT id FROM slots WHERE ta_id = ?)`, req.course.id, uid],
    [`DELETE FROM slots WHERE round_id IN (${cr}) AND ta_id = ? AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.slot_id = slots.id)`, req.course.id, uid],
    [`DELETE FROM round_students WHERE round_id IN (${cr}) AND student_id = ?`, req.course.id, uid],
    [`DELETE FROM reminders WHERE round_id IN (${cr}) AND student_id = ?`, req.course.id, uid],
    ['DELETE FROM course_members WHERE course_id = ? AND user_id = ?', req.course.id, uid],
  ]);
  infos.forEach((i) => notify.cancelled(i, true)); // students whose TA was removed must rebook
  req.flash('ok', `Removed from ${req.course.name}.${infos.length ? ` ${infos.length} student booking(s) with them were cancelled and those students were emailed.` : ''}`);
  if (uid === req.user.id) return res.redirect('/');
  res.redirect(`${base(req)}/roster`);
});

// ---------- Gradebook ----------
async function gradebook(courseId) {
  const [rounds, students, selRows, bookingRows] = await Promise.all([
    db.all('SELECT * FROM rounds WHERE course_id = ? ORDER BY booking_deadline', courseId),
    db.all(`SELECT u.id, u.name, u.email FROM course_members m JOIN users u ON u.id = m.user_id
      WHERE m.course_id = ? AND m.role = 'student' ORDER BY u.name`, courseId),
    db.all('SELECT rs.round_id, rs.student_id FROM round_students rs JOIN rounds r ON r.id = rs.round_id WHERE r.course_id = ?', courseId),
    db.all('SELECT b.round_id, b.student_id, b.status, b.score, b.feedback FROM bookings b JOIN rounds r ON r.id = b.round_id WHERE r.course_id = ?', courseId),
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

router.get('/gradebook', async (req, res) => res.render('gradebook', { title: `Gradebook · ${req.course.name}`, ...(await gradebook(req.course.id)) }));

router.get('/gradebook.csv', async (req, res) => {
  const { rounds, rows } = await gradebook(req.course.id);
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [['email', 'name', ...rounds.map((r) => r.name)].map(q).join(',')]
    .concat(rows.map((s) => [s.email, s.name, ...s.cells.map((c) => c.text)].map(q).join(',')))
    .join('\n');
  const file = req.course.name.replace(/[^\w-]+/g, '_');
  res.attachment(`${file}_gradebook.csv`).type('text/csv').send(csv);
});

// ---------- Settings ----------
router.get('/settings', (req, res) => res.render('manage_settings', { title: `Settings · ${req.course.name}` }));

router.post('/settings', async (req, res) => {
  const name = (req.body.name || '').trim();
  if (!name) req.flash('error', 'Name is required.');
  else {
    await db.run('UPDATE courses SET name = ?, term = ?, archived = ?, selection_instructions = ? WHERE id = ?', name, (req.body.term || '').trim() || null, req.body.archived ? 1 : 0, (req.body.selection_instructions || '').trim() || null, req.course.id);
    req.flash('ok', 'Saved.');
  }
  res.redirect(`${base(req)}/settings`);
});

router.post('/delete', async (req, res) => {
  if ((req.body.confirm || '').trim() !== req.course.name) {
    req.flash('error', 'Type the class name exactly to confirm deletion.');
    return res.redirect(`${base(req)}/settings`);
  }
  const cr = 'SELECT id FROM rounds WHERE course_id = ?';
  await db.batch([
    ...deleteRoundStmts(cr, req.course.id),
    ['DELETE FROM rounds WHERE course_id = ?', req.course.id],
    ['DELETE FROM course_members WHERE course_id = ?', req.course.id],
    ['DELETE FROM courses WHERE id = ?', req.course.id],
  ]);
  req.flash('ok', `Deleted ${req.course.name}.`);
  res.redirect('/');
});

module.exports = router;
