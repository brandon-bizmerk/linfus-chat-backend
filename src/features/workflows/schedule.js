// Scheduled-trigger math: wall-clock date/time in an IANA time zone + frequency -> next UTC instant.
// Frequencies: once | daily | weekdays (Mon–Fri) | weekly (same weekday) | monthly (same day, clamped to month end).

const FREQUENCIES = ['once', 'daily', 'weekdays', 'weekly', 'monthly'];
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function validTz(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// Offset (ms) of `tz` at instant `utcMs`: local wall time - UTC.
function tzOffset(utcMs, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// Wall-clock (y, m0, d, h, min) in tz -> UTC ms (two-pass offset correction handles DST edges).
function zonedToUtc(y, m0, d, h, min, tz) {
  const guess = Date.UTC(y, m0, d, h, min);
  let ts = guess - tzOffset(guess, tz);
  ts = guess - tzOffset(ts, tz);
  return ts;
}

// Wall-clock parts of a UTC instant in tz.
function partsIn(utcMs, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday];
  return { y: +p.year, m0: +p.month - 1, d: +p.day, wd };
}

const daysInMonth = (y, m0) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

/**
 * First occurrence strictly after `afterMs` (or the start itself if it is after `afterMs`).
 * cfg = {date:'YYYY-MM-DD', time:'HH:MM', tz, frequency}. Returns ms or null (a 'once' schedule in the past).
 */
function nextOccurrence(cfg, afterMs = Date.now()) {
  const dm = DATE_RE.exec(cfg.date || ''); const tm = TIME_RE.exec(cfg.time || '');
  if (!dm || !tm || !validTz(cfg.tz) || !FREQUENCIES.includes(cfg.frequency)) return null;
  const [y, m0, d] = [+dm[1], +dm[2] - 1, +dm[3]];
  const [h, min] = [+tm[1], +tm[2]];
  const start = zonedToUtc(y, m0, d, h, min, cfg.tz);
  const startWd = new Date(Date.UTC(y, m0, d)).getUTCDay();
  const ok = (cy, cm0, cd) => {
    const wd = new Date(Date.UTC(cy, cm0, cd)).getUTCDay();
    if (cfg.frequency === 'weekdays') return wd >= 1 && wd <= 5;
    if (cfg.frequency === 'weekly') return wd === startWd;
    if (cfg.frequency === 'monthly') return cd === Math.min(d, daysInMonth(cy, cm0));
    return true;
  };
  if (cfg.frequency === 'once') return start > afterMs ? start : null;
  if (start > afterMs && ok(y, m0, d)) return start;
  // walk day by day in the zone starting from the later of (start, after); at most ~400 days
  const from = Math.max(start, afterMs);
  let { y: cy, m0: cm0, d: cd } = partsIn(from, cfg.tz);
  for (let i = 0; i < 400; i++) {
    if (ok(cy, cm0, cd)) {
      const t = zonedToUtc(cy, cm0, cd, h, min, cfg.tz);
      if (t > afterMs && t >= start) return t;
    }
    const nx = new Date(Date.UTC(cy, cm0, cd + 1));
    cy = nx.getUTCFullYear(); cm0 = nx.getUTCMonth(); cd = nx.getUTCDate();
  }
  return null;
}

module.exports = { FREQUENCIES, DATE_RE, TIME_RE, validTz, nextOccurrence, zonedToUtc };
