// Manual presence (/away, /active) and do-not-disturb (/dnd) per person.
//   await presence.get(userId) -> {away, dndUntil}     await presence.isDnd(userId) -> bool
//
// Single source of truth: when the notifications feature is loaded (ctx.notifications) it owns "ausente" and
// "Pausar notificaciones"; the slash commands then go through ITS socket events (presence:set / dnd:set) on the
// caller's own socket, so auth, rate limits, jobs and broadcasts are exactly the ones the UI uses. Without it
// (stand-alone), this module keeps its own state: publicUser.away / publicUser.dndUntil (views.extendUser), a
// manually-away person is reported offline, bus 'user.dnd' {userId, until}, socket 'user:presence'.
const db = require('../../db');
const rt = require('../../core/realtime');
const access = require('../../core/access');
const bus = require('../../core/bus');
const jobs = require('../../core/jobs');
const { AppError } = require('../../core/util');

let nf = null; // ctx.notifications when present

const err = (m, code = 'bad_request', status = 400) => new AppError(m, { status, code });

// Call another feature's socket handler as this very socket (same wrapper: auth, session, rate limit, ack).
function relay(socket, event, data) {
  const fn = socket && typeof socket.listeners === 'function' ? socket.listeners(event)[0] : null;
  if (!fn) return Promise.reject(err('Abre Bizmerk para cambiar tu disponibilidad', 'unsupported'));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(err('No se pudo cambiar tu disponibilidad. Intenta de nuevo.', 'timeout', 503)), 5000);
    fn(data, (r) => {
      clearTimeout(t);
      if (r && r.error) reject(err(r.error, r.code || 'bad_request'));
      else resolve(r || {});
    });
  });
}

async function ownGet(userId) {
  const r = userId ? await db.get('SELECT manual_away, dnd_until FROM int_user_state WHERE user_id = ?', [userId]) : null;
  const dnd = r && r.dnd_until && r.dnd_until > Date.now() ? r.dnd_until : null;
  return { away: !!(r && r.manual_away), dndUntil: dnd };
}

// The notifications feature's helpers may be sync or async (it is converted separately): always await them.
async function get(userId) {
  if (!nf) return ownGet(userId);
  const p = (nf.prefsOf && (await nf.prefsOf(userId))) || {};
  const s = (nf.dndState && (await nf.dndState(userId))) || {};
  return { away: !!p.away, dndUntil: s.active ? (s.until || Number.MAX_SAFE_INTEGER) : null };
}
const isAway = async (userId) => (await get(userId)).away;
const isDnd = async (userId) => (nf && nf.isDnd ? !!(await nf.isDnd(userId)) : !!(await get(userId)).dndUntil);

async function upsert(userId, cols) {
  await db.tx(async () => {
    await db.run('INSERT INTO int_user_state (user_id) VALUES (?) ON CONFLICT DO NOTHING', [userId]);
    for (const [k, v] of Object.entries(cols)) await db.run(`UPDATE int_user_state SET ${k === 'away' ? 'manual_away' : 'dnd_until'} = ? WHERE user_id = ?`, [v, userId]);
  });
}

// Send an event to everyone allowed to see this person (same audience rules as core presence).
async function toAudience(userId, ev, payload) {
  rt.toWorkspaceMembers(ev, payload);
  const guests = await db.all("SELECT id FROM users WHERE role = 'guest' AND deactivated = 0");
  for (const g of guests) {
    if (g.id === userId || !rt.socketsOf(g.id).length) continue;
    if (await access.canSeeUser(await access.getUser(g.id), userId)) rt.toUser(g.id, ev, payload);
  }
  rt.toUser(userId, ev, payload);
}
const broadcastPresence = (userId, online) => toAudience(userId, 'presence:batch', [{ userId, online }]);
const broadcastState = async (userId) => { const s = await ownGet(userId); await toAudience(userId, 'user:presence', { userId, away: s.away, dndUntil: s.dndUntil }); };

/** @returns {Promise<void>} */
async function setAway(userId, away, socket) {
  if (nf) { await relay(socket, 'presence:set', { away: !!away }); return; }
  await upsert(userId, { away: away ? 1 : 0 });
  await broadcastPresence(userId, away ? false : rt.isOnline(userId));
  await broadcastState(userId);
}

/** @returns {Promise<number|null>} the effective "until" */
async function setDnd(userId, until, socket) {
  if (nf) {
    const u = await access.getUser(userId);
    const r = await relay(socket, 'dnd:set', until ? { until, ...(u && u.tz ? { tz: u.tz } : {}) } : { off: true });
    return r.dnd && r.dnd.active ? (r.dnd.until || until || null) : null;
  }
  await upsert(userId, { dnd: until || null });
  if (until) await jobs.schedule('integrations.dnd-end', until, { userId, until }, { dedupeKey: `dnd:${userId}` });
  else await jobs.cancel(`dnd:${userId}`);
  await bus.emit('user.dnd', { userId, until: until || null });
  await broadcastState(userId);
  return until || null;
}

function register(ctx) {
  nf = ctx.notifications || null;
  const { views, jobs: j } = ctx;
  j.define('integrations.dnd-end', async ({ userId, until }) => {
    // compare-and-clear in one statement: a newer /dnd (different until) is never cleared by an old job
    const r = await db.run('UPDATE int_user_state SET dnd_until = NULL WHERE user_id = ? AND dnd_until = ?', [userId, until]);
    if (!r.changes) return;
    await bus.emit('user.dnd', { userId, until: null });
    await broadcastState(userId);
  });
  if (nf) return; // the notifications feature publishes away / DND itself

  views.extendUser(async (viewer, out) => {
    if (!out.length) return;
    const ids = out.map((u) => u.id);
    const rows = await db.all('SELECT user_id, manual_away, dnd_until FROM int_user_state WHERE user_id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)]);
    if (!rows.length) return;
    const m = new Map(rows.map((r) => [r.user_id, r]));
    const now = Date.now();
    for (const u of out) {
      const r = m.get(u.id);
      if (!r) continue;
      if (r.manual_away) u.away = true;
      if (r.dnd_until && r.dnd_until > now) u.dndUntil = r.dnd_until;
    }
  });

  views.extendBootstrap(async (user, payload) => {
    if (!Array.isArray(payload.online) || !payload.online.length) return;
    const away = new Set((await db.all('SELECT user_id FROM int_user_state WHERE manual_away = 1')).map((r) => r.user_id));
    if (away.size) payload.online = payload.online.filter((id) => !away.has(id));
  });
}

module.exports = { register, get, isAway, isDnd, setAway, setDnd, delegated: () => !!nf };
