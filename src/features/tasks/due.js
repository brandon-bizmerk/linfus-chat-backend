// Due dates, timezone aware. A task has a calendar day (`due_date`, 'YYYY-MM-DD') and, when a time was given, the
// exact instant (`due_at`). "Hoy", "Atrasadas", "Esta semana" are computed in the VIEWER's timezone:
//   - with an instant: overdue once it has passed; its day is the viewer's local day of that instant;
//   - all-day: overdue once the viewer's local date is after the due day.
const tzu = require('../notifications/tz');

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = (n) => String(n).padStart(2, '0');
const keyOf = ({ y, mo, d }) => `${y}-${pad(mo)}-${pad(d)}`;

function parseDay(s) {
  const m = DAY_RE.exec(String(s || ''));
  if (!m) return null;
  const y = +m[1]; const mo = +m[2]; const d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > tzu.daysInMonth(y, mo) || y < 2000 || y > 2200) return null;
  return { y, mo, d };
}
const validDay = (s) => !!parseDay(s);

// Local calendar day of an instant in `tz`.
const dayKey = (ts, tz) => keyOf(tzu.parts(ts, tz));
const todayKey = (now, tz) => dayKey(now, tz);
function addDaysKey(key, n) {
  const p = parseDay(key);
  return p ? keyOf(tzu.addDays(p, n)) : null;
}
// Days from a to b (both keys).
function diffDays(a, b) {
  const pa = parseDay(a); const pb = parseDay(b);
  if (!pa || !pb) return 0;
  return Math.round((Date.UTC(pb.y, pb.mo - 1, pb.d) - Date.UTC(pa.y, pa.mo - 1, pa.d)) / 86400e3);
}

const WEEK_DAYS = 7; // "Esta semana" = today and the next 6 days

/**
 * bucketOf(task, {now, tz}) -> 'done' | 'overdue' | 'today' | 'week' | 'later' | 'nodate'
 * task: {status, due_date, due_at} (db row) or {status, dueDate, dueAt} (view).
 */
function bucketOf(task, { now = Date.now(), tz = 'UTC' } = {}) {
  if (!task) return 'nodate';
  if (task.status === 'done') return 'done';
  const at = task.due_at ?? task.dueAt ?? null;
  const date = task.due_date ?? task.dueDate ?? null;
  const today = todayKey(now, tz);
  let day = null;
  if (at) {
    if (at < now) return 'overdue';
    day = dayKey(at, tz);
  } else if (date && validDay(date)) {
    day = date;
    if (day < today) return 'overdue';
  } else return 'nodate';
  if (day <= today) return 'today';
  return diffDays(today, day) < WEEK_DAYS ? 'week' : 'later';
}

// Sort key (ms) of a task's due moment: its instant, or the end of its day in `tz`; no date = +Infinity.
function dueMs(task, tz = 'UTC') {
  const at = task.due_at ?? task.dueAt ?? null;
  if (at) return at;
  const p = parseDay(task.due_date ?? task.dueDate);
  return p ? tzu.toUtc({ ...p, h: 23, mi: 59 }, tz) : Infinity;
}

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };
// Priority first (urgente → baja), then the earliest due, then the oldest.
function compare(a, b, tz = 'UTC') {
  const pa = PRIORITY_RANK[a.priority] ?? 2; const pb = PRIORITY_RANK[b.priority] ?? 2;
  if (pa !== pb) return pa - pb;
  const da = dueMs(a, tz); const db = dueMs(b, tz);
  if (da !== db) return da < db ? -1 : 1;
  return (a.created_at ?? a.createdAt ?? 0) - (b.created_at ?? b.createdAt ?? 0);
}

/**
 * Normalize user input into {due_date, due_at}. Accepts {dueDate:'YYYY-MM-DD', dueTime:'HH:MM'} interpreted in `tz`,
 * or {dueAt: ms}. Empty -> both null. Throws Error('bad_due') on invalid values.
 */
function normalizeDue({ dueDate, dueTime, dueAt } = {}, tz = 'UTC') {
  if (dueAt !== undefined && dueAt !== null && dueAt !== '') {
    const n = Number(dueAt);
    if (!Number.isFinite(n) || n < Date.UTC(2000, 0, 1) || n > Date.UTC(2200, 0, 1)) throw new Error('bad_due');
    return { due_date: dayKey(n, tz), due_at: Math.floor(n) };
  }
  if (dueDate === undefined || dueDate === null || dueDate === '') return { due_date: null, due_at: null };
  const p = parseDay(dueDate);
  if (!p) throw new Error('bad_due');
  if (dueTime) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(dueTime));
    if (!m || +m[1] > 23 || +m[2] > 59) throw new Error('bad_due');
    return { due_date: keyOf(p), due_at: tzu.toUtc({ ...p, h: +m[1], mi: +m[2] }, tz) };
  }
  return { due_date: keyOf(p), due_at: null };
}

// Next 8:00 (or `hour`) local time strictly after `now` in `tz`.
function nextLocalTime(now, tz, hour = 8, minute = 0) {
  const p = tzu.parts(now, tz);
  let at = tzu.toUtc({ y: p.y, mo: p.mo, d: p.d, h: hour, mi: minute }, tz);
  if (at <= now) {
    const n = tzu.addDays(p, 1);
    at = tzu.toUtc({ y: n.y, mo: n.mo, d: n.d, h: hour, mi: minute }, tz);
  }
  return at;
}

const MONTHS_ES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic'];
const WD_ES = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

// Short Spanish label of a due moment for bot answers: "hoy 15:00", "mañana", "ayer", "vie 30 oct", "23 oct 2025".
function dueLabel(task, { now = Date.now(), tz = 'UTC' } = {}) {
  const at = task.due_at ?? task.dueAt ?? null;
  const day = at ? dayKey(at, tz) : (task.due_date ?? task.dueDate ?? null);
  if (!day || !validDay(day)) return '';
  const today = todayKey(now, tz);
  const diff = diffDays(today, day);
  let base;
  if (diff === 0) base = 'hoy';
  else if (diff === 1) base = 'mañana';
  else if (diff === -1) base = 'ayer';
  else {
    const p = parseDay(day);
    const wd = tzu.addDays(p, 0).wd;
    const sameYear = p.y === parseDay(today).y;
    base = Math.abs(diff) < 7 ? `${WD_ES[wd]} ${p.d} ${MONTHS_ES[p.mo - 1]}` : `${p.d} ${MONTHS_ES[p.mo - 1]}${sameYear ? '' : ` ${p.y}`}`;
  }
  if (at) { const t = tzu.parts(at, tz); base += ` ${pad(t.h)}:${pad(t.mi)}`; }
  return base;
}

module.exports = {
  WEEK_DAYS, PRIORITY_RANK, parseDay, validDay, dayKey, todayKey, addDaysKey, diffDays, bucketOf, dueMs, compare, normalizeDue,
  nextLocalTime, dueLabel,
};
