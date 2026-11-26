// Who gets notified about what (Slack rules), the Actividad feed and delivery (socket 'notify' + Web Push).
//
// Actividad items (never for conversations the person cannot see):
//   mention  — @persona, @grupo, @channel / @everyone (all members), @here (active members), keywords
//   thread   — replies in threads the person follows (started, replied, was mentioned) — one item per thread
//   reaction — reactions to the person's messages
//   invite   — someone added the person to a channel
// Notifications (socket 'notify' → toast / browser notification; Web Push when no tab is on screen) follow the
// person's level (global or per conversation), mute, "Pausar notificaciones", the notification schedule and the
// sender's "Enviar sin notificar".
// Everything that reads the database is async; Web Push (network) is fired without waiting (sendPush).
const KIND_TABS = { mentions: ['mention'], threads: ['thread'], reactions: ['reaction'], invites: ['invite'] };

function createDelivery({ ctx, prefs, presence, push }) {
  const { db, access, rt, mentions, views, util, jobs, messages } = ctx;
  const threadFollowerResolvers = [];
  // channel_prefs (mute) belongs to 03 channels: probed once, lazily.
  let channelPrefsTable = null;
  async function hasChannelPrefs() {
    if (channelPrefsTable === null) {
      channelPrefsTable = !!(await db.get(`SELECT 1 AS x FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = 'channel_prefs'`));
    }
    return channelPrefsTable;
  }

  // ------------------------------------------------------------------ helpers
  const inList = (ids) => JSON.stringify([...ids]);
  const nameOf = (u) => (u && (u.display_name || u.name)) || 'Alguien';
  const isDmLike = (ch) => ch.type === 'dm' || ch.type === 'group';
  const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function keywordHit(keywords, plainNorm) {
    for (const k of keywords || []) {
      const w = norm(k).trim();
      if (!w) continue;
      if (new RegExp(`(?<![\\p{L}\\p{N}_])${escRe(w)}(?![\\p{L}\\p{N}_])`, 'u').test(plainNorm)) return k;
    }
    return null;
  }

  async function mutedSet(channelId, userIds) {
    if (!userIds.length || !(await hasChannelPrefs())) return new Set();
    return new Set((await db.all('SELECT user_id FROM channel_prefs WHERE channel_id = ? AND muted = 1 AND user_id IN (SELECT value FROM bz_each(?))',
      [channelId, inList(userIds)])).map((r) => r.user_id));
  }
  const isMuted = async (userId, channelId) => (await mutedSet(channelId, [userId])).has(userId);
  async function channelPrefsMap(channelId, userIds) {
    if (!userIds.length) return new Map();
    return new Map((await db.all('SELECT user_id, level, ignore_broadcasts FROM notify_channel_prefs WHERE channel_id = ? AND user_id IN (SELECT value FROM bz_each(?))',
      [channelId, inList(userIds)])).map((r) => [r.user_id, r]));
  }

  // Plain text of a message as a given person should see it (names of people / channels they cannot see stay hidden).
  // mentions.toPlain takes synchronous name functions, so the names are resolved first.
  async function plainFor(viewer, text) {
    const guest = access.isGuest(viewer);
    const tokens = mentions.parse(text);
    const users = new Map();
    for (const id of tokens.users) {
      const u = await access.getUser(id);
      users.set(id, u && (!guest || await access.canSeeUser(viewer, id)) ? nameOf(u) : 'usuario');
    }
    const chans = new Map();
    for (const id of tokens.channels) {
      const c = await access.getChannel(id);
      chans.set(id, c && await access.canSeeChannel(viewer, c) ? c.name : 'canal');
    }
    const s = mentions.toPlain(text, {
      userName: (id) => users.get(id) || 'usuario',
      channelName: (id) => chans.get(id) || 'canal',
      groupName: () => 'grupo',
    });
    return s
      .replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, '$2').replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
      .replace(/```[\s\S]*?```/g, (m) => m.slice(3, -3)).replace(/[*_~`]/g, '')
      .replace(/\s+/g, ' ').trim();
  }
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const permalink = (m) => `/c/${encodeURIComponent(m.channelId)}/p/${encodeURIComponent(m.id)}${m.parentId ? `?thread=${encodeURIComponent(m.parentId)}` : ''}`;

  async function groupLabel(ch, viewer) {
    const names = (await db.all(`SELECT u.id, u.name, u.display_name FROM channel_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.channel_id = ? AND cm.user_id <> ? ORDER BY cm.joined_at, u.id LIMIT 4`, [ch.id, viewer.id])).map(nameOf);
    return names.length > 3 ? `${names.slice(0, 3).join(', ')}…` : names.join(', ');
  }

  async function composeFor(viewer, message, ch, sender, reason) {
    const who = sender ? nameOf(sender) : 'Bizmerk';
    let body = await plainFor(viewer, messages.displayText(message));
    if (!body && message.files && message.files.length) body = message.files.length > 1 ? `Compartió ${message.files.length} archivos` : `Compartió un archivo: ${message.files[0].name}`;
    if (!body) body = 'Mensaje nuevo';
    let title;
    if (ch.type === 'dm') { title = who; } else if (ch.type === 'group') { title = await groupLabel(ch, viewer); body = `${who}: ${body}`; } else { title = `#${ch.name}`; body = `${who}: ${body}`; }
    if (message.parentId) title = `${reason === 'thread' ? 'Respuesta en un hilo' : 'Hilo'} · ${title}`;
    return { title: clip(title, 80), body: clip(body, 240) };
  }

  // ------------------------------------------------------------------ activity
  async function itemViews(user, rows) {
    if (!rows.length) return [];
    const msgIds = new Set();
    for (const r of rows) { if (r.message_id) msgIds.add(r.message_id); if (r.parent_id) msgIds.add(r.parent_id); }
    const msgRows = msgIds.size ? await db.all('SELECT * FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [inList(msgIds)]) : [];
    const msgs = new Map((await views.messageViews(msgRows)).map((m) => [m.id, m]));
    const out = [];
    for (const r of rows) {
      const message = r.message_id ? msgs.get(r.message_id) || null : null;
      if (r.message_id && (!message || message.deleted)) continue;
      out.push({
        id: r.id, kind: r.kind, reason: r.reason || '', channelId: r.channel_id, messageId: r.message_id || null, parentId: r.parent_id || null,
        actorId: r.actor_id || null, emoji: r.emoji || null, count: r.count || 1, at: r.created_at, read: !!r.read_at,
        message, parent: r.parent_id ? msgs.get(r.parent_id) || null : null,
      });
    }
    return out;
  }

  async function counts(user) {
    const vis = access.visibleChannelsSql(user, 'a.channel_id');
    const rows = await db.all(`SELECT a.kind, COUNT(*) AS n FROM activity_items a
      LEFT JOIN messages m ON m.id = a.message_id
      WHERE a.user_id = ? AND a.read_at IS NULL AND ${vis.sql} AND (a.message_id IS NULL OR (m.id IS NOT NULL AND m.deleted = 0))
      GROUP BY a.kind`, [user.id, ...vis.params]);
    const c = { all: 0, mentions: 0, threads: 0, reactions: 0, invites: 0 };
    for (const r of rows) {
      c.all += r.n;
      const tab = Object.keys(KIND_TABS).find((t) => KIND_TABS[t].includes(r.kind));
      if (tab) c[tab] += r.n;
    }
    return c;
  }

  async function list(user, { tab = 'all', unreadOnly = false, before = null, limit = 30 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const vis = access.visibleChannelsSql(user, 'a.channel_id');
    const where = ['a.user_id = ?', vis.sql, '(a.message_id IS NULL OR (m.id IS NOT NULL AND m.deleted = 0))'];
    const params = [user.id, ...vis.params];
    if (KIND_TABS[tab]) { where.push('a.kind IN (SELECT value FROM bz_each(?))'); params.push(JSON.stringify(KIND_TABS[tab])); }
    if (unreadOnly) where.push('a.read_at IS NULL');
    if (before !== null && before !== undefined && Number.isFinite(Number(before))) { where.push('a.created_at < ?'); params.push(Number(before)); }
    // activity_items has no seq: ties on created_at are broken by id (stable).
    const rows = await db.all(`SELECT a.* FROM activity_items a LEFT JOIN messages m ON m.id = a.message_id
      WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC, a.id DESC LIMIT ?`, [...params, lim + 1]);
    const hasMore = rows.length > lim;
    return { items: await itemViews(user, rows.slice(0, lim)), hasMore, unread: await counts(user) };
  }

  async function markRead(user, { ids, all = false, tab = 'all', channelId } = {}) {
    const now = Date.now();
    let changes = 0;
    if (all) {
      const params = [now, user.id];
      let extra = '';
      if (KIND_TABS[tab]) { extra = ' AND kind IN (SELECT value FROM bz_each(?))'; params.push(JSON.stringify(KIND_TABS[tab])); }
      changes = (await db.run(`UPDATE activity_items SET read_at = ? WHERE user_id = ? AND read_at IS NULL${extra}`, params)).changes;
    } else if (channelId) {
      changes = (await db.run("UPDATE activity_items SET read_at = ? WHERE user_id = ? AND channel_id = ? AND read_at IS NULL AND kind IN ('mention','invite')", [now, user.id, String(channelId)])).changes;
    } else {
      const list = (Array.isArray(ids) ? ids : []).map(String).slice(0, 500);
      if (list.length) changes = (await db.run('UPDATE activity_items SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (SELECT value FROM bz_each(?))', [now, user.id, JSON.stringify(list)])).changes;
    }
    const unread = await counts(user);
    if (changes) rt.toUser(user.id, 'activity:read', { ids: all || channelId ? null : ids, all: !!all, tab, channelId: channelId || null, unread });
    return { ok: true, changes, unread };
  }

  async function markUnread(user, id) {
    const r = await db.run('UPDATE activity_items SET read_at = NULL WHERE user_id = ? AND id = ?', [user.id, String(id || '')]);
    const unread = await counts(user);
    if (r.changes) rt.toUser(user.id, 'activity:read', { ids: [], unread, unreadIds: [String(id)] });
    return { ok: !!r.changes, unread };
  }

  // Insert (or refresh) an activity item and tell the person's devices.
  async function addActivity(userId, { kind, reason = '', channelId, messageId = null, parentId = null, actorId = null, emoji = null, dedupe, at = Date.now() }) {
    const u = await access.getUser(userId);
    if (!u || u.is_bot || !access.isActive(u) || !(await access.canSeeChannel(u, channelId))) return null;
    const id = util.newId('act');
    if (kind === 'thread') {
      await db.run(`INSERT INTO activity_items (id, user_id, kind, reason, channel_id, message_id, parent_id, actor_id, emoji, count, dedupe, created_at, read_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
        ON CONFLICT(user_id, dedupe) DO UPDATE SET message_id = excluded.message_id, actor_id = excluded.actor_id, created_at = excluded.created_at,
          count = CASE WHEN activity_items.read_at IS NULL THEN activity_items.count + 1 ELSE 1 END, read_at = NULL`,
      [id, userId, kind, reason, channelId, messageId, parentId, actorId, emoji, dedupe, at]);
    } else if (kind === 'invite') {
      await db.run(`INSERT INTO activity_items (id, user_id, kind, reason, channel_id, message_id, parent_id, actor_id, emoji, dedupe, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, dedupe) DO UPDATE SET actor_id = excluded.actor_id, created_at = excluded.created_at, read_at = NULL`,
      [id, userId, kind, reason, channelId, messageId, parentId, actorId, emoji, dedupe, at]);
    } else {
      const r = await db.run(`INSERT INTO activity_items (id, user_id, kind, reason, channel_id, message_id, parent_id, actor_id, emoji, dedupe, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, [id, userId, kind, reason, channelId, messageId, parentId, actorId, emoji, dedupe, at]);
      if (!r.changes) return null;
    }
    const row = await db.get('SELECT * FROM activity_items WHERE user_id = ? AND dedupe = ?', [userId, dedupe]);
    const [item] = await itemViews(u, [row]);
    if (item) rt.toUser(userId, 'activity:new', { item, unread: await counts(u) });
    return item || null;
  }

  async function removeActivity(where, params, affectedSql, affectedParams) {
    const affected = (await db.all(affectedSql, affectedParams)).map((r) => r.user_id);
    if (!affected.length) return;
    await db.run(`DELETE FROM activity_items WHERE ${where}`, params);
    for (const uid of new Set(affected)) {
      const u = await access.getUser(uid);
      if (u) rt.toUser(uid, 'activity:removed', { where: null, unread: await counts(u) });
    }
  }

  // ------------------------------------------------------------------ delivery
  // Deliver one notification to one person: socket (toast / browser notification) and, when no tab of theirs is on
  // screen, Web Push. Resolves to false when suppressed (paused). Push itself is never awaited (network).
  async function deliver(userId, n, { force = false } = {}) {
    if (!force && await prefs.isDnd(userId)) return false;
    const p = await prefs.get(userId);
    const payload = { ...n, sound: p.sound, at: n.at || Date.now() };
    rt.toUser(userId, 'notify', payload);
    if (p.pushEnabled && await push.count(userId)) {
      const delay = p.pushDelay || 0;
      if (!presence.anyVisible(userId) && (!delay || !rt.isOnline(userId))) sendPush(userId, payload);
      else if (delay) await jobs.schedule('notify.push', Date.now() + delay * 60e3, { userId, payload }, { dedupeKey: `push:${userId}:${payload.tag || payload.messageId || payload.at}` });
    }
    return true;
  }
  function sendPush(userId, payload) {
    const data = { title: payload.title, body: payload.body, url: payload.url || '/', tag: payload.tag || payload.messageId || undefined, kind: payload.kind, channelId: payload.channelId || null, messageId: payload.messageId || null };
    void push.sendTo(userId, data).catch((e) => { if (db.isOpen) console.error('[notifications] push', e && e.message); });
  }
  jobs.define('notify.push', async ({ userId, payload }) => {
    if (!payload) return;
    if (presence.anyVisible(userId) || await prefs.isDnd(userId)) return;
    // Still allowed? (the message may have been deleted, or the person lost access, during the delay)
    if (payload.channelId) {
      const u = await access.getUser(userId);
      if (!u || !access.isActive(u) || !(await access.canSeeChannel(u, payload.channelId))) return;
    }
    if (payload.messageId) {
      const m = await db.get('SELECT deleted FROM messages WHERE id = ?', [payload.messageId]);
      if (!m || m.deleted) return;
    }
    if (payload.channelId && payload.at) { // already read on another device?
      const r = await db.get('SELECT last_read_at FROM channel_members WHERE channel_id = ? AND user_id = ?', [payload.channelId, userId]);
      if (!r || r.last_read_at >= payload.at) return;
    }
    sendPush(userId, payload);
  });

  // Followers of a thread: its author, everyone who replied, people mentioned in the parent (+ other features' rules).
  async function threadFollowers(parentId) {
    const p = await db.get('SELECT * FROM messages WHERE id = ?', [parentId]);
    if (!p) return new Set();
    const ids = new Set();
    if (p.user_id) ids.add(p.user_id);
    for (const id of util.parseJson(p.reply_users, [])) ids.add(id);
    for (const r of await db.all("SELECT user_id FROM message_mentions WHERE message_id = ? AND user_id NOT LIKE '!%'", [parentId])) ids.add(r.user_id);
    for (const fn of threadFollowerResolvers) {
      try {
        const res = (await fn(p)) || {};
        (res.follow || []).forEach((id) => ids.add(id));
        (res.unfollow || []).forEach((id) => ids.delete(id));
      } catch (e) { console.error('[notifications] thread followers', e); }
    }
    return ids;
  }

  // silent: "Enviar sin notificar" — Actividad and unread/mention counts as usual, but no notification at all.
  async function onMessageCreated({ message, channel, mentions: info, user: sender, silent = false }) {
    if (!message || !channel || message.system) return;
    const ch = channel;
    const senderId = message.userId;
    // tokens re-validated by the pipeline (info.direct): a raw token for someone the sender cannot see pings nobody
    const direct = new Set(info && Array.isArray(info.direct) ? info.direct : mentions.parse(message.text).users);
    const all = new Set((info && (info.resolvedUsers || info.users)) || []);
    const groupHit = new Set([...all].filter((id) => !direct.has(id)));
    const bc = { here: !!(info && info.here), channel: !!(info && info.channel), everyone: !!(info && info.everyone) };
    const isReply = !!message.parentId;
    const followers = isReply ? await threadFollowers(message.parentId) : new Set();

    const rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE is_bot = 0 AND deactivated = 0 AND id <> ?
      AND id IN (SELECT user_id FROM channel_members WHERE channel_id = ?)`, [senderId || '', ch.id]);
    if (!rows.length) return;
    const ids = rows.map((u) => u.id);
    const pmap = await prefs.getMany(ids);
    const cmap = await channelPrefsMap(ch.id, ids);
    const muted = await mutedSet(ch.id, ids);
    const now = Date.now();

    for (const u of rows) {
      if (!access.isActive(u) || !(await access.canSeeChannel(u, ch))) continue;
      const p = pmap.get(u.id);
      const cp = cmap.get(u.id);
      const isMutedHere = muted.has(u.id);
      const ignoreBc = !!(cp && cp.ignore_broadcasts);
      let reason = null;
      if (direct.has(u.id)) reason = 'user';
      else if (groupHit.has(u.id)) reason = 'group';
      else if (!ignoreBc && (bc.channel || bc.everyone)) reason = bc.everyone ? 'everyone' : 'channel';
      else if (!ignoreBc && bc.here && await presence.activeNow(u.id)) reason = 'here';
      let keyword = null;
      if (!reason && p.keywords.length && message.text) {
        // per person: names of people / channels they cannot see must never match their keywords
        keyword = keywordHit(p.keywords, norm(await plainFor(u, message.text)));
        if (keyword) reason = 'keyword';
      }
      const follower = isReply && followers.has(u.id);

      // ---- Actividad
      if (ch.type !== 'dm') {
        if (reason && !(isMutedHere && ['channel', 'everyone', 'here', 'keyword'].includes(reason))) {
          await addActivity(u.id, { kind: 'mention', reason, channelId: ch.id, messageId: message.id, parentId: message.parentId, actorId: senderId, dedupe: `m:${message.id}`, at: message.at });
        } else if (follower) {
          await addActivity(u.id, { kind: 'thread', channelId: ch.id, messageId: message.id, parentId: message.parentId, actorId: senderId, dedupe: `t:${message.parentId}`, at: message.at });
        }
      }

      // ---- Notification
      if (isMutedHere || silent) continue;
      const level = cp && cp.level !== 'default' ? cp.level : p.level;
      if (level === 'none') continue;
      let why = null;
      if (reason) why = reason === 'keyword' ? 'keyword' : 'mention';
      else if (isDmLike(ch) && (!isReply || message.alsoInChannel)) why = 'dm';
      else if (isReply && follower && (p.threadReplies || isDmLike(ch))) why = 'thread';
      else if (level === 'all' && (!isReply || message.alsoInChannel)) why = 'all';
      if (!why) continue;
      const { title, body } = await composeFor(u, message, ch, sender, why);
      await deliver(u.id, {
        kind: 'message', reason: why, keyword, channelId: ch.id, messageId: message.id, parentId: message.parentId || null,
        senderId, title, body, url: permalink(message), tag: message.id, at: message.at || now,
      });
    }
  }

  async function onMessageUpdated({ message, channel, previous, mentions: info }) {
    if (!message || !channel || message.system || channel.type === 'dm') return;
    const before = new Set(mentions.parse(previous && previous.text).users);
    const current = info && Array.isArray(info.direct) ? info.direct : mentions.parse(message.text).users;
    const added = current.filter((id) => !before.has(id) && id !== message.userId);
    for (const uid of added) {
      if (!(await access.isMember(uid, channel.id))) continue;
      await addActivity(uid, { kind: 'mention', reason: 'user', channelId: channel.id, messageId: message.id, parentId: message.parentId, actorId: message.userId, dedupe: `m:${message.id}`, at: message.at });
    }
  }

  async function onMessageDeleted({ message, channel }) {
    if (!message) return;
    await removeActivity('message_id = ? AND kind <> \'thread\'', [message.id], "SELECT DISTINCT user_id FROM activity_items WHERE message_id = ? AND kind <> 'thread'", [message.id]);
    // thread items pointing at this reply: point them back at the latest remaining reply (or drop them)
    const items = await db.all("SELECT * FROM activity_items WHERE kind = 'thread' AND message_id = ?", [message.id]);
    for (const it of items) {
      const last = await db.get(`SELECT id, user_id, created_at FROM messages WHERE parent_id = ? AND deleted = 0 AND (user_id IS NULL OR user_id <> ?)
        ORDER BY created_at DESC, seq DESC LIMIT 1`, [it.parent_id, it.user_id]);
      if (last) await db.run('UPDATE activity_items SET message_id = ?, actor_id = ?, created_at = ? WHERE id = ?', [last.id, last.user_id, last.created_at, it.id]);
      else await db.run('DELETE FROM activity_items WHERE id = ?', [it.id]);
      const u = await access.getUser(it.user_id);
      if (u) rt.toUser(u.id, 'activity:removed', { unread: await counts(u) });
    }
    if (channel) rt.toChannel(channel, 'notify:retract', { messageId: message.id, channelId: channel.id });
  }

  async function onReaction({ message, channel, user, emoji }, added) {
    if (!message || !channel || !user || !message.userId || message.userId === user.id) return;
    const dedupe = `r:${message.id}:${user.id}:${emoji}`;
    if (added) {
      await addActivity(message.userId, { kind: 'reaction', channelId: channel.id, messageId: message.id, parentId: message.parentId, actorId: user.id, emoji, dedupe });
    } else {
      const r = await db.run('DELETE FROM activity_items WHERE user_id = ? AND dedupe = ?', [message.userId, dedupe]);
      const u = r.changes ? await access.getUser(message.userId) : null;
      if (u) rt.toUser(u.id, 'activity:removed', { unread: await counts(u) });
    }
  }

  async function onMemberJoined({ channel, userId, actorId }) {
    if (!channel || !userId || !actorId || actorId === userId || isDmLike(channel)) return;
    await addActivity(userId, { kind: 'invite', channelId: channel.id, actorId, dedupe: `i:${channel.id}` });
  }
  async function onMemberLeft({ channel, userId }) {
    if (!channel || !userId) return;
    const u = await access.getUser(userId);
    if (u && await access.canSeeChannel(u, channel)) return;
    const r = await db.run('DELETE FROM activity_items WHERE user_id = ? AND channel_id = ?', [userId, channel.id]);
    if (r.changes && u) rt.toUser(u.id, 'activity:removed', { unread: await counts(u) });
  }

  return {
    onMessageCreated, onMessageUpdated, onMessageDeleted, onReaction, onMemberJoined, onMemberLeft,
    list, counts, markRead, markUnread, addActivity, deliver, threadFollowers, isMuted, plainFor, permalink,
    registerThreadFollowers: (fn) => threadFollowerResolvers.push(fn),
  };
}

module.exports = { createDelivery };
