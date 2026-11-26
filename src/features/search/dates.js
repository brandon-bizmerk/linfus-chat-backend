// Date modifiers for search (before/after/on/during), resolved in the viewer's local time.
// tzOffset follows JS Date#getTimezoneOffset(): minutes to ADD to local time to get UTC (Bogotá = 300).
const { norm } = require('./query');

const MONTHS = {
  enero: 1, january: 1, jan: 1, ene: 1,
  febrero: 2, february: 2, feb: 2,
  marzo: 3, march: 3, mar: 3,
  abril: 4, april: 4, apr: 4, abr: 4,
  mayo: 5, may: 5,
  junio: 6, june: 6, jun: 6,
  julio: 7, july: 7, jul: 7,
  agosto: 8, august: 8, aug: 8, ago: 8,
  septiembre: 9, setiembre: 9, september: 9, sep: 9, sept: 9,
  octubre: 10, october: 10, oct: 10,
  noviembre: 11, november: 11, nov: 11,
  diciembre: 12, december: 12, dec: 12, dic: 12,
};
const DAY_MS = 864e5;

const clampOffset = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(-900, Math.min(900, Math.round(n))) : 0;
};

function makeCtx(tzOffset, now = Date.now()) {
  const off = clampOffset(tzOffset) * 60000;
  const local = new Date(now - off); // UTC fields of this Date = local wall clock
  const start = (y, m, d) => Date.UTC(y, m - 1, d) + off; // local midnight -> epoch ms
  return { off, now, today: { y: local.getUTCFullYear(), m: local.getUTCMonth() + 1, d: local.getUTCDate(), dow: local.getUTCDay() }, start };
}

// A single day -> {from, to} (to exclusive) or null.
function dayRange(value, c) {
  const v = norm(value).trim();
  const t = c.today;
  if (v === 'today' || v === 'hoy') return { from: c.start(t.y, t.m, t.d), to: c.start(t.y, t.m, t.d + 1) };
  if (v === 'yesterday' || v === 'ayer') return { from: c.start(t.y, t.m, t.d - 1), to: c.start(t.y, t.m, t.d) };
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(v);
  if (m) return valid(+m[1], +m[2], +m[3]) ? { from: c.start(+m[1], +m[2], +m[3]), to: c.start(+m[1], +m[2], +m[3] + 1) } : null;
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v); // DD/MM/AAAA (formato local)
  if (m) return valid(+m[3], +m[2], +m[1]) ? { from: c.start(+m[3], +m[2], +m[1]), to: c.start(+m[3], +m[2], +m[1] + 1) } : null;
  return null;
}
function valid(y, m, d) {
  if (y < 1970 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1;
}

// during: day | month | year | month name | today/yesterday/week/month/year
function periodRange(value, c) {
  const v = norm(value).trim();
  const t = c.today;
  if (v === 'week' || v === 'semana') {
    const back = (t.dow + 6) % 7; // weeks start on Monday
    return { from: c.start(t.y, t.m, t.d - back), to: c.start(t.y, t.m, t.d - back + 7) };
  }
  if (v === 'month' || v === 'mes') return { from: c.start(t.y, t.m, 1), to: c.start(t.y, t.m + 1, 1) };
  if (v === 'year' || v === 'ano' || v === 'año') return { from: c.start(t.y, 1, 1), to: c.start(t.y + 1, 1, 1) };
  let m = /^(\d{4})$/.exec(v);
  if (m) return { from: c.start(+m[1], 1, 1), to: c.start(+m[1] + 1, 1, 1) };
  m = /^(\d{4})[-/.](\d{1,2})$/.exec(v);
  if (m && +m[2] >= 1 && +m[2] <= 12) return { from: c.start(+m[1], +m[2], 1), to: c.start(+m[1], +m[2] + 1, 1) };
  m = /^([a-z]+)(?:[-/ ]?(\d{4}))?$/.exec(v);
  if (m && MONTHS[m[1]]) {
    const mon = MONTHS[m[1]];
    const y = m[2] ? +m[2] : (mon <= t.m ? t.y : t.y - 1);
    return { from: c.start(y, mon, 1), to: c.start(y, mon + 1, 1) };
  }
  return dayRange(v, c);
}

// Combine before/after/on/during into one [from, to) window. Unparseable values are reported in `invalid`.
function resolveDates(q, tzOffset, now) {
  const c = makeCtx(tzOffset, now);
  let from = null; let to = null; const invalid = [];
  const narrow = (r) => {
    if (r.from !== null && r.from !== undefined) from = from === null ? r.from : Math.max(from, r.from);
    if (r.to !== null && r.to !== undefined) to = to === null ? r.to : Math.min(to, r.to);
  };
  if (q.before) { const r = dayRange(q.before, c); if (r) narrow({ to: r.from }); else invalid.push(`before:${q.before}`); }
  if (q.after) { const r = dayRange(q.after, c); if (r) narrow({ from: r.to }); else invalid.push(`after:${q.after}`); }
  if (q.on) { const r = dayRange(q.on, c); if (r) narrow(r); else invalid.push(`on:${q.on}`); }
  if (q.during) { const r = periodRange(q.during, c); if (r) narrow(r); else invalid.push(`during:${q.during}`); }
  return { from, to, invalid };
}

module.exports = { resolveDates, dayRange, periodRange, makeCtx, clampOffset, DAY_MS, MONTHS };
