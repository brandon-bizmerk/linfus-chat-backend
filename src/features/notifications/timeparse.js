// Natural-language "when" parser for reminders (/recordar, /remind) in Spanish and English.
//   parseWhen('llamar a Juan mañana a las 3pm', { now, tz }) -> { at, recurrence, what } | { error }
// Supported: "en 20 minutos", "dentro de 2 horas", "en media hora", "a las 3pm", "a las 15:30", "al mediodía",
// "hoy", "mañana", "pasado mañana", "el lunes", "el próximo viernes", "la próxima semana", "el 25 de diciembre",
// "25/12", "esta noche", "mañana por la mañana", "cada lunes (y jueves)", "todos los días", "cada día laborable",
// "cada semana", "cada mes", "cada año" — and the English equivalents ("in 5 minutes", "at 3pm", "tomorrow",
// "on friday", "next week", "every monday", "every weekday", "daily"...). Recurrence: {freq, days, h, mi, dom, month}.
const { parts, toUtc, addDays, daysInMonth } = require('./tz');

const L = '\\p{L}\\p{N}_';
const B = `(?<![${L}])`;
const E = `(?![${L}])`;
const rx = (src) => new RegExp(src.replace(/\\b</g, B).replace(/\\b>/g, E), 'giu');

const NUM_WORDS = {
  un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
  quince: 15, veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50,
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50,
};
const NUM = `(\\d{1,4}|${Object.keys(NUM_WORDS).sort((a, b) => b.length - a.length).join('|')})`;
const UNITS = [
  [/^(s|seg|segs|segundos?|secs?|seconds?)$/, 1000],
  [/^(m|min|mins|minutos?|minutes?)$/, 60e3],
  [/^(h|hr|hrs|horas?|hours?)$/, 3600e3],
  [/^(d|d[ií]as?|days?)$/, 86400e3],
  [/^(semanas?|weeks?|sem)$/, 7 * 86400e3],
  [/^(mes|meses|months?)$/, 'month'],
  [/^(a[ñn]os?|years?)$/, 'year'],
];
const UNIT = '(segundos?|seg|secs?|seconds?|minutos?|mins?|minutes?|horas?|hrs?|hours?|h|d[ií]as?|days?|semanas?|weeks?|meses|mes|months?|a[ñn]os?|years?)';

const WEEKDAYS = [
  ['domingo', 'sunday'], ['lunes', 'monday'], ['martes', 'tuesday'], ['mi[eé]rcoles', 'wednesday'],
  ['jueves', 'thursday'], ['viernes', 'friday'], ['s[aá]bado', 'saturday'],
];
const WD_ALT = WEEKDAYS.map(([es, en]) => `${es}s?|${en}s?`).join('|');
function weekdayOf(word) {
  const w = word.toLowerCase();
  for (let i = 0; i < 7; i++) {
    const [es, en] = WEEKDAYS[i];
    if (new RegExp(`^(${es})s?$`, 'u').test(w) || new RegExp(`^${en}s?$`).test(w)) return i;
  }
  return -1;
}
const MONTHS = [
  ['enero', 'january'], ['febrero', 'february'], ['marzo', 'march'], ['abril', 'april'], ['mayo', 'may'], ['junio', 'june'],
  ['julio', 'july'], ['agosto', 'august'], ['se(?:p)?tiembre', 'september'], ['octubre', 'october'], ['noviembre', 'november'], ['diciembre', 'december'],
];
const MONTH_ALT = MONTHS.map(([es, en]) => `${es}|${en}`).join('|');
function monthOf(word) {
  const w = word.toLowerCase();
  for (let i = 0; i < 12; i++) if (new RegExp(`^(${MONTHS[i][0]}|${MONTHS[i][1]})$`, 'u').test(w)) return i + 1;
  return 0;
}
const num = (s) => (/^\d+$/.test(s) ? Number(s) : NUM_WORDS[String(s).toLowerCase()] || 0);

// Lower-case without changing string length, so match indexes map back onto the original text.
const lowerSameLength = (s) => [...s].map((c) => { const l = c.toLowerCase(); return l.length === c.length ? l : c; }).join('');

const MERIDIEM = '(?:(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?|de la ma[ñn]ana|de la tarde|de la noche|de la madrugada|del mediod[ií]a|en la ma[ñn]ana|en la tarde|en la noche|in the morning|in the afternoon|in the evening|at night)(?![\\p{L}]))';
function applyMeridiem(h, mer) {
  if (!mer) return h <= 6 && h >= 1 ? h + 12 : h; // "a las 3" -> 15:00 (working hours); "a las 9" -> 9:00
  const m = mer.toLowerCase().replace(/[\s.]/g, '');
  const pm = /^pm|tarde|noche|night|afternoon|evening|mediod/.test(m) || m === 'pm';
  const am = /^am|mañana|manana|madrugada|morning/.test(m);
  if (pm && h < 12) return h + 12;
  if (am && h === 12) return 0;
  return h;
}

/**
 * parseWhen(text, {now, tz}) -> {at, recurrence|null, what} or {error: 'no_time'|'past'|'too_far'|'bad_time'}
 */
function parseWhen(text, { now = Date.now(), tz = 'UTC' } = {}) {
  const orig = String(text || '').replace(/\s+/g, ' ').trim();
  // A quoted "what" wins: /recordar "llamar a Juan" mañana
  let quoted = null;
  const q = /["“«']([^"”»']{1,500})["”»']/u.exec(orig);
  let work = orig;
  if (q) { quoted = q[1].trim(); work = orig.slice(0, q.index) + ' '.repeat(q[0].length) + orig.slice(q.index + q[0].length); }
  let low = lowerSameLength(work);
  const spans = [];
  const take = (re, fn) => {
    re.lastIndex = 0;
    let m;
    let any = false;
    while ((m = re.exec(low))) {
      if (fn(m) === false) continue;
      spans.push([m.index, m.index + m[0].length]);
      low = low.slice(0, m.index) + ' '.repeat(m[0].length) + low.slice(m.index + m[0].length);
      re.lastIndex = m.index + m[0].length;
      any = true;
    }
    return any;
  };

  const r = { rec: null, recDays: [], delta: 0, deltaMonths: 0, clock: null, dayOffset: null, weekday: null, weekdayNext: false,
    date: null, part: null, nextWeek: false, nextMonth: false, dom: null };

  // ---- recurrence
  take(rx(`\\b<(?:cada|todos los|todas las|every)\\s+((?:${WD_ALT})(?:\\s*(?:,|y|and|e)\\s*(?:${WD_ALT}))*)\\b>`), (m) => {
    r.rec = 'weekly';
    r.recDays = [...new Set(m[1].split(/\s*(?:,|\by\b|\band\b|\be\b)\s*/u).map(weekdayOf).filter((x) => x >= 0))];
  });
  take(rx('\\b<(?:cada d[ií]a (?:laborable|h[aá]bil)|todos los d[ií]as (?:laborables|h[aá]biles)|d[ií]as laborables|entre semana|de lunes a viernes|every weekday|weekdays|on weekdays)\\b>'), () => { r.rec = 'weekdays'; });
  take(rx('\\b<(?:cada d[ií]a|todos los d[ií]as|diariamente|a diario|every day|everyday|daily)\\b>'), () => { if (!r.rec) r.rec = 'daily'; else return false; });
  take(rx('\\b<(?:cada semana|todas las semanas|semanalmente|every week|weekly)\\b>'), () => { if (!r.rec) r.rec = 'weekly'; else return false; });
  take(rx('\\b<(?:cada mes|todos los meses|mensualmente|every month|monthly)\\b>'), () => { if (!r.rec) r.rec = 'monthly'; else return false; });
  take(rx('\\b<(?:cada a[ñn]o|todos los a[ñn]os|anualmente|every year|yearly|annually)\\b>'), () => { if (!r.rec) r.rec = 'yearly'; else return false; });

  // ---- relative ("en 20 minutos", "in 2 hours", "en media hora")
  take(rx('\\b<(?:en|dentro de|in|after)\\s+(?:media hora|half an hour)\\b>'), () => { r.delta += 30 * 60e3; });
  take(rx(`\\b<(?:en|dentro de|in|after)\\s+${NUM}\\s*${UNIT}\\b>`), (m) => {
    const n = num(m[1]);
    const unit = UNITS.find(([re]) => re.test(m[2].toLowerCase()));
    if (!n || !unit) return false;
    if (unit[1] === 'month') r.deltaMonths += n;
    else if (unit[1] === 'year') r.deltaMonths += 12 * n;
    else r.delta += n * unit[1];
    return true;
  });

  // ---- clock
  take(rx('\\b<(?:a las|a la|al|at)?\\s*(?:mediod[ií]a|noon)\\b>'), () => { r.clock = { h: 12, mi: 0 }; });
  take(rx('\\b<(?:a la|a las|at)?\\s*(?:medianoche|midnight)\\b>'), () => { r.clock = { h: 0, mi: 0, midnight: true }; });
  take(rx(`\\b<(?:a las|a la|at|@)\\s*(\\d{1,2})(?:[:.h](\\d{2}))?\\s*(?:hrs?\\b>|horas\\b>)?\\s*${MERIDIEM}?`), (m) => {
    const h = Number(m[1]); const mi = m[2] ? Number(m[2]) : 0;
    if (h > 23 || mi > 59) return false;
    r.clock = { h: m[3] || h > 12 ? applyMeridiem(h, m[3]) : applyMeridiem(h, null), mi };
    return true;
  });
  take(rx('\\b<(\\d{1,2})(?:[:.](\\d{2}))?\\s*(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)(?![\\p{L}])'), (m) => {
    const h = Number(m[1]); const mi = m[2] ? Number(m[2]) : 0;
    if (h > 12 || h === 0 || mi > 59) return false;
    r.clock = { h: applyMeridiem(h, m[3]), mi };
    return true;
  });
  take(rx('\\b<(\\d{1,2}):(\\d{2})\\b>'), (m) => {
    const h = Number(m[1]); const mi = Number(m[2]);
    if (h > 23 || mi > 59) return false;
    r.clock = { h, mi };
    return true;
  });

  // ---- parts of the day
  take(rx('\\b<(?:por la|en la|esta|this)\\s+(ma[ñn]ana|tarde|noche|morning|afternoon|evening)\\b>|\\b<(?:tonight)\\b>'), (m) => {
    const w = (m[1] || 'tonight').toLowerCase();
    if (/^(ma[ñn]ana|morning)$/.test(w)) r.part = 9;
    else if (/^(tarde|afternoon)$/.test(w)) r.part = 15;
    else r.part = 20;
    if (/^(esta|this)/.test(m[0].trim()) || w === 'tonight') r.dayOffset = r.dayOffset ?? 0;
  });

  // ---- days
  take(rx('\\b<(?:pasado ma[ñn]ana|the day after tomorrow|day after tomorrow)\\b>'), () => { r.dayOffset = 2; });
  take(rx('\\b<(?:ma[ñn]ana|tomorrow)\\b>'), () => { r.dayOffset = 1; });
  take(rx('\\b<(?:hoy|today)\\b>'), () => { r.dayOffset = 0; });
  take(rx('\\b<(?:la pr[oó]xima semana|la semana que viene|next week)\\b>'), () => { r.nextWeek = true; });
  take(rx('\\b<(?:el pr[oó]ximo mes|el mes que viene|next month)\\b>'), () => { r.nextMonth = true; });
  take(rx('\\b<(?:este fin de semana|el fin de semana|this weekend|on the weekend)\\b>'), () => { r.weekday = 6; });
  take(rx(`\\b<(?:el\\s+|on\\s+)?(\\d{1,2})\\s+de\\s+(${MONTH_ALT})(?:\\s+(?:de|del)\\s+(\\d{4}))?\\b>`), (m) => {
    r.date = { d: Number(m[1]), mo: monthOf(m[2]), y: m[3] ? Number(m[3]) : null };
  });
  take(rx(`\\b<(?:on\\s+)?(${MONTH_ALT})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b>`), (m) => {
    r.date = { d: Number(m[2]), mo: monthOf(m[1]), y: m[3] ? Number(m[3]) : null };
  });
  take(rx('\\b<(?:el\\s+|on\\s+)?(\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?\\b>'), (m) => {
    let a = Number(m[1]); let b = Number(m[2]);
    if (b > 12 && a <= 12) [a, b] = [b, a]; // m/d written the US way
    let y = m[3] ? Number(m[3]) : null;
    if (y !== null && y < 100) y += 2000;
    r.date = { d: a, mo: b, y };
  });
  take(rx(`\\b<(?:(?:el|este|on|this)\\s+)?(pr[oó]ximo\\s+|next\\s+)?(${WD_ALT})(\\s+(?:pr[oó]ximo|que viene))?\\b>`), (m) => {
    const wd = weekdayOf(m[2]);
    if (wd < 0) return false;
    r.weekday = wd;
    r.weekdayNext = !!(m[1] || m[3]);
    return true;
  });
  // "el día 15" / "on the 15th" (monthly reminders, or the next 15th)
  take(rx('\\b<(?:el d[ií]a|on the)\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b>'), (m) => {
    const d = Number(m[1]);
    if (d < 1 || d > 31) return false;
    r.dom = d;
    return true;
  });

  const found = r.rec || r.delta || r.deltaMonths || r.clock || r.dayOffset !== null || r.weekday !== null || r.date || r.part || r.nextWeek || r.nextMonth || r.dom;
  if (!found) return { error: 'no_time' };

  // ---- what
  let what = quoted;
  if (what === null) {
    const keep = [...work].map((c, i) => (spans.some(([s, e]) => i >= s && i < e) ? ' ' : c)).join('');
    what = keep.replace(/\s+/g, ' ').trim();
  }
  what = what
    .replace(/^(?:(?:que|de|para|sobre|acerca de|to|about|that|,|:|-)\s+)+/iu, '')
    .replace(/\s+(?:y|and|a|al|el|la|on|at|in|en|,)$/iu, '')
    .replace(/^[\s,:;.-]+|[\s,:;-]+$/gu, '')
    .trim()
    .slice(0, 1000);

  const nowP = parts(now, tz);
  const today = { y: nowP.y, mo: nowP.mo, d: nowP.d, wd: nowP.wd };
  const clockOr = (fallbackH) => r.clock || (r.part ? { h: r.part, mi: 0 } : { h: fallbackH, mi: 0 });

  // ---- recurring
  if (r.rec || (r.dom && !r.date && !r.dayOffset && r.weekday === null && !r.delta)) {
    const c = clockOr(9);
    let rec;
    if (r.rec === 'weekly') rec = { freq: 'weekly', days: r.recDays.length ? r.recDays : [r.weekday !== null ? r.weekday : today.wd] };
    else if (r.rec === 'weekdays') rec = { freq: 'weekly', days: [1, 2, 3, 4, 5] };
    else if (r.rec === 'daily') rec = { freq: 'daily' };
    else if (r.rec === 'monthly' || (!r.rec && r.dom)) rec = { freq: 'monthly', dom: r.dom || (r.date ? r.date.d : today.d) };
    else if (r.rec === 'yearly') rec = { freq: 'yearly', month: r.date ? r.date.mo : today.mo, dom: r.date ? r.date.d : today.d };
    if (!r.rec && r.dom) { // "el día 15" alone -> one-off on the next 15th
      const at = nextOccurrence({ freq: 'monthly', dom: r.dom, h: c.h, mi: c.mi }, now, tz);
      return finish(at, null, what, now);
    }
    rec.h = c.h; rec.mi = c.mi;
    const at = nextOccurrence(rec, now, tz);
    return finish(at, rec, what, now);
  }

  // ---- one-off
  if ((r.delta || r.deltaMonths) && !r.clock && r.dayOffset === null && r.weekday === null && !r.date && !r.part) {
    let at = now + r.delta;
    if (r.deltaMonths) {
      const p = parts(at, tz);
      const mo0 = p.mo - 1 + r.deltaMonths;
      const y = p.y + Math.floor(mo0 / 12); const mo = (mo0 % 12) + 1;
      at = toUtc({ y, mo, d: Math.min(p.d, daysInMonth(y, mo)), h: p.h, mi: p.mi }, tz) + (p.s * 1000);
    }
    return finish(at, null, what, now);
  }

  let day = null; // calendar date
  let dayGiven = false;
  if (r.delta || r.deltaMonths) { const p = parts(now + r.delta + r.deltaMonths * 30 * 86400e3, tz); day = { y: p.y, mo: p.mo, d: p.d }; dayGiven = true; }
  if (r.date) {
    const y = r.date.y || today.y;
    if (r.date.mo < 1 || r.date.d < 1 || r.date.d > daysInMonth(y, r.date.mo)) return { error: 'bad_time' };
    day = { y, mo: r.date.mo, d: r.date.d };
    dayGiven = true;
    if (!r.date.y) {
      const c = clockOr(9);
      if (toUtc({ ...day, ...c }, tz) <= now) day = { ...day, y: y + 1 };
    }
  } else if (r.nextWeek) {
    const toMon = ((8 - today.wd) % 7) || 7;
    day = addDays(today, toMon + (r.weekday !== null ? ((r.weekday + 6) % 7) : 0));
    dayGiven = true;
  } else if (r.nextMonth) {
    const mo0 = today.mo; const y = today.y + (mo0 === 12 ? 1 : 0); const mo = (mo0 % 12) + 1;
    day = { y, mo, d: Math.min(today.d, daysInMonth(y, mo)) };
    dayGiven = true;
  } else if (r.weekday !== null) {
    let diff = (r.weekday - today.wd + 7) % 7;
    const c = clockOr(9);
    if (diff === 0 && (r.weekdayNext || toUtc({ ...today, ...c }, tz) <= now)) diff = 7;
    day = addDays(today, diff);
    dayGiven = true;
  } else if (r.dayOffset !== null) {
    day = addDays(today, r.dayOffset);
    dayGiven = true;
  }

  const c = clockOr(9);
  if (!day) {
    // Only a clock (or a part of the day): today, or tomorrow when it already passed.
    day = today;
    let at = toUtc({ ...day, ...c }, tz);
    if (c.midnight || at <= now) at = toUtc({ ...addDays(day, 1), ...c }, tz);
    return finish(at, null, what, now);
  }
  let at = toUtc({ ...day, h: c.h, mi: c.mi }, tz);
  if (c.midnight && dayGiven) at = toUtc({ ...addDays(day, 1), h: 0, mi: 0 }, tz);
  return finish(at, null, what, now);
}

function finish(at, recurrence, what, now) {
  if (!Number.isFinite(at)) return { error: 'bad_time' };
  if (at <= now - 30e3) return { error: 'past' };
  if (at > now + 5 * 365 * 86400e3) return { error: 'too_far' };
  return { at: Math.max(at, now + 1000), recurrence, what };
}

// First occurrence of a recurrence strictly after `after`.
function nextOccurrence(rec, after, tz) {
  const p = parts(after, tz);
  const start = { y: p.y, mo: p.mo, d: p.d };
  for (let i = 0; i < 800; i++) {
    const day = addDays(start, i);
    let ok = false;
    if (rec.freq === 'daily') ok = true;
    else if (rec.freq === 'weekly') ok = (rec.days || []).includes(day.wd);
    else if (rec.freq === 'monthly') ok = day.d === Math.min(rec.dom || 1, daysInMonth(day.y, day.mo));
    else if (rec.freq === 'yearly') ok = day.mo === rec.month && day.d === Math.min(rec.dom || 1, daysInMonth(day.y, day.mo));
    if (!ok) continue;
    const at = toUtc({ y: day.y, mo: day.mo, d: day.d, h: rec.h || 0, mi: rec.mi || 0 }, tz);
    if (at > after) return at;
  }
  return NaN;
}

// Validate a recurrence object coming from a client.
function cleanRecurrence(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const h = Number.isInteger(rec.h) && rec.h >= 0 && rec.h <= 23 ? rec.h : 9;
  const mi = Number.isInteger(rec.mi) && rec.mi >= 0 && rec.mi <= 59 ? rec.mi : 0;
  switch (rec.freq) {
    case 'daily': return { freq: 'daily', h, mi };
    case 'weekly': {
      const days = [...new Set((Array.isArray(rec.days) ? rec.days : []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
      return days.length ? { freq: 'weekly', days, h, mi } : null;
    }
    case 'monthly': return Number.isInteger(rec.dom) && rec.dom >= 1 && rec.dom <= 31 ? { freq: 'monthly', dom: rec.dom, h, mi } : null;
    case 'yearly': return Number.isInteger(rec.dom) && Number.isInteger(rec.month) && rec.month >= 1 && rec.month <= 12 && rec.dom >= 1 && rec.dom <= 31
      ? { freq: 'yearly', month: rec.month, dom: rec.dom, h, mi } : null;
    default: return null;
  }
}

module.exports = { parseWhen, nextOccurrence, cleanRecurrence, lowerSameLength };
