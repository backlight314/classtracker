const router = require('express').Router();
const db = require('../db');
const notify = require('../notify');
const { requireRole } = require('../auth');
const { parseLocal } = require('../util');

// Admins (professors) can run reviews too.
router.use(requireRole('ta', 'admin'));

router.get('/', (req, res) => {
  const rounds = db.prepare('SELECT * FROM rounds ORDER BY booking_deadline DESC').all();
  const q = db.prepare(`
    SELECT s.*, b.id AS booking_id, b.status, b.score, b.feedback, u.name AS student_name, u.email AS student_email
    FROM slots s LEFT JOIN bookings b ON b.slot_id = s.id LEFT JOIN users u ON u.id = b.student_id
    WHERE s.ta_id = ? AND s.round_id = ? ORDER BY s.start_at`);
  for (const r of rounds) r.slots = q.all(req.user.id, r.id);
  res.render('ta', { title: 'My reviews', rounds, selectedRound: Number(req.query.round) || rounds[0]?.id });
});

// Turn an availability block into slots of the round's length, skipping overlaps.
router.post('/availability', (req, res) => {
  const round = db.prepare('SELECT * FROM rounds WHERE id = ?').get(req.body.round_id);
  const { date, start, end } = req.body;
  const from = parseLocal(`${date}T${start}`), to = parseLocal(`${date}T${end}`);
  const back = `/ta?round=${round?.id || ''}`;
  if (!round || !from || !to || to <= from) { req.flash('error', 'Pick a round, a date and an end time after the start time.'); return res.redirect(back); }
  if (from < Date.now()) { req.flash('error', "That time is in the past."); return res.redirect(back); }

  const len = round.slot_minutes * 60e3;
  const overlap = db.prepare('SELECT 1 FROM slots WHERE ta_id = ? AND start_at < ? AND end_at > ?');
  const ins = db.prepare('INSERT INTO slots (round_id, ta_id, start_at, end_at, location) VALUES (?,?,?,?,?)');
  let made = 0, skipped = 0;
  db.transaction(() => {
    for (let t = from; t + len <= to; t += len) {
      if (overlap.get(req.user.id, t + len, t)) { skipped++; continue; }
      ins.run(round.id, req.user.id, t, t + len, (req.body.location || '').trim() || null);
      made++;
    }
  })();
  req.flash(made ? 'ok' : 'error', `Added ${made} slot(s) of ${round.slot_minutes} min${skipped ? `, skipped ${skipped} that overlapped existing slots` : ''}.`);
  res.redirect(back);
});

const mySlot = (req) => db.prepare('SELECT * FROM slots WHERE id = ? AND ta_id = ?').get(req.params.id, req.user.id);

router.post('/slots/:id/delete', (req, res) => {
  const s = mySlot(req);
  if (!s) return res.redirect('/ta');
  if (db.prepare('SELECT 1 FROM bookings WHERE slot_id = ?').get(s.id)) req.flash('error', 'That slot is booked. Cancel the booking first.');
  else db.prepare('DELETE FROM slots WHERE id = ?').run(s.id);
  res.redirect(`/ta?round=${s.round_id}`);
});

// Staff may cancel any time (no cutoff); the student is emailed.
router.post('/bookings/:id/cancel', (req, res) => {
  const i = notify.bookingInfo(req.params.id);
  if (!i || (i.ta_email !== req.user.email && req.user.role !== 'admin')) return res.redirect('/ta');
  db.prepare('DELETE FROM bookings WHERE id = ?').run(i.id);
  db.logEvent(i.round_id, req.user.id, i.student_id, 'cancelled_by_staff', null);
  notify.cancelled(i, true);
  req.flash('ok', `Cancelled ${i.student_name}'s booking; they were emailed to rebook.`);
  res.redirect(req.get('Referer') || '/ta');
});

function ownBooking(req) {
  const i = notify.bookingInfo(req.params.id);
  return i && (i.ta_email === req.user.email || req.user.role === 'admin') ? i : null;
}

router.post('/bookings/:id/grade', (req, res) => {
  const i = ownBooking(req);
  if (!i) return res.redirect('/ta');
  const score = Number(req.body.score);
  if (req.body.score === '' || !Number.isFinite(score)) { req.flash('error', 'Enter a numeric score.'); return res.redirect(`/ta?round=${i.round_id}`); }
  const feedback = (req.body.feedback || '').trim();
  db.prepare("UPDATE bookings SET status = 'completed', score = ?, feedback = ? WHERE id = ?").run(score, feedback, i.id);
  db.logEvent(i.round_id, req.user.id, i.student_id, 'graded', String(score));
  if (req.body.email_student) notify.graded({ ...i, score, feedback });
  req.flash('ok', `Saved score for ${i.student_name}.`);
  res.redirect(`/ta?round=${i.round_id}`);
});

router.post('/bookings/:id/noshow', (req, res) => {
  const i = ownBooking(req);
  if (!i) return res.redirect('/ta');
  db.prepare("UPDATE bookings SET status = 'no_show', score = NULL WHERE id = ?").run(i.id);
  db.logEvent(i.round_id, req.user.id, i.student_id, 'no_show', null);
  notify.noShow(i);
  req.flash('ok', `Marked ${i.student_name} as no-show.`);
  res.redirect(`/ta?round=${i.round_id}`);
});

module.exports = router;
