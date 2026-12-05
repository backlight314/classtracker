// Outgoing email. Two ways to send:
//   1. BREVO_API_KEY set  -> Brevo's HTTPS API (works on hosts that block SMTP ports, e.g. Render free)
//   2. SMTP_HOST set      -> any SMTP server (Gmail app password, school SMTP, ...)
// Neither set: emails are only recorded in the email log.
const nodemailer = require('nodemailer');
const db = require('./db');

const FROM = process.env.MAIL_FROM || 'ClassTracker <no-reply@localhost>';
const BREVO_URL = process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email';

function parseFrom(from) {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].trim() || undefined, email: m[2].trim() } : { email: from.trim() };
}

const smtp = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
    })
  : null;

const method = process.env.BREVO_API_KEY ? 'brevo' : smtp ? 'smtp' : null;

async function sendBrevo(to, subject, text) {
  const r = await fetch(BREVO_URL, {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: parseFrom(FROM), to: [{ email: to }], subject, textContent: text }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`Brevo ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

async function send(to, subject, text) {
  let status = 'logged', error = null;
  try {
    if (method === 'brevo') { await sendBrevo(to, subject, text); status = 'sent'; }
    else if (method === 'smtp') { await smtp.sendMail({ from: FROM, to, subject, text }); status = 'sent'; }
    else console.log(`[email not sent: no email provider configured] to=${to} | ${subject}`);
  } catch (e) {
    status = 'failed';
    error = /ETIMEDOUT|ECONNREFUSED|ENETUNREACH|Greeting never received|Connection timeout/i.test(e.message)
      ? `${e.message}. The host may block outgoing SMTP (Render's free plan does). Use BREVO_API_KEY instead.`
      : e.message;
    console.error(`[email failed] to=${to}: ${error}`);
  }
  await db.run('INSERT INTO email_log (to_addr, subject, body, status, error, created_at) VALUES (?,?,?,?,?,?)',
    to, subject, text, status, error, Date.now());
}

// Fire and forget so page requests never wait on email.
const queue = (to, subject, text) => { send(to, subject, text).catch((e) => console.error('email log failed', e)); };

module.exports = { send, queue, configured: !!method, method };
