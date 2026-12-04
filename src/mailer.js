const nodemailer = require('nodemailer');
const db = require('./db');

const transport = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    })
  : null;

async function send(to, subject, text) {
  let status = 'logged', error = null;
  try {
    if (transport) {
      await transport.sendMail({ from: process.env.MAIL_FROM || 'ClassTracker <no-reply@localhost>', to, subject, text });
      status = 'sent';
    } else {
      console.log(`[email not sent: SMTP not configured] to=${to} | ${subject}`);
    }
  } catch (e) {
    status = 'failed';
    error = e.message;
    console.error(`[email failed] to=${to}: ${e.message}`);
  }
  await db.run('INSERT INTO email_log (to_addr, subject, body, status, error, created_at) VALUES (?,?,?,?,?,?)',
    to, subject, text, status, error, Date.now());
}

// Fire and forget so page requests never wait on SMTP.
const queue = (to, subject, text) => { send(to, subject, text).catch((e) => console.error('email log failed', e)); };

module.exports = { send, queue, configured: !!transport };
