// Feature #05 — Presencia, estados, notificaciones, Actividad, recordatorios y mensajes programados.
//
//   prefs.js      notification preferences, "Pausar notificaciones" (snooze) and notification schedule (DND)
//   presence.js   active / away (auto after 10 min idle, manual "ausente") plugged into core presence fan-out
//   delivery.js   Slack notification rules, Actividad feed, socket 'notify' + Web Push delivery
//   push.js       VAPID keys (generated once, stored in settings) + push subscriptions
//   reminders.js  /recordar · /remind, "Recordarme sobre esto", recurring reminders, Bizmerk Bot DMs
//   scheduled.js  mensajes programados
//
// Socket events (ack; errors {error:'mensaje', code}):
//   status {status:{emoji,text,expiresAt}|null}          -> {ok, me}
//   presence:set {away}                                  -> {ok, away}
//   presence:activity {active?, visible?}                -> {ok, active}
//   dnd:set {preset:'30m'|'1h'|'2h'|'tomorrow'|'nextweek' | until | minutes | off:true, tz?} -> {dnd}
//   notify:prefs:get                                     -> {prefs, dnd, channelPrefs}
//   notify:prefs:set {prefs:{level, threadReplies, keywords, sound, pushEnabled, pushDelay, schedule, tz}} -> {prefs, dnd}
//   notify:channel {channelId, level?, ignoreBroadcasts?} -> {channelId, level, ignoreBroadcasts}
//   notify:test                                          -> {ok, push}
//   push:key -> {publicKey} · push:subscribe {subscription} · push:unsubscribe {endpoint}
//   activity:list {tab, unreadOnly, before, limit}       -> {items, hasMore, unread}
//   activity:read {ids | all, tab | channelId}           -> {ok, unread}      activity:unread {id}
//   reminder:command {text, tz} -> {ok, reminder, when} | {help} | {list}
//   reminder:create {text, at, recurrence, targetType:'me'|'user'|'channel', targetId, messageId, tz} -> {reminder}
//   reminder:list · reminder:complete {id} · reminder:reopen {id} · reminder:snooze {id, preset|minutes|until} · reminder:delete {id}
//   scheduled:list {channelId?} · scheduled:create {channelId, text, parentId, alsoInChannel, files, sendAt}
//   scheduled:update {id, text?, sendAt?} · scheduled:send {id} · scheduled:delete {id}
// Server -> client: notify, notify:retract, notify:state, activity:new, activity:read, activity:removed,
//   reminders:changed, scheduled:changed (+ core user:updated with dnd / dndUntil, presence:batch).
// HTTP: GET /api/push/key · POST /api/push/subscribe · POST /api/push/unsubscribe
// Bootstrap: payload.notifications = {prefs, dnd, channelPrefs, activity, reminders, scheduled, push}
//
// ctx.notifications (for other features) — every function is async (returns a Promise): isDnd, dndState, isActive,
// prefsOf, notify, createReminder. registerThreadFollowers(fn) is sync (fn may be async).
const { createPrefs } = require('./prefs');
const { createPresence } = require('./presence');
const { createPush } = require('./push');
const { createDelivery } = require('./delivery');
const { createReminders } = require('./reminders');
const { createScheduled } = require('./scheduled');
const tzu = require('./tz');

function register(ctx) {
  const { on, db, rt, jobs, access, views, bus, app, auth, util, config } = ctx;
  const { AppError } = util;
  const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });

  const prefs = createPrefs({ db, util, ctx });
  const presence = createPresence({ ctx, prefs });
  const push = createPush({ db, util, config });
  const delivery = createDelivery({ ctx, prefs, presence, push });
  const reminders = createReminders({ ctx, prefs });
  const scheduled = createScheduled({ ctx, reminders });

  // ------------------------------------------------------------------ DND state + transitions
  async function dndView(userId) {
    const p = await prefs.get(userId);
    const s = await prefs.dndState(userId, Date.now(), p);
    return { active: s.active, until: s.until, snoozed: s.snoozed, scheduled: s.scheduled, snoozeUntil: p.snoozeUntil };
  }
  async function scheduleDndJob(userId) {
    const s = await prefs.dndState(userId);
    if (s.nextChange) await jobs.schedule('dnd.transition', s.nextChange + 500, { userId }, { dedupeKey: `dnd:${userId}` });
    else await jobs.cancel(`dnd:${userId}`);
  }
  async function dndChanged(userId) {
    await scheduleDndJob(userId);
    await rt.userChanged(userId);
    rt.toUser(userId, 'notify:state', { dnd: await dndView(userId), prefs: await prefView(userId) });
  }
  jobs.define('dnd.transition', async ({ userId }) => {
    const p = await prefs.get(userId);
    if (p.snoozeUntil && p.snoozeUntil <= Date.now()) await prefs.update(userId, { snoozeUntil: null });
    if (p.scheduleOffUntil && p.scheduleOffUntil <= Date.now()) await prefs.update(userId, { scheduleOffUntil: null });
    await dndChanged(userId);
  });

  async function prefView(userId) {
    const p = await prefs.get(userId);
    const { snoozeUntil, scheduleOffUntil, ...rest } = p;
    return rest;
  }

  // ------------------------------------------------------------------ view extensions
  views.extendUser(async (viewer, list) => {
    if (!list.length) return;
    const now = Date.now();
    const map = await prefs.getMany(list.map((u) => u.id));
    for (const u of list) {
      const p = map.get(u.id);
      let dnd = false; let until = null;
      if (p && p.snoozeUntil && p.snoozeUntil > now) { dnd = true; until = p.snoozeUntil; }
      if (!dnd && p && p.schedule && p.schedule.enabled) {
        const s = await prefs.dndState(u.id, now, p);
        dnd = s.active; until = s.until;
      }
      u.dnd = dnd;
      u.dndUntil = dnd ? until : null;
    }
  });

  views.extendChannel(async (user, list) => {
    const ids = list.filter((c) => c.isMember).map((c) => c.id);
    const map = ids.length ? new Map((await db.all(`SELECT channel_id, level, ignore_broadcasts FROM notify_channel_prefs
      WHERE user_id = ? AND channel_id IN (SELECT value FROM bz_each(?))`, [user.id, JSON.stringify(ids)])).map((r) => [r.channel_id, r])) : new Map();
    for (const c of list) {
      const r = map.get(c.id);
      c.notifyLevel = r ? r.level : 'default';
      c.ignoreBroadcasts = !!(r && r.ignore_broadcasts);
    }
  });

  views.extendBootstrap(async (user, payload) => {
    payload.notifications = {
      prefs: await prefView(user.id),
      dnd: await dndView(user.id),
      channelPrefs: await channelPrefsOf(user),
      activity: await delivery.counts(user),
      reminders: await reminders.listFor(user),
      scheduled: await scheduled.listFor(user),
      push: { publicKey: await push.publicKey(), devices: await push.count(user.id) },
    };
  });

  async function channelPrefsOf(user) {
    const out = {};
    for (const r of await db.all('SELECT channel_id, level, ignore_broadcasts FROM notify_channel_prefs WHERE user_id = ?', [user.id])) {
      if (await access.canSeeChannel(user, r.channel_id)) out[r.channel_id] = { level: r.level, ignoreBroadcasts: !!r.ignore_broadcasts };
    }
    return out;
  }

  // ------------------------------------------------------------------ bus
  // Database work only (Web Push, the slow part, is fired without waiting inside delivery).
  bus.on('message.created', (e) => delivery.onMessageCreated(e));
  bus.on('message.updated', (e) => delivery.onMessageUpdated(e));
  bus.on('message.deleted', (e) => delivery.onMessageDeleted(e));
  bus.on('reaction.added', (e) => delivery.onReaction(e, true));
  bus.on('reaction.removed', (e) => delivery.onReaction(e, false));
  bus.on('member.joined', (e) => delivery.onMemberJoined(e));
  bus.on('member.left', (e) => delivery.onMemberLeft(e));

  // ------------------------------------------------------------------ status (custom status)
  jobs.define('status.expire', async ({ userId, expiresAt }) => {
    const u = await access.getUser(userId);
    if (!u || u.status_expires_at !== expiresAt) return; // status changed since
    await db.run("UPDATE users SET status_emoji = '', status_text = '', status_expires_at = NULL WHERE id = ? AND status_expires_at = ?", [userId, expiresAt]);
    await rt.userChanged(userId);
  });

  // status {status: {emoji, text, expiresAt?, clear?} | null} -> {ok, me}
  on('status', async (user, { status }) => {
    let emoji = ''; let text = ''; let expiresAt = null; let clear = null;
    if (status && typeof status === 'object') {
      emoji = String(status.emoji || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 64);
      text = String(status.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 100);
      const exp = Number(status.expiresAt);
      if (Number.isFinite(exp) && exp > Date.now()) expiresAt = Math.floor(exp);
      if (typeof status.clear === 'string' && /^[a-z0-9_]{1,20}$/.test(status.clear)) clear = status.clear;
    }
    if (!emoji && !text) expiresAt = null;
    await db.run('UPDATE users SET status_emoji = ?, status_text = ?, status_expires_at = ? WHERE id = ?', [emoji, text, expiresAt, user.id]);
    if (expiresAt) await jobs.schedule('status.expire', expiresAt, { userId: user.id, expiresAt }, { dedupeKey: `status:${user.id}` });
    else await jobs.cancel(`status:${user.id}`);
    if (emoji || text) {
      await db.tx(async () => {
        const recent = (await prefs.get(user.id)).recentStatuses.filter((s) => !(s.emoji === emoji && s.text === text));
        await prefs.update(user.id, { recentStatuses: [{ emoji, text, clear }, ...recent].slice(0, 5) });
      });
    }
    await rt.userChanged(user.id);
    const me = await access.getUser(user.id);
    return { ok: true, me: (await views.userViews(me, [me]))[0], recentStatuses: (await prefs.get(user.id)).recentStatuses };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  on('status:recent:clear', async (user) => { await prefs.update(user.id, { recentStatuses: [] }); return { ok: true }; });

  // ------------------------------------------------------------------ presence
  on('presence:set', async (user, { away }) => {
    await presence.setAway(user.id, !!away);
    rt.toUser(user.id, 'notify:state', { prefs: await prefView(user.id), dnd: await dndView(user.id) });
    return { ok: true, away: !!away };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // ------------------------------------------------------------------ Pausar notificaciones
  on('dnd:set', async (user, d) => {
    const now = Date.now();
    if (d.tz !== undefined && d.tz && tzu.validTz(d.tz)) await prefs.update(user.id, { tz: d.tz });
    if (d.off) {
      // Resume: end the snooze and, if the schedule is pausing right now, ignore it until the next allowed window.
      await db.tx(async () => {
        const p = await prefs.get(user.id);
        const patch = { snoozeUntil: null };
        const probe = { ...p, snoozeUntil: null };
        const tz = await prefs.tzOf(user.id);
        if (probe.schedule.enabled && prefs.dndAt(probe, now, tz)) patch.scheduleOffUntil = prefs.nextChange(probe, now, tz);
        await prefs.update(user.id, patch);
      });
    } else {
      let until = null;
      if (d.preset) until = await prefs.presetUntil(user.id, String(d.preset), d.tz, now);
      else if (d.minutes !== undefined) { const n = Number(d.minutes); if (Number.isFinite(n) && n >= 1) until = now + n * 60e3; } else if (d.until !== undefined) until = Number(d.until);
      if (!Number.isFinite(until) || until <= now) throw err('Elige hasta cuándo pausar las notificaciones', 'bad_snooze');
      if (until > now + prefs.MAX_SNOOZE) throw err('Puedes pausar las notificaciones máximo 31 días', 'bad_snooze');
      await prefs.update(user.id, { snoozeUntil: Math.floor(until) });
    }
    await dndChanged(user.id);
    return { dnd: await dndView(user.id) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // ------------------------------------------------------------------ preferences
  on('notify:prefs:get', async (user) => ({ prefs: await prefView(user.id), dnd: await dndView(user.id), channelPrefs: await channelPrefsOf(user) }));

  on('notify:prefs:set', async (user, d, ack, socket) => {
    const patch = prefs.validatePatch(d.prefs);
    await prefs.update(user.id, patch);
    if ('schedule' in patch || 'tz' in patch) await dndChanged(user.id);
    else socket.to(`u:${user.id}`).emit('notify:state', { prefs: await prefView(user.id), dnd: await dndView(user.id) });
    return { prefs: await prefView(user.id), dnd: await dndView(user.id) };
  }, { rateLimit: { max: 60, windowMs: 60e3 } });

  // notify:channel {channelId, level?, ignoreBroadcasts?} — per-conversation override ("Notificaciones de este canal").
  on('notify:channel', async (user, d) => {
    const ch = await access.getChannel(String(d.channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
    if (d.level !== undefined && !prefs.CH_LEVELS.includes(d.level)) throw err('Nivel de notificaciones inválido');
    const { level, ignore } = await db.tx(async () => {
      const cur = (await db.get('SELECT level, ignore_broadcasts FROM notify_channel_prefs WHERE user_id = ? AND channel_id = ?', [user.id, ch.id])) || { level: 'default', ignore_broadcasts: 0 };
      let lv = cur.level; let ig = cur.ignore_broadcasts;
      if (d.level !== undefined) lv = d.level;
      if (d.ignoreBroadcasts !== undefined) ig = d.ignoreBroadcasts ? 1 : 0;
      if (lv === 'default' && !ig) await db.run('DELETE FROM notify_channel_prefs WHERE user_id = ? AND channel_id = ?', [user.id, ch.id]);
      else {
        await db.run(`INSERT INTO notify_channel_prefs (user_id, channel_id, level, ignore_broadcasts, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, channel_id) DO UPDATE SET level = excluded.level, ignore_broadcasts = excluded.ignore_broadcasts, updated_at = excluded.updated_at`,
        [user.id, ch.id, lv, ig, Date.now()]);
      }
      return { level: lv, ignore: ig };
    });
    rt.toUser(user.id, 'channel:updated', await views.chView(user, ch));
    return { channelId: ch.id, level, ignoreBroadcasts: !!ignore };
  }, { rateLimit: { max: 60, windowMs: 60e3 } });

  on('notify:test', async (user) => {
    const sent = await delivery.deliver(user.id, {
      kind: 'test', title: 'Bizmerk', body: '¡Así se verán tus notificaciones!', url: '/', tag: `test-${Date.now()}`,
    }, { force: true });
    return { ok: sent, push: await push.count(user.id) };
  }, { rateLimit: { max: 10, windowMs: 60e3 } });

  // ------------------------------------------------------------------ Web Push
  on('push:key', async () => ({ publicKey: await push.publicKey() }));
  on('push:subscribe', async (user, { subscription }, ack, socket) => {
    await push.subscribe(user, subscription, socket.handshake.headers['user-agent'], socket.data.sessionHash);
    return { ok: true, devices: await push.count(user.id) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });
  on('push:unsubscribe', async (user, { endpoint }) => ({ ok: await push.unsubscribe(user, endpoint), devices: await push.count(user.id) }));

  app.get('/api/push/key', auth.requireAuth, ctx.http.handler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return { publicKey: await push.publicKey() };
  }));
  app.post('/api/push/subscribe', auth.requireAuth, ctx.http.handler(async (req) => {
    await push.subscribe(req.user, req.body && req.body.subscription, req.headers['user-agent'], auth.currentSessionHash(req));
    return { ok: true, devices: await push.count(req.user.id) };
  }));
  app.post('/api/push/unsubscribe', auth.requireAuth, ctx.http.handler(async (req) => ({ ok: await push.unsubscribe(req.user, req.body && req.body.endpoint) })));

  // ------------------------------------------------------------------ Actividad
  on('activity:list', (user, d) => delivery.list(user, {
    tab: ['all', 'mentions', 'threads', 'reactions', 'invites'].includes(d.tab) ? d.tab : 'all', unreadOnly: !!d.unreadOnly, before: d.before, limit: d.limit,
  }), { rateLimit: { max: 60, windowMs: 10e3 } });
  on('activity:read', (user, d) => delivery.markRead(user, {
    ids: d.ids, all: !!d.all, tab: d.tab, channelId: d.channelId ? String(d.channelId) : undefined,
  }), { rateLimit: { max: 60, windowMs: 10e3 } });
  on('activity:unread', (user, { id }) => delivery.markUnread(user, id));

  // ------------------------------------------------------------------ Recordatorios
  on('reminder:command', (user, d) => reminders.command(user, d), { rateLimit: { max: 30, windowMs: 60e3 } });
  on('reminder:create', async (user, d) => ({ reminder: await reminders.create(user, {
    text: d.text, at: d.at, recurrence: d.recurrence, targetType: d.targetType, targetId: d.targetId, messageId: d.messageId, tz: d.tz,
  }) }), { rateLimit: { max: 30, windowMs: 60e3 } });
  on('reminder:list', async (user) => ({ reminders: await reminders.listFor(user) }));
  on('reminder:complete', async (user, { id }) => ({ reminder: await reminders.complete(user, id) }), { rateLimit: { max: 60, windowMs: 60e3 } });
  on('reminder:reopen', async (user, { id }) => ({ reminder: await reminders.reopen(user, id) }), { rateLimit: { max: 60, windowMs: 60e3 } });
  on('reminder:snooze', async (user, d) => ({ reminder: await reminders.snooze(user, d) }), { rateLimit: { max: 60, windowMs: 60e3 } });
  on('reminder:delete', (user, { id }) => reminders.remove(user, id), { rateLimit: { max: 60, windowMs: 60e3 } });

  // ------------------------------------------------------------------ Mensajes programados
  on('scheduled:list', async (user, d) => ({ items: await scheduled.listFor(user, { channelId: d.channelId }) }));
  on('scheduled:create', async (user, d) => ({ ok: true, item: await scheduled.create(user, d) }), { rateLimit: { max: 30, windowMs: 60e3 } });
  on('scheduled:update', async (user, d) => ({ ok: true, item: await scheduled.update(user, d) }), { rateLimit: { max: 60, windowMs: 60e3 } });
  on('scheduled:send', (user, { id }) => scheduled.sendNow(user, id), { rateLimit: { max: 30, windowMs: 60e3 } });
  on('scheduled:delete', (user, { id }) => scheduled.remove(user, id), { rateLimit: { max: 60, windowMs: 60e3 } });

  // ------------------------------------------------------------------ API for other features (all async)
  ctx.notifications = {
    isDnd: (userId) => prefs.isDnd(userId),
    dndState: (userId) => dndView(userId),
    isActive: (userId) => presence.activeNow(userId),
    prefsOf: (userId) => prefView(userId),
    // notify(userId, {title, body, url, tag, kind, channelId?}) — respects "Pausar notificaciones".
    notify: (userId, n) => delivery.deliver(userId, { kind: 'app', ...n }),
    registerThreadFollowers: (fn) => delivery.registerThreadFollowers(fn),
    createReminder: (user, o) => reminders.create(user, o),
    _push: push, // tests
    _delivery: delivery,
  };
}

module.exports = { register };
