const router = require('express').Router();
const db = require('../db');
const notify = require('../notify');
const { requireRole } = require('../auth');
const { parseLocal } = require('../util');

// Admins (professors) can run reviews too.
router.use(requireRole('ta', 'admin'));

router.get('/', async (req, res) => {
  const rounds = await db.all('SELECT * FROM rounds ORDER BY booking_deadline DESC');
  const r = rounds.find((x) => x.id === Number(req.query.round)) || rounds[0];
  if (r) {
    r.slots = await db.all(`
      SELECT s.*, b.id AS booking_id, b.status, b.score, b.feedback, u.name AS student_name, u.email AS student_email
      FROM slots s LEFT JOIN bookings b ON b.slot_id = s.id LEFT JOIN users u ON u.id = b.student_id
      WHERE s.ta_id = ? AND s.round_id = ? ORDER BY s.start_at`, req.user.id, r.id);
  }
  res.render('ta', { title: 'My reviews', rounds, selectedRound: r?.id, current: r || null });
});

// Turn an availability block into slots of the round's length, skipping overlaps.
router.post('/availability', async (req, res) => {
  const round = await db.get('SELECT * FROM rounds WHERE id = ?', req.body.round_id);
  const { date, start, end } = req.body;
  const from = parseLocal(`${date}T${start}`), to = parseLocal(`${date}T${end}`);
  const back = `/ta?round=${round?.id || ''}`;
  if (!round || !from || !to || to <= from) { req.flash('error', 'Pick a round, a date and an end time after the start time.'); return res.redirect(back); }
  if (from < Date.now()) { req.flash('error', 'That time is in the past.'); return res.redirect(back); }

  const len = round.slot_minutes * 60e3;
  const existing = await db.all('SELECT start_at, end_at FROM slots WHERE ta_id = ? AND start_at < ? AND end_at > ?', req.user.id, to, from);
  const inserts = [];
  let skipped = 0;
  for (let t = from; t + len <= to; t += len) {
    if (existing.some((e) => e.start_at < t + len && e.end_at > t)) { skipped++; continue; }
    inserts.push(['INSERT INTO slots (round_id, ta_id, start_at, end_at, location) VALUES (?,?,?,?,?)',
      round.id, req.user.id, t, t + len, (req.body.location || '').trim() || null]);
  }
  if (inserts.length) await db.batch(inserts);
  req.flash(inserts.length ? 'ok' : 'error', `Added ${inserts.length} slot(s) of ${round.slot_minutes} min${skipped ? `, skipped ${skipped} that overlapped existing slots` : ''}.`);
  res.redirect(back);
});

router.post('/slots/:id/delete', async (req, res) => {
  const s = await db.get('SELECT * FROM slots WHERE id = ? AND ta_id = ?', req.params.id, req.user.id);
  if (!s) return res.redirect('/ta');
  const r = await db.run('DELETE FROM slots WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bookings WHERE slot_id = ?)', s.id, s.id);
  if (!r.changes) req.flash('error', 'That slot is booked. Cancel the booking first.');
  res.redirect(`/ta?round=${s.round_id}`);
});

async function ownBooking(req) {
  const i = await notify.bookingInfo(req.params.id);
  return i && (i.ta_email === req.user.email || req.user.role === 'admin') ? i : null;
}

// Staff may cancel any time (no cutoff); the student is emailed.
router.post('/bookings/:id/cancel', async (req, res) => {
  const i = await ownBooking(req);
  if (!i) return res.redirect('/ta');
  await db.run('DELETE FROM bookings WHERE id = ?', i.id);
  await db.logEvent(i.round_id, req.user.id, i.student_id, 'cancelled_by_staff', null);
  notify.cancelled(i, true);
  req.flash('ok', `Cancelled ${i.student_name}'s booking; they were emailed to rebook.`);
  res.redirect(req.get('Referer') || '/ta');
});

router.post('/bookings/:id/grade', async (req, res) => {
  const i = await ownBooking(req);
  if (!i) return res.redirect('/ta');
  const score = Number(req.body.score);
  if (req.body.score === '' || !Number.isFinite(score)) { req.flash('error', 'Enter a numeric score.'); return res.redirect(`/ta?round=${i.round_id}`); }
  const feedback = (req.body.feedback || '').trim();
  await db.run("UPDATE bookings SET status = 'completed', score = ?, feedback = ? WHERE id = ?", score, feedback, i.id);
  await db.logEvent(i.round_id, req.user.id, i.student_id, 'graded', String(score));
  if (req.body.email_student) notify.graded({ ...i, score, feedback });
  req.flash('ok', `Saved score for ${i.student_name}.`);
  res.redirect(`/ta?round=${i.round_id}`);
});

router.post('/bookings/:id/noshow', async (req, res) => {
  const i = await ownBooking(req);
  if (!i) return res.redirect('/ta');
  await db.run("UPDATE bookings SET status = 'no_show', score = NULL WHERE id = ?", i.id);
  await db.logEvent(i.round_id, req.user.id, i.student_id, 'no_show', null);
  notify.noShow(i);
  req.flash('ok', `Marked ${i.student_name} as no-show.`);
  res.redirect(`/ta?round=${i.round_id}`);
});

module.exports = router;
