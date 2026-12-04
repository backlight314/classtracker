// Email reminders. Triggered by an external scheduler hitting /jobs/run (needed on free hosts
// that sleep), and also every 10 minutes in-process while the server is awake.
const db = require('./db');
const notify = require('./notify');

let running = false;

async function run() {
  if (running) return { skipped: true };
  running = true;
  try {
    const now = Date.now(), H = 3600e3;
    let bookReminders = 0, reviewReminders = 0;

    // 1) Selected students who haven't booked: remind at 72h and 24h before the deadline.
    const rounds = await db.all(`SELECT r.*, c.name AS course_name FROM rounds r JOIN courses c ON c.id = r.course_id
      WHERE c.archived = 0 AND r.booking_deadline > ? AND r.booking_deadline <= ?`, now, now + 72 * H);
    for (const r of rounds) {
      const kind = r.booking_deadline - now <= 24 * H ? '24h' : '72h';
      const unbooked = await db.all(`
        SELECT u.* FROM round_students rs JOIN users u ON u.id = rs.student_id
        WHERE rs.round_id = ? AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.round_id = rs.round_id AND b.student_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM reminders m WHERE m.round_id = rs.round_id AND m.student_id = u.id AND m.kind = ?)`, r.id, kind);
      for (const s of unbooked) {
        const stmts = [['INSERT OR IGNORE INTO reminders (round_id, student_id, kind) VALUES (?,?,?)', r.id, s.id, kind]];
        if (kind === '24h') stmts.push(['INSERT OR IGNORE INTO reminders (round_id, student_id, kind) VALUES (?,?,?)', r.id, s.id, '72h']);
        const [ins] = await db.batch(stmts);
        if (ins.changes) { notify.bookReminder(r, s); bookReminders++; }
      }
    }

    // 2) Reviews in the next 24h: remind student + TA once.
    const upcoming = await db.all(`SELECT b.id FROM bookings b JOIN slots s ON s.id = b.slot_id
      WHERE b.status = 'booked' AND b.reminder_sent = 0 AND s.start_at > ? AND s.start_at <= ?`, now, now + 24 * H);
    for (const { id } of upcoming) {
      const u = await db.run('UPDATE bookings SET reminder_sent = 1 WHERE id = ? AND reminder_sent = 0', id);
      if (u.changes) { notify.reviewReminder(await notify.bookingInfo(id)); reviewReminders++; }
    }

    // 3) Housekeeping.
    await db.run('DELETE FROM sessions WHERE expires < ?', now);
    return { bookReminders, reviewReminders };
  } finally {
    running = false;
  }
}

module.exports = {
  run,
  start() {
    const tick = () => run().catch((e) => console.error('reminder job failed', e));
    tick();
    setInterval(tick, 10 * 60e3).unref();
  },
};
