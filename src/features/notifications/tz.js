// Timezone helpers built on Intl (no dependencies). Wall-clock values are {y, mo (1-12), d, h, mi, wd (0=domingo)}.
const SERVER_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();

const fmtCache = new Map();
function fmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
    });
    fmtCache.set(tz, f);
    if (fmtCache.size > 300) fmtCache.delete(fmtCache.keys().next().value);
  }
  return f;
}

function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try { fmt(tz); return true; } catch { return false; }
}
const pickTz = (...cands) => cands.find(validTz) || SERVER_TZ;

const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function parts(ts, tz) {
  const o = {};
  for (const p of fmt(tz).formatToParts(new Date(ts))) o[p.type] = p.value;
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, wd: WD[o.weekday] };
}

// Wall-clock time in `tz` -> epoch ms. Days/months overflow like Date.UTC (d: 32 -> next month).
function toUtc({ y, mo, d, h = 0, mi = 0 }, tz) {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let guess = want;
  for (let i = 0; i < 4; i++) {
    const p = parts(guess, tz);
    const diff = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - want;
    if (!diff) break;
    guess -= diff;
  }
  return guess;
}

// Calendar date n days after {y, mo, d} (with weekday).
function addDays({ y, mo, d }, n) {
  const t = new Date(Date.UTC(y, mo - 1, d + n));
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(), wd: t.getUTCDay() };
}
function daysInMonth(y, mo) { return new Date(Date.UTC(y, mo, 0)).getUTCDate(); }

module.exports = { SERVER_TZ, validTz, pickTz, parts, toUtc, addDays, daysInMonth };
