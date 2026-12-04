// All outgoing email templates live here.
const db = require('./db');
const { queue } = require('./mailer');
const { fmt, baseUrl } = require('./util');

const sig = '\n\n— ClassTracker';
const googleOn = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const studentLink = (i) => `${baseUrl()}/c/${i.course_id}/student/rounds/${i.round_id}`;

function bookingInfo(bookingId) {
  return db.get(`
    SELECT b.*, s.start_at, s.end_at, s.location, s.ta_id, r.name AS round_name, r.cancel_cutoff_hours, r.course_id,
           c.name AS course_name,
           st.name AS student_name, st.email AS student_email, ta.name AS ta_name, ta.email AS ta_email
    FROM bookings b
    JOIN slots s ON s.id = b.slot_id
    JOIN rounds r ON r.id = b.round_id
    JOIN courses c ON c.id = r.course_id
    JOIN users st ON st.id = b.student_id
    JOIN users ta ON ta.id = s.ta_id
    WHERE b.id = ?`, bookingId);
}

const when = (i) => `${fmt(i.start_at)} – ${fmt(i.end_at).split(', ').pop()}${i.location ? ` @ ${i.location}` : ''}`;
const tag = (i) => `[${i.course_name}]`;

module.exports = {
  bookingInfo,

  invite(user, token, reset) {
    const link = `${baseUrl()}/invite/${token}`;
    queue(user.email,
      reset ? 'Reset your ClassTracker password' : 'Set up your ClassTracker account',
      `Hi ${user.name},\n\n${reset ? 'Use this link to set a new password' : 'Set your password to get started'} (valid 14 days):\n${link}${sig}`);
  },

  welcome(user, course, role, token) {
    const what = { student: 'a student', ta: 'a TA', instructor: 'an instructor' }[role];
    const how = token
      ? `Set your password to get started (link valid 14 days):\n${baseUrl()}/invite/${token}`
      : googleOn() && !user.password_hash
        ? `Sign in with Google using ${user.email}:\n${baseUrl()}/login`
        : `Log in here:\n${baseUrl()}/login`;
    queue(user.email, `You've been added to ${course.name} on ClassTracker`,
      `Hi ${user.name},\n\nYou've been added to ${course.name}${course.term ? ` (${course.term})` : ''} as ${what}.\n\n${how}${sig}`);
  },

  selected(course, round, student) {
    queue(student.email, `[${course.name}] You're selected for code review: ${round.name}`,
      `Hi ${student.name},\n\nYou've been selected for "${round.name}" in ${course.name}. Please book a slot before ${fmt(round.booking_deadline)}:\n${baseUrl()}/c/${course.id}/student/rounds/${round.id}\n\nYou can cancel or reschedule up to ${round.cancel_cutoff_hours}h before your slot.${sig}`);
  },

  booked(i) {
    queue(i.student_email, `${tag(i)} Booked: ${i.round_name} with ${i.ta_name}`,
      `Hi ${i.student_name},\n\nYour code review is booked.\n\nClass: ${i.course_name}\nWhen: ${when(i)}\nTA: ${i.ta_name}\n\nYou can cancel or reschedule until ${fmt(i.start_at - i.cancel_cutoff_hours * 3600e3)}. After that, contact your TA.${sig}`);
    queue(i.ta_email, `${tag(i)} New booking: ${i.student_name} (${i.round_name})`,
      `${i.student_name} <${i.student_email}> booked ${when(i)}.${sig}`);
  },

  cancelled(i, byStaff) {
    queue(i.student_email, `${tag(i)} Cancelled: ${i.round_name}`,
      `Hi ${i.student_name},\n\nYour code review on ${when(i)} was cancelled${byStaff ? ' by course staff' : ''}.\nBook a new slot here: ${studentLink(i)}${sig}`);
    queue(i.ta_email, `${tag(i)} Cancelled: ${i.student_name} (${i.round_name})`,
      `The booking by ${i.student_name} on ${when(i)} was cancelled. The slot is open again.${sig}`);
  },

  reviewReminder(i) {
    queue(i.student_email, `${tag(i)} Reminder: code review ${fmt(i.start_at)}`,
      `Hi ${i.student_name},\n\nReminder: your "${i.round_name}" review with ${i.ta_name} is at ${when(i)}.${sig}`);
    queue(i.ta_email, `${tag(i)} Reminder: review with ${i.student_name} ${fmt(i.start_at)}`,
      `You have a "${i.round_name}" review with ${i.student_name} at ${when(i)}.${sig}`);
  },

  bookReminder(round, student) {
    queue(student.email, `[${round.course_name}] Action needed: book your code review (${round.name})`,
      `Hi ${student.name},\n\nYou were selected for "${round.name}" but haven't booked yet. Booking closes ${fmt(round.booking_deadline)}:\n${baseUrl()}/c/${round.course_id}/student/rounds/${round.id}${sig}`);
  },

  graded(i) {
    queue(i.student_email, `${tag(i)} Feedback posted: ${i.round_name}`,
      `Hi ${i.student_name},\n\nYour score for "${i.round_name}": ${i.score}\n${i.feedback ? `\nFeedback:\n${i.feedback}\n` : ''}\nSee it any time at ${baseUrl()}/c/${i.course_id}/student${sig}`);
  },

  noShow(i) {
    queue(i.student_email, `${tag(i)} Missed code review: ${i.round_name}`,
      `Hi ${i.student_name},\n\nYou were marked as a no-show for your review on ${when(i)}. Please contact your TA.${sig}`);
  },
};
