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

// ---- Calendar helpers (dates are YYYY-MM-DD in the server's TZ, same as parseLocal) ----
const dayKey = (ms) => toInput(ms).slice(0, 10);
const minOfDay = (ms) => { const s = toInput(ms); return +s.slice(11, 13) * 60 + +s.slice(14, 16); };
const parseDates = (s) => [...new Set(String(s || '').split(/[\s,]+/).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && parseLocal(`${d}T00:00`)))].sort();

const DAY_START = 9, DAY_END = 21;

// Lay out timed items in a week-style grid: one column per date, overlapping items side by side.
function buildCalendar(items, dates = []) {
  const keys = new Set(dates);
  for (const it of items) keys.add(dayKey(it.start_at));
  const days = [...keys].sort().map((key) => {
    const list = items.filter((it) => dayKey(it.start_at) === key)
      .map((it) => ({ ...it, top: minOfDay(it.start_at), bottom: minOfDay(it.start_at) + (it.end_at - it.start_at) / 60e3 }))
      .sort((a, b) => a.top - b.top || a.bottom - b.bottom);
    // Greedy lanes within clusters of overlapping items.
    let cluster = [], clusterEnd = -1;
    const close = () => { const n = Math.max(1, ...cluster.map((x) => x.lane + 1)); cluster.forEach((x) => { x.lanes = n; }); cluster = []; };
    for (const it of list) {
      if (it.top >= clusterEnd) { close(); clusterEnd = -1; }
      const used = new Set(cluster.filter((x) => x.bottom > it.top).map((x) => x.lane));
      let lane = 0; while (used.has(lane)) lane++;
      it.lane = lane; cluster.push(it); clusterEnd = Math.max(clusterEnd, it.bottom);
    }
    close();
    return { key, label: new Date(`${key}T12:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }), items: list };
  });
  const all = days.flatMap((d) => d.items);
  // Reviews run 9am–9pm; widen only if an older slot falls outside that.
  const startHour = Math.min(DAY_START, ...all.map((x) => Math.floor(x.top / 60)));
  const endHour = Math.max(DAY_END, ...all.map((x) => Math.ceil(x.bottom / 60)));
  return { days, startHour, endHour };
}

module.exports.dayKey = dayKey;
module.exports.parseDates = parseDates;
module.exports.buildCalendar = buildCalendar;
module.exports.DAY_START = DAY_START;
module.exports.DAY_END = DAY_END;
