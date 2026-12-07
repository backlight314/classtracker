const router = require('express').Router({ mergeParams: true });
const db = require('../db');
const notify = require('../notify');
const { loadCourse, requireCourseRole } = require('../auth');
const { parseLocal, parseDates, dayKey, buildCalendar, toInput, DAY_START, DAY_END } = require('../util');

const COLORS = ['#2f5be7', '#16a34a', '#db2777', '#ea580c', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626'];

// Mounted at /c/:cid/ta. Instructors can run reviews too.
router.use(loadCourse, requireCourseRole('ta', 'instructor'));
const base = (req) => `/c/${req.course.id}/ta`;

router.get('/', async (req, res) => {
  const rounds = await db.all('SELECT * FROM rounds WHERE course_id = ? ORDER BY booking_deadline DESC', req.course.id);
  const r = rounds.find((x) => x.id === Number(req.query.round)) || rounds[0];
  if (r) {
    r.slots = await db.all(`
      SELECT s.*, b.id AS booking_id, b.status, b.score, b.feedback, u.name AS student_name, u.email AS student_email
      FROM slots s LEFT JOIN bookings b ON b.slot_id = s.id LEFT JOIN users u ON u.id = b.student_id
      WHERE s.ta_id = ? AND s.round_id = ? ORDER BY s.start_at`, req.user.id, r.id);
    // Shared calendar: every TA's slots in this round, so staff can see who covers which times.
    const all = await db.all(`
      SELECT s.id, s.ta_id, s.start_at, s.end_at, s.location, ta.name AS ta_name, b.id AS booking_id, u.name AS student_name
      FROM slots s JOIN users ta ON ta.id = s.ta_id LEFT JOIN bookings b ON b.slot_id = s.id LEFT JOIN users u ON u.id = b.student_id
      WHERE s.round_id = ? ORDER BY s.start_at`, r.id);
    const tas = [...new Map(all.map((s) => [s.ta_id, s.ta_name])).entries()];
    const color = (id) => COLORS[tas.findIndex(([t]) => t === id) % COLORS.length];
    r.dates = parseDates(r.review_dates);
    // No review dates set: show the next 7 days so TAs have somewhere to click.
    if (!r.dates.length) for (let i = 0; i < 7; i++) r.dates.push(toInput(Date.now() + i * 864e5).slice(0, 10));
    r.legend = tas.map(([id, name]) => ({ name, color: color(id) }));
    r.cal = buildCalendar(all.map((s) => ({ ...s, booked: !!s.booking_id, mine: s.ta_id === req.user.id, color: color(s.ta_id) })), r.dates);
  }
  res.render('ta', { title: `My reviews · ${req.course.name}`, rounds, selectedRound: r?.id, current: r || null });
});

// Turn availability blocks [{date, start, end}] ("HH:MM") into slots of the round's length, skipping overlaps.
async function addBlocks(req, res, round, blocks) {
  const back = `${base(req)}?round=${round?.id || ''}`;
  if (!round || !blocks.length) { req.flash('error', 'Pick some times first.'); return res.redirect(back); }
  const dates = parseDates(round.review_dates);
  const len = round.slot_minutes * 60e3, location = (req.body.location || '').trim() || null;
  const inserts = [];
  let skipped = 0;
  for (const { date, start, end } of blocks) {
    const from = parseLocal(`${date}T${start}`), to = parseLocal(`${date}T${end}`);
    if (!from || !to || to <= from) { req.flash('error', 'Pick a date and an end time after the start time.'); return res.redirect(back); }
    if (dates.length && !dates.includes(date)) { req.flash('error', 'Pick one of the review dates your instructor set.'); return res.redirect(back); }
    if (start < `${String(DAY_START).padStart(2, '0')}:00` || end > `${DAY_END}:00`) { req.flash('error', 'Reviews run between 9am and 9pm.'); return res.redirect(back); }
    if (from < Date.now()) { req.flash('error', 'That time is in the past.'); return res.redirect(back); }
    const existing = await db.all('SELECT start_at, end_at FROM slots WHERE ta_id = ? AND start_at < ? AND end_at > ?', req.user.id, to, from);
    for (let t = from; t + len <= to; t += len) {
      if (existing.some((e) => e.start_at < t + len && e.end_at > t)) { skipped++; continue; }
      inserts.push(['INSERT INTO slots (round_id, ta_id, start_at, end_at, location) VALUES (?,?,?,?,?)', round.id, req.user.id, t, t + len, location]);
    }
  }
  if (inserts.length) await db.batch(inserts);
  req.flash(inserts.length ? 'ok' : 'error', `Added ${inserts.length} slot(s) of ${round.slot_minutes} min${skipped ? `, skipped ${skipped} that overlapped your existing slots` : ''}.`);
  res.redirect(back);
}

const getRound = (req) => db.get('SELECT * FROM rounds WHERE id = ? AND course_id = ?', req.body.round_id, req.course.id);

router.post('/availability', async (req, res) => {
  const { date, start, end } = req.body;
  addBlocks(req, res, await getRound(req), [{ date, start, end }]);
});

// Clicked 30-minute cells ("YYYY-MM-DD HH:MM,...") -> merged into continuous blocks.
router.post('/availability/cells', async (req, res) => {
  const cells = [...new Set(String(req.body.cells || '').split(',').filter((c) => /^\d{4}-\d{2}-\d{2} \d{2}:(00|30)$/.test(c)))].sort();
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const blocks = [];
  for (const c of cells) {
    const [date, t] = c.split(' '), m = +t.slice(0, 2) * 60 + +t.slice(3);
    const last = blocks[blocks.length - 1];
    if (last && last.date === date && last.endMin === m) { last.endMin = m + 30; last.end = hm(m + 30); }
    else blocks.push({ date, start: t, end: hm(m + 30), endMin: m + 30 });
  }
  addBlocks(req, res, await getRound(req), blocks);
});

router.post('/slots/:id/delete', async (req, res) => {
  const s = await db.get('SELECT s.* FROM slots s JOIN rounds r ON r.id = s.round_id WHERE s.id = ? AND s.ta_id = ? AND r.course_id = ?', req.params.id, req.user.id, req.course.id);
  if (!s) return res.redirect(base(req));
  const r = await db.run('DELETE FROM slots WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bookings WHERE slot_id = ?)', s.id, s.id);
  if (!r.changes) req.flash('error', 'That slot is booked. Cancel the booking first.');
  res.redirect(`${base(req)}?round=${s.round_id}`);
});

async function ownBooking(req) {
  const i = await notify.bookingInfo(req.params.id);
  return i && i.course_id === req.course.id && (i.ta_id === req.user.id || req.courseRole === 'instructor') ? i : null;
}

// Staff may cancel any time (no cutoff); the student is emailed.
router.post('/bookings/:id/cancel', async (req, res) => {
  const i = await ownBooking(req);
  if (!i) return res.redirect(base(req));
  await db.run('DELETE FROM bookings WHERE id = ?', i.id);
  await db.logEvent(i.round_id, req.user.id, i.student_id, 'cancelled_by_staff', null);
  notify.cancelled(i, true);
  req.flash('ok', `Cancelled ${i.student_name}'s booking; they were emailed to rebook.`);
  res.redirect(req.get('Referer') || base(req));
});

router.post('/bookings/:id/grade', async (req, res) => {
  const i = await ownBooking(req);
  if (!i) return res.redirect(base(req));
  const score = Number(req.body.score);
  if (req.body.score === '' || !Number.isFinite(score)) { req.flash('error', 'Enter a numeric score.'); return res.redirect(`${base(req)}?round=${i.round_id}`); }
  const feedback = (req.body.feedback || '').trim();
  await db.run("UPDATE bookings SET status = 'completed', score = ?, feedback = ? WHERE id = ?", score, feedback, i.id);
  await db.logEvent(i.round_id, req.user.id, i.student_id, 'graded', String(score));
  if (req.body.email_student) notify.graded({ ...i, score, feedback });
  req.flash('ok', `Saved score for ${i.student_name}.`);
  res.redirect(`${base(req)}?round=${i.round_id}`);
});

router.post('/bookings/:id/noshow', async (req, res) => {
  const i = await ownBooking(req);
  if (!i) return res.redirect(base(req));
  await db.run("UPDATE bookings SET status = 'no_show', score = NULL WHERE id = ?", i.id);
  await db.logEvent(i.round_id, req.user.id, i.student_id, 'no_show', null);
  notify.noShow(i);
  req.flash('ok', `Marked ${i.student_name} as no-show.`);
  res.redirect(`${base(req)}?round=${i.round_id}`);
});

module.exports = router;
