// Class join links: /join/<code>. One code for students, an optional separate one for TAs.
const crypto = require('crypto');
const db = require('./db');
const google = require('./google');

const newCode = () => crypto.randomBytes(9).toString('base64url'); // 12 chars, unguessable

async function findByJoinCode(code) {
  if (!code) return null;
  const c = await db.get('SELECT * FROM courses WHERE join_code = ? OR ta_join_code = ?', code, code);
  if (!c) return null;
  return { ...c, joinRole: c.ta_join_code === code ? 'ta' : 'student' };
}

// Returns null on success, or a message explaining why they can't join.
async function joinCourse(user, course) {
  const existing = await db.get('SELECT role FROM course_members WHERE course_id = ? AND user_id = ?', course.id, user.id);
  if (existing) return null; // already in; never change an existing role through a link
  if (course.archived) return `${course.name} is archived and isn't accepting new members.`;
  if (course.join_roster_only) return `${user.email} isn't on the ${course.name} roster. Sign in with the email your instructor has, or ask them to add you.`;
  if (!google.domainAllowed(user.email)) return `Please use your ${google.allowedDomains().map((d) => '@' + d).join(' or ')} account to join ${course.name}.`;
  await db.run('INSERT OR IGNORE INTO course_members (course_id, user_id, role, added_at) VALUES (?,?,?,?)', course.id, user.id, course.joinRole, Date.now());
  return null;
}

module.exports = { newCode, findByJoinCode, joinCourse };
