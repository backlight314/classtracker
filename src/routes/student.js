const router = require('express').Router({ mergeParams: true });
const db = require('../db');
const notify = require('../notify');
const { loadCourse, requireCourseRole } = require('../auth');
const { buildCalendar } = require('../util');

// Mounted at /c/:cid/student
router.use(loadCourse, requireCourseRole('student'));
const base = (req) => `/c/${req.course.id}/student`;

const cutoffAt = (b) => b.start_at - b.cancel_cutoff_hours * 3600e3;
const notSelected = (req, res) => res.status(403).render('error', { title: 'Not selected',
  message: "You aren't selected for this code review round, so you can't book a slot. If you think this is a mistake, contact your TA."
    + (req.course.selection_instructions ? `\n\nHow students are chosen: ${req.course.selection_instructions}` : '') });

router.get('/', async (req, res) => {
  const rounds = await db.all(`
    SELECT r.*, b.id AS booking_id, b.status, b.score, b.feedback, s.start_at, s.end_at, s.location, ta.name AS ta_name
    FROM round_students rs
    JOIN rounds r ON r.id = rs.round_id
    LEFT JOIN bookings b ON b.round_id = r.id AND b.student_id = rs.student_id
    LEFT JOIN slots s ON s.id = b.slot_id
    LEFT JOIN users ta ON ta.id = s.ta_id
    WHERE rs.student_id = ? AND r.course_id = ? ORDER BY r.booking_deadline DESC`, req.user.id, req.course.id);
  for (const r of rounds) if (r.booking_id) r.cancel_until = cutoffAt(r);
  // Open rounds this student wasn't chosen for: shown as locked so they know booking isn't open to them.
  const notChosen = await db.all(`SELECT r.id, r.name, r.booking_deadline FROM rounds r
    WHERE r.course_id = ? AND r.booking_deadline > ?
      AND NOT EXISTS (SELECT 1 FROM round_students rs WHERE rs.round_id = r.id AND rs.student_id = ?)
    ORDER BY r.booking_deadline`, req.course.id, Date.now(), req.user.id);
  res.render('student', { title: `My code reviews · ${req.course.name}`, rounds, notChosen });
});

const eligibleRound = (req) => db.get(`SELECT r.* FROM rounds r JOIN round_students rs ON rs.round_id = r.id
  WHERE r.id = ? AND rs.student_id = ? AND r.course_id = ?`, req.params.id, req.user.id, req.course.id);

const myBooking = (roundId, studentId) => db.get(`SELECT b.id, s.start_at FROM bookings b JOIN slots s ON s.id = b.slot_id
  WHERE b.round_id = ? AND b.student_id = ?`, roundId, studentId);

router.get('/rounds/:id', async (req, res) => {
  const round = await eligibleRound(req);
  if (!round) return notSelected(req, res);
  const [mine, slots] = await Promise.all([
    myBooking(round.id, req.user.id),
    db.all(`
      SELECT s.*, ta.name AS ta_name FROM slots s JOIN users ta ON ta.id = s.ta_id
      WHERE s.round_id = ? AND s.start_at > ? AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.slot_id = s.id)
      ORDER BY s.start_at, ta.name`, round.id, Date.now()),
  ]);
  // Only open slots are passed in: students never see who else booked.
  const cal = buildCalendar(slots.map((s) => ({ id: s.id, start_at: s.start_at, end_at: s.end_at, ta_name: s.ta_name, location: s.location })));
  res.render('student_round', { title: round.name, round, slots, cal, mine, open: Date.now() < round.booking_deadline && !req.course.archived });
});

router.post('/rounds/:id/book', async (req, res) => {
  const round = await eligibleRound(req);
  if (!round) return notSelected(req, res);
  const back = `${base(req)}/rounds/${round.id}`;
  if (Date.now() >= round.booking_deadline || req.course.archived) { req.flash('error', 'Booking for this round has closed.'); return res.redirect(back); }
  const slot = await db.get('SELECT * FROM slots WHERE id = ? AND round_id = ?', req.body.slot_id, round.id);
  if (!slot || slot.start_at <= Date.now()) { req.flash('error', 'That slot is no longer available.'); return res.redirect(back); }

  // Reschedule = swap the old booking for the new one atomically (only before the cutoff).
  const existing = await myBooking(round.id, req.user.id);
  if (existing && Date.now() >= existing.start_at - round.cancel_cutoff_hours * 3600e3) {
    req.flash('error', `It's less than ${round.cancel_cutoff_hours}h before your slot, so you can't reschedule. Contact your TA.`);
    return res.redirect(base(req));
  }
  const oldInfo = existing && (await notify.bookingInfo(existing.id));
  const insert = ['INSERT INTO bookings (round_id, slot_id, student_id, created_at) VALUES (?,?,?,?)', round.id, slot.id, req.user.id, Date.now()];
  let bookingId;
  try {
    const rs = await db.batch(existing ? [['DELETE FROM bookings WHERE id = ?', existing.id], insert] : [insert]);
    bookingId = rs[rs.length - 1].lastInsertRowid;
  } catch (e) {
    if (db.isConstraint(e)) { req.flash('error', 'Someone just took that slot (or you already have a booking). Please pick another.'); return res.redirect(back); }
    throw e;
  }
  if (oldInfo) { await db.logEvent(round.id, req.user.id, req.user.id, 'cancelled', 'rescheduled'); notify.cancelled(oldInfo, false); }
  await db.logEvent(round.id, req.user.id, req.user.id, 'booked', String(slot.start_at));
  notify.booked(await notify.bookingInfo(bookingId));
  req.flash('ok', 'Booked! A confirmation email is on its way.');
  res.redirect(base(req));
});

router.post('/bookings/:id/cancel', async (req, res) => {
  const i = await notify.bookingInfo(req.params.id);
  if (!i || i.course_id !== req.course.id || i.student_id !== req.user.id || i.status !== 'booked') return res.redirect(base(req));
  if (Date.now() >= cutoffAt(i)) {
    await db.logEvent(i.round_id, req.user.id, req.user.id, 'late_cancel_blocked', null);
    req.flash('error', `It's less than ${i.cancel_cutoff_hours}h before your review, so you can't cancel online. Contact your TA.`);
    return res.redirect(base(req));
  }
  await db.run('DELETE FROM bookings WHERE id = ?', i.id);
  await db.logEvent(i.round_id, req.user.id, req.user.id, 'cancelled', null);
  notify.cancelled(i, false);
  req.flash('ok', 'Cancelled. Remember to book another slot before the deadline.');
  res.redirect(base(req));
});

module.exports = router;
