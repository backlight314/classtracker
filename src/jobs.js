// Background email reminders, run every 10 minutes.
const db = require('./db');
const notify = require('./notify');

function run() {
  const now = Date.now(), H = 3600e3;

  // 1) Selected students who haven't booked: remind at 72h and 24h before the deadline.
  const rounds = db.prepare('SELECT * FROM rounds WHERE booking_deadline > ? AND booking_deadline - ? <= ?').all(now, now, 72 * H);
  const unbooked = db.prepare(`
    SELECT u.* FROM round_students rs JOIN users u ON u.id = rs.student_id
    WHERE rs.round_id = ? AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.round_id = rs.round_id AND b.student_id = u.id)`);
  const mark = db.prepare('INSERT OR IGNORE INTO reminders (round_id, student_id, kind) VALUES (?,?,?)');
  for (const r of rounds) {
    const kind = r.booking_deadline - now <= 24 * H ? '24h' : '72h';
    for (const s of unbooked.all(r.id)) {
      if (mark.run(r.id, s.id, kind).changes) {
        if (kind === '24h') mark.run(r.id, s.id, '72h');
        notify.bookReminder(r, s);
      }
    }
  }

  // 2) Upcoming reviews in the next 24h: remind student + TA once.
  const upcoming = db.prepare(`SELECT b.id FROM bookings b JOIN slots s ON s.id = b.slot_id
    WHERE b.status = 'booked' AND b.reminder_sent = 0 AND s.start_at > ? AND s.start_at <= ?`).all(now, now + 24 * H);
  for (const { id } of upcoming) {
    db.prepare('UPDATE bookings SET reminder_sent = 1 WHERE id = ?').run(id);
    notify.reviewReminder(notify.bookingInfo(id));
  }
}

module.exports = {
  run,
  start() {
    const tick = () => { try { run(); } catch (e) { console.error('reminder job failed', e); } };
    tick();
    setInterval(tick, 10 * 60e3).unref();
  },
};
