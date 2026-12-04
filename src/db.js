const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const file = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'classtracker.db');
fs.mkdirSync(path.dirname(file), { recursive: true });

const db = new Database(file);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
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

CREATE TABLE IF NOT EXISTS email_log (
  id INTEGER PRIMARY KEY,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,           -- sent | logged | failed
  error TEXT,
  created_at INTEGER NOT NULL
);
`);

db.logEvent = (roundId, actorId, studentId, kind, detail) =>
  db.prepare('INSERT INTO events (round_id, actor_id, student_id, kind, detail, created_at) VALUES (?,?,?,?,?,?)')
    .run(roundId, actorId, studentId, kind, detail || null, Date.now());

module.exports = db;
