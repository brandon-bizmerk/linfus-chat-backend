// Notification preferences + "Pausar notificaciones" (snooze) + notification schedule, per person.
// Everything goes through this module, so rows are cached in memory and the cache stays coherent.
const tzu = require('./tz');

const LEVELS = ['all', 'mentions', 'none'];
const CH_LEVELS = ['default', 'all', 'mentions', 'none'];
const SOUNDS = ['ding', 'knock', 'pop', 'chime', 'none'];
const MODES = ['every', 'weekdays', 'custom'];
const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_KEYWORDS = 50;
const MAX_SNOOZE = 31 * 86400e3;

const DEFAULT_SCHEDULE = Object.freeze({ enabled: false, mode: 'every', start: '09:00', end: '18:00', days: null });
const DEFAULTS = Object.freeze({
  level: 'mentions', threadReplies: true, keywords: Object.freeze([]), sound: 'ding', pushEnabled: true, pushDelay: 0,
  schedule: DEFAULT_SCHEDULE, tz: '', snoozeUntil: null, scheduleOffUntil: null, away: false, recentStatuses: Object.freeze([]),
});

function createPrefs({ db, util, ctx }) {
  const cache = new Map();
  const fail = (msg) => { throw new util.AppError(msg, { code: 'bad_prefs' }); };

  function fromRow(row) {
    if (!row) return { ...DEFAULTS };
    return {
      level: LEVELS.includes(row.level) ? row.level : 'mentions',
      threadReplies: !!row.thread_replies,
      keywords: util.parseJson(row.keywords, []),
      sound: SOUNDS.includes(row.sound) ? row.sound : 'ding',
      pushEnabled: !!row.push_enabled,
      pushDelay: row.push_delay || 0,
      schedule: normSchedule(util.parseJson(row.schedule, null)) || DEFAULT_SCHEDULE,
      tz: row.tz || '',
      snoozeUntil: row.snooze_until || null,
      scheduleOffUntil: row.schedule_off_until || null,
      away: !!row.manual_away,
      recentStatuses: util.parseJson(row.recent_statuses, []),
    };
  }

  // Cache entries are only written after the database (save) or from a fresh read; a read that raced with a save
  // never overwrites the newer value (gen counter per user).
  const gen = new Map();
  const keepFresh = (userId, p, g) => {
    if ((gen.get(userId) || 0) !== g) return cache.get(userId) || p;
    cache.set(userId, p);
    if (cache.size > 10000) { const k = cache.keys().next().value; cache.delete(k); gen.delete(k); }
    return p;
  };
  async function get(userId) {
    if (cache.has(userId)) return cache.get(userId);
    const g = gen.get(userId) || 0;
    const p = fromRow(await db.get('SELECT * FROM notify_prefs WHERE user_id = ?', [userId]));
    return keepFresh(userId, p, g);
  }
  // Batch read (for views of many users). Resolves to Map userId -> prefs.
  async function getMany(ids) {
    const out = new Map();
    const missing = [];
    for (const id of ids) { if (cache.has(id)) out.set(id, cache.get(id)); else missing.push(id); }
    if (missing.length) {
      const gens = new Map(missing.map((id) => [id, gen.get(id) || 0]));
      const rows = new Map((await db.all('SELECT * FROM notify_prefs WHERE user_id IN (SELECT value FROM bz_each(?))', [JSON.stringify(missing)])).map((r) => [r.user_id, r]));
      for (const id of missing) out.set(id, keepFresh(id, fromRow(rows.get(id)), gens.get(id)));
    }
    return out;
  }

  async function save(userId, next) {
    await db.run(`INSERT INTO notify_prefs (user_id, level, thread_replies, keywords, sound, push_enabled, push_delay, schedule, tz, snooze_until,
        schedule_off_until, manual_away, recent_statuses, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET level = excluded.level, thread_replies = excluded.thread_replies, keywords = excluded.keywords,
        sound = excluded.sound, push_enabled = excluded.push_enabled, push_delay = excluded.push_delay, schedule = excluded.schedule, tz = excluded.tz,
        snooze_until = excluded.snooze_until, schedule_off_until = excluded.schedule_off_until, manual_away = excluded.manual_away,
        recent_statuses = excluded.recent_statuses, updated_at = excluded.updated_at`,
    [userId, next.level, next.threadReplies ? 1 : 0, JSON.stringify(next.keywords), next.sound, next.pushEnabled ? 1 : 0, next.pushDelay,
      JSON.stringify(next.schedule), next.tz, next.snoozeUntil, next.scheduleOffUntil, next.away ? 1 : 0, JSON.stringify(next.recentStatuses), Date.now()]);
    gen.set(userId, (gen.get(userId) || 0) + 1);
    cache.set(userId, next);
    return next;
  }
  // Read-modify-write inside a transaction (its lock serializes writers): two patches at once never lose each other.
  const update = (userId, patch) => db.tx(async () => save(userId, { ...(await get(userId)), ...patch }));

  // ---------- validation of what the client sends ----------
  function normSchedule(s) {
    if (!s || typeof s !== 'object') return null;
    const mode = MODES.includes(s.mode) ? s.mode : 'every';
    const start = HM.test(s.start) ? s.start : '09:00';
    const end = HM.test(s.end) ? s.end : '18:00';
    let days = null;
    if (mode === 'custom') {
      days = {};
      for (let d = 0; d < 7; d++) {
        const x = s.days && s.days[d];
        days[d] = { on: !!(x && x.on), start: x && HM.test(x.start) ? x.start : start, end: x && HM.test(x.end) ? x.end : end };
      }
    }
    return { enabled: !!s.enabled, mode, start, end, days };
  }

  function validatePatch(input) {
    if (!util.isObj(input)) fail('Preferencias inválidas');
    const out = {};
    if (input.level !== undefined) { if (!LEVELS.includes(input.level)) fail('Nivel de notificaciones inválido'); out.level = input.level; }
    if (input.threadReplies !== undefined) out.threadReplies = !!input.threadReplies;
    if (input.sound !== undefined) { if (!SOUNDS.includes(input.sound)) fail('Sonido inválido'); out.sound = input.sound; }
    if (input.pushEnabled !== undefined) out.pushEnabled = !!input.pushEnabled;
    if (input.pushDelay !== undefined) {
      const n = Number(input.pushDelay);
      if (![0, 1, 2, 5, 10, 15, 30].includes(n)) fail('Tiempo de espera inválido');
      out.pushDelay = n;
    }
    if (input.keywords !== undefined) {
      let list = input.keywords;
      if (typeof list === 'string') list = list.split(',');
      if (!Array.isArray(list)) fail('Palabras clave inválidas');
      const clean = [];
      for (const k of list) {
        const w = String(k || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60);
        if (w && !clean.some((x) => x.toLowerCase() === w.toLowerCase())) clean.push(w);
      }
      if (clean.length > MAX_KEYWORDS) fail(`Puedes tener máximo ${MAX_KEYWORDS} palabras clave`);
      out.keywords = clean;
    }
    if (input.schedule !== undefined) {
      const s = normSchedule(input.schedule);
      if (!s) fail('Horario inválido');
      if (s.enabled && s.mode === 'custom' && !Object.values(s.days).some((d) => d.on)) fail('Elige al menos un día en el horario');
      out.schedule = s;
      out.scheduleOffUntil = null;
    }
    if (input.tz !== undefined) { if (input.tz && !tzu.validTz(input.tz)) fail('Zona horaria inválida'); out.tz = input.tz || ''; }
    return out;
  }

  // ---------- timezone ----------
  // Explicit value (from the client) > shell preference (#14) > last known > profile > server.
  async function tzOf(userId, explicit) {
    let shellTz = '';
    try {
      const sp = ctx.prefs && await ctx.prefs.get(userId); // shell (#14) prefs: sync or async
      if (sp) shellTz = sp.tzAuto === false ? sp.tz : (sp.detectedTz || sp.tz);
    } catch { /* shell feature not loaded */ }
    const row = await db.get('SELECT tz FROM users WHERE id = ?', [userId]);
    return tzu.pickTz(explicit, shellTz, (await get(userId)).tz, row && row.tz);
  }

  // ---------- schedule / DND ----------
  const toMin = (hm) => { const m = HM.exec(hm); return m ? Number(m[1]) * 60 + Number(m[2]) : 0; };
  function dayWindow(sch, wd) {
    if (sch.mode === 'weekdays') return wd >= 1 && wd <= 5 ? { s: toMin(sch.start), e: toMin(sch.end) } : null;
    if (sch.mode === 'custom') { const d = sch.days && sch.days[wd]; return d && d.on ? { s: toMin(d.start), e: toMin(d.end) } : null; }
    return { s: toMin(sch.start), e: toMin(sch.end) };
  }
  // Is `t` inside the hours when notifications are allowed?
  function allowedAt(sch, t, tz) {
    const p = tzu.parts(t, tz);
    const m = p.h * 60 + p.mi;
    const today = dayWindow(sch, p.wd);
    if (today) {
      if (today.s < today.e && m >= today.s && m < today.e) return true;
      if (today.s >= today.e && m >= today.s) return true; // window crosses midnight
    }
    const y = dayWindow(sch, (p.wd + 6) % 7);
    if (y && y.s >= y.e && m < y.e) return true;
    return false;
  }

  function dndAt(p, t, tz) {
    if (p.snoozeUntil && p.snoozeUntil > t) return true;
    const sch = p.schedule;
    if (!sch || !sch.enabled) return false;
    if (p.scheduleOffUntil && p.scheduleOffUntil > t) return false;
    return !allowedAt(sch, t, tz);
  }

  // Candidate instants where the DND state may flip (window edges over the next 9 days + snooze / override ends).
  function boundaries(p, from, tz) {
    const out = [];
    if (p.snoozeUntil && p.snoozeUntil > from) out.push(p.snoozeUntil);
    if (p.scheduleOffUntil && p.scheduleOffUntil > from) out.push(p.scheduleOffUntil);
    const sch = p.schedule;
    if (sch && sch.enabled) {
      const base = tzu.parts(from, tz);
      for (let i = -1; i <= 8; i++) {
        const day = tzu.addDays(base, i);
        const w = dayWindow(sch, day.wd);
        if (!w) continue;
        out.push(tzu.toUtc({ ...day, h: Math.floor(w.s / 60), mi: w.s % 60 }, tz));
        const endDay = w.s >= w.e ? tzu.addDays(day, 1) : day;
        out.push(tzu.toUtc({ ...endDay, h: Math.floor(w.e / 60), mi: w.e % 60 }, tz));
      }
    }
    return [...new Set(out.filter((x) => x > from))].sort((a, b) => a - b);
  }
  function nextChange(p, from, tz) {
    const cur = dndAt(p, from, tz);
    for (const b of boundaries(p, from, tz)) if (dndAt(p, b, tz) !== cur) return b;
    return null;
  }

  // {active, until, snoozed, scheduled}: until = when the current pause ends (null when not paused / unknown).
  async function dndState(userId, now = Date.now(), prefsRow = null) {
    const p = prefsRow || await get(userId);
    const tz = await tzOf(userId);
    const active = dndAt(p, now, tz);
    const snoozed = !!(p.snoozeUntil && p.snoozeUntil > now);
    const next = nextChange(p, now, tz);
    return { active, snoozed, scheduled: active && !snoozed, until: active ? next : null, nextChange: next };
  }
  const isDnd = async (userId, now = Date.now()) => dndAt(await get(userId), now, await tzOf(userId));

  // Start of the next allowed window (for "hasta mañana" / "hasta la próxima semana" presets): 9:00 by default.
  function startHour(p) {
    const sch = p.schedule;
    if (sch && sch.enabled && sch.mode !== 'custom') { const m = toMin(sch.start); return { h: Math.floor(m / 60), mi: m % 60 }; }
    return { h: 9, mi: 0 };
  }
  async function presetUntil(userId, preset, tzHint, now = Date.now()) {
    const tz = await tzOf(userId, tzHint);
    const p = await get(userId);
    const today = tzu.parts(now, tz);
    const { h, mi } = startHour(p);
    if (preset === 'tomorrow') return tzu.toUtc({ ...tzu.addDays(today, 1), h, mi }, tz);
    if (preset === 'nextweek') {
      const toMon = ((8 - today.wd) % 7) || 7;
      return tzu.toUtc({ ...tzu.addDays(today, toMon), h, mi }, tz);
    }
    const mins = { '30m': 30, '1h': 60, '2h': 120, '4h': 240, '8h': 480, '24h': 1440 }[preset];
    return mins ? now + mins * 60e3 : null;
  }

  return {
    DEFAULTS, LEVELS, CH_LEVELS, SOUNDS, MAX_SNOOZE, get, getMany, update, save, validatePatch, tzOf, dndState, isDnd, dndAt, presetUntil,
    nextChange, allowedAt, clearCache: (id) => (id ? cache.delete(id) : cache.clear()),
  };
}

module.exports = { createPrefs, DEFAULTS };
