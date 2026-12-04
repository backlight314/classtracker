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
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','ta','student')),
  password_hash TEXT,
  invite_token TEXT UNIQUE,
  invite_expires INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rounds (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  booking_deadline INTEGER NOT NULL,          -- epoch ms; no booking after this
  cancel_cutoff_hours INTEGER NOT NULL DEFAULT 24,
  slot_minutes INTEGER NOT NULL DEFAULT 20,
  created_at INTEGER NOT NULL
);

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

-- Audit log: bookings, cancellations, grading etc.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  round_id INTEGER REFERENCES rounds(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  student_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

-- "Book your slot" reminders already sent, so each goes out once.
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
  init: () => client.executeMultiple(SCHEMA),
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
