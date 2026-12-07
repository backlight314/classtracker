// Database access. Uses libSQL: a local SQLite file in development, Turso in production.
//   DATABASE_URL=libsql://<db>.turso.io  DATABASE_AUTH_TOKEN=...   -> Turso
//   (unset)                                                       -> file:data/classtracker.db
const path = require('path');
const fs = require('fs');
const { createClient } = require('@libsql/client');

let url = process.env.DATABASE_URL;
if (!url) {
  if (process.env.RENDER) console.warn('WARNING: DATABASE_URL is not set. Render\'s disk is wiped on every deploy/restart, so data WILL be lost. Set DATABASE_URL + DATABASE_AUTH_TOKEN (Turso).');
  const file = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'classtracker.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  url = `file:${file}`;
}
const client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN });

const SCHEMA = `
-- site_role: admin (runs the site), professor (can create classes), user (everyone else).
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  site_role TEXT NOT NULL DEFAULT 'user' CHECK (site_role IN ('admin','professor','user')),
  password_hash TEXT,
  invite_token TEXT UNIQUE,
  invite_expires INTEGER,
  last_login_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  term TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

-- Per-class roles: the same person can be a TA in one class and a student in another.
CREATE TABLE IF NOT EXISTS course_members (
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('instructor','ta','student')),
  added_at INTEGER NOT NULL,
  PRIMARY KEY (course_id, user_id)
);
CREATE INDEX IF NOT EXISTS course_members_user ON course_members(user_id);

CREATE TABLE IF NOT EXISTS rounds (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  booking_deadline INTEGER NOT NULL,          -- epoch ms; no booking after this
  cancel_cutoff_hours INTEGER NOT NULL DEFAULT 24,
  slot_minutes INTEGER NOT NULL DEFAULT 20,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rounds_course ON rounds(course_id);

-- Which students are selected for a round. Only these may book.
CREATE TABLE IF NOT EXISTS round_students (
  round_id INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notified INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (round_id, student_id)
);

CREATE TABLE IF NOT EXISTS slots (
  id INTEGER PRIMARY KEY,
  round_id INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  ta_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  location TEXT,
  UNIQUE (ta_id, start_at)
);
CREATE INDEX IF NOT EXISTS slots_round ON slots(round_id);

-- UNIQUE(slot_id): a slot can't be double booked.
-- UNIQUE(round_id, student_id): a student can only hold one booking per round.
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY,
  round_id INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  slot_id INTEGER NOT NULL UNIQUE REFERENCES slots(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','completed','no_show')),
  score REAL,
  feedback TEXT,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (round_id, student_id)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  round_id INTEGER REFERENCES rounds(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  student_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reminders (
  round_id INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  PRIMARY KEY (round_id, student_id, kind)
);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS email_log (
  id INTEGER PRIMARY KEY,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,           -- sent | logged | failed
  error TEXT,
  created_at INTEGER NOT NULL
);
`;

const args = (a) => a.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
const toObjects = (rs) => rs.rows.map((r) => Object.fromEntries(rs.columns.map((c, i) => [c, typeof r[i] === 'bigint' ? Number(r[i]) : r[i]])));
const toRun = (rs) => ({ changes: rs.rowsAffected, lastInsertRowid: rs.lastInsertRowid == null ? null : Number(rs.lastInsertRowid) });

const db = {
  url,
  async init() {
    // Refuse to start on a database from the old single-class version.
    const old = await client.execute("SELECT 1 FROM pragma_table_info('users') WHERE name = 'role'");
    if (old.rows.length) throw new Error('This database uses the old single-class layout. Delete data/classtracker.db (or create a fresh Turso database) and restart.');
    await client.executeMultiple(SCHEMA);
    // Migrations for databases created by earlier versions.
    const cols = (await client.execute("SELECT name FROM pragma_table_info('courses')")).rows.map((r) => r[0]);
    for (const [col, type] of [['join_code', 'TEXT'], ['ta_join_code', 'TEXT'], ['join_roster_only', 'INTEGER NOT NULL DEFAULT 0'], ['selection_instructions', 'TEXT'], ['join_cu_only', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!cols.includes(col)) await client.execute(`ALTER TABLE courses ADD COLUMN ${col} ${type}`);
    }
    const rcols = (await client.execute("SELECT name FROM pragma_table_info('rounds')")).rows.map((r) => r[0]);
    if (!rcols.includes('review_dates')) await client.execute('ALTER TABLE rounds ADD COLUMN review_dates TEXT');
    await client.executeMultiple(`
      CREATE UNIQUE INDEX IF NOT EXISTS courses_join_code ON courses(join_code);
      CREATE UNIQUE INDEX IF NOT EXISTS courses_ta_join_code ON courses(ta_join_code);`);
  },
  all: async (sql, ...a) => toObjects(await client.execute({ sql, args: args(a) })),
  get: async (sql, ...a) => toObjects(await client.execute({ sql, args: args(a) }))[0],
  run: async (sql, ...a) => toRun(await client.execute({ sql, args: args(a) })),
  // Runs several statements atomically: [[sql, ...args], ...]
  batch: async (stmts) => (await client.batch(stmts.map(([sql, ...a]) => ({ sql, args: args(a) })), 'write')).map(toRun),
  logEvent: (roundId, actorId, studentId, kind, detail) =>
    db.run('INSERT INTO events (round_id, actor_id, student_id, kind, detail, created_at) VALUES (?,?,?,?,?,?)',
      roundId, actorId, studentId, kind, detail || null, Date.now()),
};

const isConstraint = (e) => String(e?.code || '').startsWith('SQLITE_CONSTRAINT') || /constraint failed/i.test(e?.message || '');

module.exports = db;
module.exports.isConstraint = isConstraint;
