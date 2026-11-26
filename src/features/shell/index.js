// Feature #14 — shell: per-person preferences (themes, density, language, accessibility, mark-as-read, Enter key,
// privacy, onboarding), "Todos los no leídos" data, "marcar todo como leído" and the PWA service worker route.
//
// Socket events (ack):
//   prefs:get                         -> {prefs}
//   prefs:set {prefs: {...partial}}   -> {prefs}      (other devices of the same person get 'prefs:updated')
//   prefs:reset {keys?: string[]}     -> {prefs}
//   unreads:list {perChannel?}        -> {channels: [{channelId, lastReadAt, unread, mentions, messages, hasMore}]}
//   unreads:markAll                   -> {ok, count}   (every conversation of the person marked as read)
// HTTP:
//   GET  /api/prefs  -> {prefs}          POST /api/prefs {prefs} -> {prefs}
//   GET  /sw.js      -> service worker (scope '/')
// Bootstrap: payload.prefs.
const fs = require('fs');
const path = require('path');
const P = require('./prefs');

async function register(ctx) {
  const { app, db, on, rt, views, access, auth, util, config, bus } = ctx;
  const { AppError } = util;
  const fail = (msg) => { throw new AppError(msg, { code: 'bad_prefs' }); };

  // ------------------------------------------------------------------ storage (+ small in-memory cache)
  const cache = new Map();
  async function getPrefs(userId) {
    if (cache.has(userId)) return cache.get(userId);
    const row = await db.get('SELECT prefs FROM user_prefs WHERE user_id = ?', [userId]);
    const p = P.normalize(util.parseJson(row && row.prefs, {}));
    cache.set(userId, p);
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return p;
  }
  async function savePrefs(userId, next) {
    const clean = P.normalize(next);
    // Store only what differs from the defaults so new defaults reach people who never changed a setting.
    const diff = {};
    for (const [k, v] of Object.entries(clean)) if (JSON.stringify(v) !== JSON.stringify(P.DEFAULTS[k])) diff[k] = v;
    await db.run(`INSERT INTO user_prefs (user_id, prefs, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`, [userId, JSON.stringify(diff), Date.now()]);
    cache.set(userId, clean);
    return clean;
  }

  const TZ_KEYS = ['tz', 'tzAuto', 'detectedTz', 'showLocalTime'];
  // Keep users.tz (what other people see on the profile) in sync with the privacy + timezone preferences.
  async function syncPublicTz(user, prefs) {
    const want = prefs.showLocalTime ? P.publicTz(prefs) : '';
    if (prefs.showLocalTime && !want) return; // unknown yet: keep whatever we had
    const r = await db.run('UPDATE users SET tz = ? WHERE id = ? AND tz IS DISTINCT FROM ?', [want, user.id, want]);
    if (r.changes) await rt.userChanged(user.id);
  }

  // Other features react to the settings they enforce (e.g. messages: read receipts).
  async function changed(user, before, next) {
    const keys = Object.keys(next).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(next[k]));
    if (keys.length) await bus.emit('prefs.changed', { user, prefs: next, keys });
  }

  async function applyPatch(user, input, socket) {
    const patch = P.validatePatch(input, fail);
    if (!Object.keys(patch).length) return getPrefs(user.id);
    const before = await getPrefs(user.id);
    const next = await savePrefs(user.id, { ...before, ...patch });
    if (TZ_KEYS.some((k) => k in patch)) await syncPublicTz(user, next);
    await changed(user, before, next);
    // Other devices / tabs of the same person follow along (theme, density, language...).
    if (socket) socket.to(`u:${user.id}`).emit('prefs:updated', next);
    else rt.toUser(user.id, 'prefs:updated', next);
    return next;
  }

  views.extendBootstrap(async (user, payload) => { payload.prefs = await getPrefs(user.id); });

  // Privacidad › "Mostrar cuando estoy escribiendo": enforced on the server too (a modified client can't leak it).
  if (typeof rt.typing === 'function' && !rt.typing.__shellWrapped) {
    const relay = rt.typing;
    // rt.typing stays synchronous: cached prefs decide at once; otherwise they are loaded and the relay follows.
    const wrapped = function typing(user, ...rest) {
      if (!user || !user.id) return relay.call(this, user, ...rest);
      if (cache.has(user.id)) return cache.get(user.id).shareTyping ? relay.call(this, user, ...rest) : undefined;
      void getPrefs(user.id).then((p) => { if (p.shareTyping) relay.call(this, user, ...rest); }).catch((e) => console.error('[shell typing]', e.message));
      return undefined;
    };
    wrapped.__shellWrapped = true;
    rt.typing = wrapped;
  }

  // ------------------------------------------------------------------ socket
  on('prefs:get', async (user) => ({ prefs: await getPrefs(user.id) }));

  on('prefs:set', async (user, data, ack, socket) => ({ prefs: await applyPatch(user, data.prefs, socket) }), { rateLimit: { max: 60, windowMs: 10e3 } });

  on('prefs:reset', async (user, data, ack, socket) => {
    let keys = Object.keys(P.DEFAULTS).filter((k) => !['detectedTz', 'tourDone', 'tipsDismissed', 'lang'].includes(k));
    if (Array.isArray(data.keys)) keys = data.keys.filter((k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(P.DEFAULTS, k));
    const cur = await getPrefs(user.id);
    const next = { ...cur };
    for (const k of keys) next[k] = P.DEFAULTS[k];
    const saved = await savePrefs(user.id, next);
    if (keys.some((k) => TZ_KEYS.includes(k))) await syncPublicTz(user, saved);
    await changed(user, cur, saved);
    socket.to(`u:${user.id}`).emit('prefs:updated', saved);
    return { prefs: saved };
  }, { rateLimit: { max: 10, windowMs: 10e3 } });

  // "Todos los no leídos": unread top-level messages (and replies also sent to the channel) of every conversation
  // the person is a MEMBER of — never of channels they merely can see. Muted conversations are skipped (Slack).
  const hasChannelPrefs = !!(await db.get("SELECT to_regclass('channel_prefs') IS NOT NULL AS x"))?.x;
  on('unreads:list', async (user, data) => {
    const per = Math.min(Math.max(Number(data.perChannel) || 30, 1), 100);
    const mutedJoin = hasChannelPrefs
      ? "LEFT JOIN channel_prefs cp ON cp.user_id = cm.user_id AND cp.channel_id = cm.channel_id" : '';
    const mutedCond = hasChannelPrefs ? 'AND COALESCE(cp.muted, 0) = 0' : '';
    const rows = await db.all(`SELECT cm.channel_id, cm.last_read_at FROM channel_members cm
      JOIN channels c ON c.id = cm.channel_id ${mutedJoin}
      WHERE cm.user_id = ? AND c.archived = 0 ${mutedCond}
        AND EXISTS (SELECT 1 FROM messages m WHERE m.channel_id = cm.channel_id AND m.created_at > cm.last_read_at AND m.deleted = 0
          AND m.system = 0 AND (m.user_id IS NULL OR m.user_id <> cm.user_id) AND (m.parent_id IS NULL OR m.also_in_channel = 1))
      ORDER BY c.last_message_at DESC LIMIT 60`, [user.id]);
    const out = [];
    for (const r of rows) {
      const msgs = await db.all(`SELECT * FROM messages WHERE channel_id = ? AND created_at > ? AND deleted = 0 AND system = 0
          AND (user_id IS NULL OR user_id <> ?) AND (parent_id IS NULL OR also_in_channel = 1)
          ORDER BY created_at DESC, seq DESC LIMIT ?`, [r.channel_id, r.last_read_at, user.id, per + 1]);
      const hasMore = msgs.length > per;
      const list = msgs.slice(0, per).reverse();
      const ch = await access.getChannel(r.channel_id);
      const view = await views.chView(user, ch);
      out.push({
        channelId: r.channel_id, lastReadAt: r.last_read_at, unread: view ? view.unread : 0, mentions: view ? view.mentions : 0,
        messages: await views.messageViews(list), hasMore,
      });
    }
    return { channels: out };
  }, { rateLimit: { max: 20, windowMs: 10e3 } });

  // Shift+Esc: mark every conversation as read.
  on('unreads:markAll', async (user) => {
    const now = Date.now();
    const r = await db.run('UPDATE channel_members SET last_read_at = ? WHERE user_id = ? AND last_read_at < ?', [now, user.id, now]);
    await rt.sendChannels([user.id]);
    return { ok: true, count: r.changes };
  }, { rateLimit: { max: 10, windowMs: 10e3 } });

  // ------------------------------------------------------------------ HTTP
  app.get('/api/prefs', auth.requireAuth, async (req, res) => {
    const prefs = await getPrefs(req.user.id);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ prefs });
  });
  app.post('/api/prefs', auth.requireAuth, ctx.http.handler(async (req) => ({ prefs: await applyPatch(req.user, req.body && req.body.prefs, null) })));

  // Service worker at the site root so its scope covers the whole app. Never cached by the HTTP cache.
  const swFile = path.join(config.PUBLIC_DIR, 'js', 'features', 'shell', 'sw.js');
  app.get('/sw.js', (req, res) => {
    fs.readFile(swFile, 'utf8', (err, src) => {
      if (err) return res.status(404).type('text/plain').send('');
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Service-Worker-Allowed', '/');
      res.send(src);
    });
  });

  // Account removal wipes the cache entry (rows go away through ON DELETE CASCADE).
  ctx.bus.on?.('user.deleted', ({ userId } = {}) => cache.delete(userId));

  // Exposed for other features (e.g. huddles reading huddleMuteOnJoin, notifications reading lang).
  // async: await ctx.prefs.get(userId) / await ctx.prefs.set(userId, patch)
  ctx.prefs = { get: getPrefs, set: async (userId, patch) => applyPatch(await access.getUser(userId), patch, null), DEFAULTS: P.DEFAULTS };
}

module.exports = { register };
