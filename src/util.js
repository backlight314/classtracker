const opts = (o) => ({ ...o, ...(process.env.TIMEZONE ? { timeZone: process.env.TIMEZONE } : {}) });

const fmt = (ms) => new Date(ms).toLocaleString('en-US', opts({ weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
const fmtDay = (ms) => new Date(ms).toLocaleDateString('en-US', opts({ weekday: 'long', month: 'long', day: 'numeric' }));
const fmtTime = (ms) => new Date(ms).toLocaleTimeString('en-US', opts({ hour: 'numeric', minute: '2-digit' }));

// "2026-12-05T14:00" -> epoch ms, interpreted in the server's TZ (set from TIMEZONE).
function parseLocal(s) {
  if (!s || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return null;
  const t = new Date(s).getTime();
  return Number.isFinite(t) ? t : null;
}

function toInput(ms) {
  const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

const baseUrl = () => (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');

module.exports = { fmt, fmtDay, fmtTime, parseLocal, toInput, baseUrl };
