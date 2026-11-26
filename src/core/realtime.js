// Socket.IO layer. Rooms: 'u:<userId>' (all sockets of a user), 'c:<channelId>' (members of a conversation),
// 'p:<channelId>' (non-members previewing a public channel), 'ws' (every non-guest user).
// Presence is fanned out in batches every 2 s; guests only learn about people they can see.
// Emit helpers (toUser, toChannel…), room helpers (joinChannel, leaveChannel, previewChannel…) and refreshUsers are
// synchronous; everything that reads the database (syncRooms, sendChannels, emitChannel, userChanged, onlineIdsFor,
// bootstrapFor, isShownOnline, flushPresence) is async — await it. Socket handlers registered with on() may be async.
const { Server } = require('socket.io');
const db = require('../db');
const access = require('./access');
const views = require('./views');
const auth = require('./auth');
const http = require('./http');
const { limiter, AppError, isObj } = require('./util');

let io = null;
const online = new Map(); // userId -> number of connected sockets
const handlers = new Map(); // event -> { fn, opts }
const presenceQueue = new Map(); // userId -> online bool
let presenceTimer = null;
let usersTimer = null;
const usersPending = new Set(); // user ids that need a fresh 'users' list ('*' = everyone online)
const typingLast = new Map();
const floodLimiter = limiter({ max: 400, windowMs: 10e3 });
const eventLimiters = new Map();

function init(server) {
  io = new Server(server, {
    maxHttpBufferSize: 1e6,
    pingInterval: 25000,
    pingTimeout: 20000,
    // Cross-site WebSocket hijacking defense: the Origin (when present) must be this server.
    allowRequest: (req, cb) => cb(null, http.originAllowed(req)),
  });
  io.use(auth.socketAuth);
  io.on('connection', onConnection);
  presenceTimer = setInterval(() => { void flushPresence(); }, 2000);
  presenceTimer.unref?.();
  return io;
}

// ---------- emit helpers ----------
const toUser = (userId, ev, payload) => io && io.to(`u:${userId}`).emit(ev, payload);
const toUsers = (ids, ev, payload) => { if (io && ids && ids.length) io.to([...new Set(ids)].map((id) => `u:${id}`)).emit(ev, payload); };
const chId = (c) => (typeof c === 'string' ? c : c && c.id);
function toChannel(channel, ev, payload, { exceptUser } = {}) {
  if (!io) return;
  const id = chId(channel);
  let op = io.to([`c:${id}`, `p:${id}`]);
  if (exceptUser) op = op.except(`u:${exceptUser}`);
  op.emit(ev, payload);
}
const toWorkspaceMembers = (ev, payload) => io && io.to('ws').emit(ev, payload);
const toAll = (ev, payload) => io && io.emit(ev, payload);

function socketsOf(userId) {
  if (!io) return [];
  const ids = io.sockets.adapter.rooms.get(`u:${userId}`);
  return ids ? [...ids].map((sid) => io.sockets.sockets.get(sid)).filter(Boolean) : [];
}

// Recompute the rooms of every socket of a user from the database (membership / role changes).
async function syncRooms(userId) {
  if (!socketsOf(userId).length) return;
  const u = await access.getUser(userId);
  const want = u && access.isActive(u) ? new Set((await access.memberChannelIds(u)).map((id) => `c:${id}`)) : null;
  const guest = access.isGuest(u);
  // previews this user may keep (decided before touching any socket, so the room changes below happen at once)
  const keepPreview = new Map();
  if (want && !guest) {
    for (const s of socketsOf(userId)) {
      for (const r of s.rooms) if (r.startsWith('p:') && !keepPreview.has(r)) keepPreview.set(r, await access.canSeeChannel(u, r.slice(2)));
    }
  }
  const socks = socketsOf(userId);
  if (!socks.length) return;
  if (!want) { socks.forEach((s) => s.disconnect(true)); return; }
  for (const s of socks) {
    for (const r of [...s.rooms]) {
      if (r.startsWith('c:') && !want.has(r)) s.leave(r);
      if (r.startsWith('p:') && (guest || keepPreview.get(r) !== true)) s.leave(r);
    }
    s.join([...want]);
    if (guest) s.leave('ws'); else s.join('ws');
  }
}
function joinChannel(userIds, channelId) { for (const id of [].concat(userIds)) socketsOf(id).forEach((s) => { s.join(`c:${channelId}`); s.leave(`p:${channelId}`); }); }
function leaveChannel(userIds, channelId) { for (const id of [].concat(userIds)) socketsOf(id).forEach((s) => s.leave(`c:${channelId}`)); }
// A non-member previewing a public channel receives its live messages (one preview per socket).
function previewChannel(socket, channelId) {
  for (const r of [...socket.rooms]) if (r.startsWith('p:') && r !== `p:${channelId}`) socket.leave(r);
  socket.join(`p:${channelId}`);
}
function clearPreview(channelId) { io && io.in(`p:${channelId}`).socketsLeave(`p:${channelId}`); }
function disconnectUser(userId) { io && io.in(`u:${userId}`).disconnectSockets(true); }
function disconnectSession(hash) { for (const [, s] of io ? io.sockets.sockets : []) if (s.data.sessionHash === hash) s.disconnect(true); }

// ---------- channel / user fan-out ----------
// Send the full visible conversation list to users (after their visibility changed).
async function sendChannels(userIds) {
  for (const id of [].concat(userIds)) {
    if (!socketsOf(id).length) continue;
    const u = await access.getUser(id);
    if (u) toUser(id, 'channels', await views.visibleChannels(u));
  }
}

// A conversation changed: every user who can see it gets its fresh per-user view ('channel:updated').
// `fullFor` users (whose visibility changed) get the whole list instead; `removedFor` get 'channel:removed'.
async function emitChannel(channel, { fullFor = [], removedFor = [] } = {}) {
  if (!io) return;
  const ch = typeof channel === 'string' ? await access.getChannel(channel) : channel;
  if (!ch || !io) return;
  const full = new Set(fullFor);
  for (const id of removedFor) { toUser(id, 'channel:removed', { id: ch.id }); full.add(id); }
  for (const uid of await access.channelAudienceIds(ch)) {
    if (full.has(uid) || !socketsOf(uid).length) continue;
    const u = await access.getUser(uid);
    if (u) toUser(uid, 'channel:updated', await views.chView(u, ch));
  }
  await sendChannels([...full]);
}

// A user's profile / status / role changed (or a user was created): everyone who can see them gets 'user:updated'
// with the fresh publicUser (as seen by them). Visibility changes for guests go through refreshUsers(ids).
async function userChanged(userId) {
  if (!io) return;
  const u = await access.getUser(userId);
  if (!u || !io) return;
  const pub = async (viewer) => (await views.userViews(viewer, [u]))[0]; // publicUser + feature extensions (e.g. DND)
  toWorkspaceMembers('user:updated', await pub({ id: '', role: 'member' }));
  for (const g of await onlineGuests()) {
    if (g.id !== userId && (await access.canSeeUser(g, userId))) toUser(g.id, 'user:updated', await pub(g));
  }
  toUser(userId, 'user:updated', await pub(u));
}
// Send fresh, filtered 'users' lists (debounced) to these users ('*' = everyone online). Synchronous: it only schedules.
function refreshUsers(ids = '*') {
  if (ids === '*') usersPending.add('*'); else [].concat(ids).forEach((id) => usersPending.add(id));
  if (usersTimer) return;
  usersTimer = setTimeout(() => {
    flushUsers().catch((e) => { if (io && db.isOpen) console.error('[realtime] users', e); });
  }, 400);
  usersTimer.unref?.();
}
async function flushUsers() {
  usersTimer = null;
  const all = usersPending.has('*');
  const ids = all ? [...online.keys()] : [...usersPending].filter((id) => online.has(id));
  usersPending.clear();
  for (const id of ids) {
    if (!io || !db.isOpen) return;
    const u = await access.getUser(id);
    if (u) toUser(id, 'users', await views.visibleUsers(u));
  }
}

// ---------- presence ----------
async function onlineGuests() {
  const ids = [...online.keys()];
  if (!ids.length) return [];
  return db.all(`SELECT ${access.USER_COLS} FROM users WHERE role = 'guest' AND id IN (SELECT value FROM bz_each(?))`, [JSON.stringify(ids)]);
}
async function onlineIdsFor(user) {
  const connected = [...online.keys()];
  const shown = await Promise.all(connected.map((id) => isShownOnline(id)));
  const ids = connected.filter((_, i) => shown[i]);
  if (!access.isGuest(user)) return ids;
  const vis = new Set(await access.visibleUserIds(user));
  return ids.filter((id) => vis.has(id));
}
function queuePresence(userId, isOn) {
  presenceQueue.set(userId, isOn);
}
let presenceBusy = null;
// Never throws (called from a timer).
async function flushPresence() {
  if (presenceBusy) return presenceBusy;
  if (!io || !presenceQueue.size) return undefined;
  presenceBusy = (async () => {
    const queued = [...presenceQueue];
    presenceQueue.clear();
    const changes = [];
    for (const [userId, isOn] of queued) changes.push({ userId, online: !!isOn && (await isShownOnline(userId)) });
    if (!io) return;
    toWorkspaceMembers('presence:batch', changes);
    for (const g of await onlineGuests()) {
      const vis = new Set(await access.visibleUserIds(g));
      const mine = changes.filter((c) => vis.has(c.userId));
      if (!mine.length) continue;
      toUser(g.id, 'presence:batch', mine);
    }
  })().catch((e) => { if (io && db.isOpen) console.error('[realtime] presence', e); })
    .finally(() => { presenceBusy = null; });
  return presenceBusy;
}
const isOnline = (userId) => online.has(userId);
// Features may show a connected user as away (notifications: auto-away after inactivity / manual "ausente"):
// setPresenceFilter(fn(userId) -> false = away; may be async). isOnline() keeps meaning "connected".
let presenceFilter = null;
function setPresenceFilter(fn) { presenceFilter = typeof fn === 'function' ? fn : null; }
async function isShownOnline(userId) {
  if (!online.has(userId)) return false;
  try { return !presenceFilter || (await presenceFilter(userId)) !== false; } catch { return true; }
}

// ---------- typing (throttled: one relay per user/conversation every 2 s) ----------
function typing(user, channelId, parentId) {
  const key = `${user.id}|${channelId}|${parentId || ''}`;
  const now = Date.now();
  if ((typingLast.get(key) || 0) > now - 2000) return;
  typingLast.set(key, now);
  if (typingLast.size > 5000) for (const [k, t] of typingLast) if (t < now - 10000) typingLast.delete(k);
  if (io) io.to(`c:${channelId}`).except(`u:${user.id}`).emit('typing', { channelId, parentId: parentId || null, userId: user.id });
}

// ---------- handlers ----------
// on(event, handler(user, data, ack, socket), { rateLimit: {max, windowMs} | number (per 10 s) })
// The handler may call ack() itself or return a value (sync or async) that becomes the ack payload.
// Thrown AppErrors reach the client as {error: 'mensaje', code}; anything else as a generic Spanish error.
function on(event, fn, opts = {}) {
  handlers.set(event, { fn, opts });
  if (io) for (const [, s] of io.sockets.sockets) attach(s, event);
}

function limiterFor(event, rl) {
  if (!rl) return null;
  const cfg = typeof rl === 'number' ? { max: rl, windowMs: 10e3 } : rl;
  let l = eventLimiters.get(event);
  if (!l) { l = limiter(cfg); eventLimiters.set(event, l); }
  return l;
}

function attach(socket, event) {
  if (socket.data.attached?.has(event)) return;
  (socket.data.attached = socket.data.attached || new Set()).add(event);
  socket.on(event, async (data, ack) => {
    if (typeof data === 'function' && ack === undefined) { ack = data; data = {}; }
    let acked = false;
    const reply = (v) => { if (acked) return; acked = true; if (typeof ack === 'function') ack(v === undefined ? { ok: true } : v); };
    const entry = handlers.get(event);
    if (!entry) return reply({ error: 'Acción desconocida', code: 'unknown_event' });
    try {
      const u = await access.getUser(socket.data.userId);
      const sessionOk = !!socket.data.sessionHash && !!(await db.get('SELECT 1 AS x FROM sessions WHERE token_hash = ?', [socket.data.sessionHash]));
      if (!u || !access.isActive(u) || !sessionOk) { reply({ error: 'Tu sesión terminó. Vuelve a iniciar sesión.', code: 'unauthorized' }); socket.disconnect(true); return; }
      if (floodLimiter(socket.id)) return reply({ error: 'Vas muy rápido, espera un momento', code: 'rate_limited' });
      const l = limiterFor(event, entry.opts.rateLimit);
      if (l && l(u.id)) return reply({ error: 'Vas muy rápido, espera un momento', code: 'rate_limited' });
      const out = await entry.fn(u, isObj(data) ? data : {}, reply, socket);
      if (out !== undefined) reply(out);
    } catch (e) {
      if (e && e.expose) reply({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      else { console.error(`[socket ${event}]`, e); reply({ error: 'Algo salió mal en el servidor. Intenta de nuevo.', code: 'server_error' }); }
    }
  });
}

// ---------- connection ----------
async function bootstrapFor(user) {
  const payload = {
    me: views.publicUser(user, user),
    workspace: await db.getSetting('workspace', null),
    users: await views.visibleUsers(user),
    channels: await views.visibleChannels(user),
    online: await onlineIdsFor(user),
  };
  await views.runBootstrap(user, payload);
  return payload;
}

async function onConnection(socket) {
  // Synchronous part first (like before): the user's own room, presence count and event handlers (they re-check the
  // user and session on every event), so nothing sent while the database work below runs is lost.
  const userId = socket.data.userId;
  if (!userId) { socket.disconnect(true); return; }
  socket.join(`u:${userId}`);
  const n = (online.get(userId) || 0) + 1;
  online.set(userId, n);
  if (n === 1) queuePresence(userId, true);
  for (const ev of handlers.keys()) attach(socket, ev);
  socket.on('disconnect', () => {
    const left = (online.get(userId) || 1) - 1;
    if (left <= 0) { online.delete(userId); queuePresence(userId, false); } else online.set(userId, left);
  });
  try {
    const u = await access.getUser(userId);
    if (!u) { socket.disconnect(true); return; }
    if (socket.disconnected) return;
    if (!access.isGuest(u)) socket.join('ws');
    const rooms = (await access.memberChannelIds(u)).map((id) => `c:${id}`);
    if (socket.disconnected) return;
    socket.join(rooms);
    const boot = await bootstrapFor(u);
    if (!socket.disconnected) socket.emit('bootstrap', boot);
  } catch (e) {
    if (io && db.isOpen) console.error('[bootstrap]', e);
  }
}
function close() {
  clearInterval(presenceTimer);
  clearTimeout(usersTimer);
  usersTimer = null;
  usersPending.clear();
  presenceQueue.clear();
  if (io) { io.disconnectSockets(true); io.close(); }
  io = null;
  online.clear();
}

module.exports = {
  init, on, get io() { return io; }, toUser, toUsers, toChannel, toWorkspaceMembers, toAll, socketsOf, syncRooms, joinChannel,
  leaveChannel, previewChannel, clearPreview, disconnectUser, disconnectSession, sendChannels, emitChannel, userChanged, refreshUsers,
  isOnline, onlineIdsFor, typing, bootstrapFor, close, flushPresence, AppError, setPresenceFilter, isShownOnline, queuePresence,
};
