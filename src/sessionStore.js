// express-session store backed by the app database, so logins survive restarts and redeploys.
const session = require('express-session');
const db = require('./db');

class DbStore extends session.Store {
  get(sid, cb) {
    db.get('SELECT sess FROM sessions WHERE sid = ? AND expires > ?', sid, Date.now())
      .then((r) => cb(null, r ? JSON.parse(r.sess) : null), cb);
  }
  set(sid, sess, cb = () => {}) {
    const expires = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 24 * 3600e3;
    db.run(`INSERT INTO sessions (sid, sess, expires) VALUES (?,?,?)
            ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires`,
      sid, JSON.stringify(sess), expires).then(() => cb(null), cb);
  }
  touch(sid, sess, cb = () => {}) {
    const expires = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 24 * 3600e3;
    db.run('UPDATE sessions SET expires = ? WHERE sid = ?', expires, sid).then(() => cb(null), cb);
  }
  destroy(sid, cb = () => {}) {
    db.run('DELETE FROM sessions WHERE sid = ?', sid).then(() => cb(null), cb);
  }
}

module.exports = DbStore;
