const router = require('express').Router();
const db = require('../db');
const notify = require('../notify');
const { requireRole } = require('../auth');

router.use(requireRole('student'));

const cutoffAt = (b) => b.start_at - b.cancel_cutoff_hours * 3600e3;

router.get('/', (req, res) => {
  const rounds = db.prepare(`
    SELECT r.*, b.id AS booking_id, b.status, b.score, b.feedback, s.start_at, s.end_at, s.location, ta.name AS ta_name
    FROM round_students rs
    JOIN rounds r ON r.id = rs.round_id
    LEFT JOIN bookings b ON b.round_id = r.id AND b.student_id = rs.student_id
    LEFT JOIN slots s ON s.id = b.slot_id
    LEFT JOIN users ta ON ta.id = s.ta_id
    WHERE rs.student_id = ? ORDER BY r.booking_deadline DESC`).all(req.user.id);
  for (const r of rounds) if (r.booking_id) r.cancel_until = cutoffAt(r);
  res.render('student', { title: 'My code reviews', rounds });
});

function eligibleRound(req) {
  return db.prepare(`SELECT r.* FROM rounds r JOIN round_students rs ON rs.round_id = r.id
    WHERE r.id = ? AND rs.student_id = ?`).get(req.params.id, req.user.id);
}

router.get('/rounds/:id', (req, res) => {
  const round = eligibleRound(req);
  if (!round) return res.status(403).render('error', { title: 'Not selected', message: "You aren't selected for this code review round, so you can't book a slot. If you think this is a mistake, contact your TA." });
  const mine = db.prepare('SELECT b.*, s.start_at FROM bookings b JOIN slots s ON s.id = b.slot_id WHERE b.round_id = ? AND b.student_id = ?').get(round.id, req.user.id);
  const slots = db.prepare(`
    SELECT s.*, ta.name AS ta_name FROM slots s JOIN users ta ON ta.id = s.ta_id
    WHERE s.round_id = ? AND s.start_at > ? AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.slot_id = s.id)
    ORDER BY s.start_at, ta.name`).all(round.id, Date.now());
  res.render('student_round', { title: round.name, round, slots, mine, open: Date.now() < round.booking_deadline });
});

router.post('/rounds/:id/book', (req, res) => {
  const round = eligibleRound(req);
  if (!round) return res.status(403).render('error', { title: 'Not selected', message: "You aren't selected for this round." });
  const back = `/student/rounds/${round.id}`;
  if (Date.now() >= round.booking_deadline) { req.flash('error', 'Booking for this round has closed.'); return res.redirect(back); }
  const slot = db.prepare('SELECT * FROM slots WHERE id = ? AND round_id = ?').get(req.body.slot_id, round.id);
  if (!slot || slot.start_at <= Date.now()) { req.flash('error', 'That slot is no longer available.'); return res.redirect(back); }

  // Optional reschedule: swap an existing booking (only if it's still before the cutoff) in one transaction.
  const existing = db.prepare('SELECT b.id, s.start_at FROM bookings b JOIN slots s ON s.id = b.slot_id WHERE b.round_id = ? AND b.student_id = ?').get(round.id, req.user.id);
  if (existing && Date.now() >= existing.start_at - round.cancel_cutoff_hours * 3600e3) {
    req.flash('error', `It's less than ${round.cancel_cutoff_hours}h before your slot, so you can't reschedule. Contact your TA.`);
    return res.redirect('/student');
  }
  const oldInfo = existing && notify.bookingInfo(existing.id);
  let bookingId;
  try {
    db.transaction(() => {
      if (existing) db.prepare('DELETE FROM bookings WHERE id = ?').run(existing.id);
      bookingId = db.prepare('INSERT INTO bookings (round_id, slot_id, student_id, created_at) VALUES (?,?,?,?)')
        .run(round.id, slot.id, req.user.id, Date.now()).lastInsertRowid;
    })();
  } catch (e) {
    if (String(e.code).startsWith('SQLITE_CONSTRAINT')) { req.flash('error', 'Someone just took that slot. Please pick another.'); return res.redirect(back); }
    throw e;
  }
  if (oldInfo) { db.logEvent(round.id, req.user.id, req.user.id, 'cancelled', 'rescheduled'); notify.cancelled(oldInfo, false); }
  db.logEvent(round.id, req.user.id, req.user.id, 'booked', String(slot.start_at));
  notify.booked(notify.bookingInfo(bookingId));
  req.flash('ok', 'Booked! A confirmation email is on its way.');
  res.redirect('/student');
});

router.post('/bookings/:id/cancel', (req, res) => {
  const i = notify.bookingInfo(req.params.id);
  if (!i || i.student_id !== req.user.id || i.status !== 'booked') return res.redirect('/student');
  if (Date.now() >= cutoffAt(i)) {
    db.logEvent(i.round_id, req.user.id, req.user.id, 'late_cancel_blocked', null);
    req.flash('error', `It's less than ${i.cancel_cutoff_hours}h before your review, so you can't cancel online. Contact your TA.`);
    return res.redirect('/student');
  }
  db.prepare('DELETE FROM bookings WHERE id = ?').run(i.id);
  db.logEvent(i.round_id, req.user.id, req.user.id, 'cancelled', null);
  notify.cancelled(i, false);
  req.flash('ok', 'Cancelled. Remember to book another slot before the deadline.');
  res.redirect('/student');
});

module.exports = router;
