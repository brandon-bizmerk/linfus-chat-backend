// Huddles (feature #07): Slack-style audio/video calls with screen sharing inside any conversation (channel, DM, group).
// Media flows peer-to-peer (WebRTC mesh); this module is the signaling server + the source of truth for who is in
// which huddle. Privacy: only members of a conversation ever learn about its huddle (events go to the 'c:<id>' room,
// never to public-channel previewers), can join it, be invited, or exchange signaling with its participants.
//
// Socket API (client -> server, ack callbacks; errors as {error, code}):
//   huddle:join    {channelId, rejoin?, muted?, video?} -> {huddle, iceServers, nonce, limits}  (starts one if none)
//   huddle:leave   {}                                    -> {ok}
//   huddle:state   {muted?, video?, screen?, hand?}      -> {huddle}
//   huddle:signal  {to, nonce?, data:{description|candidate}} -> {ok}   (relayed as 'huddle:signal')
//   huddle:reaction{emoji}                               -> {ok}   (relayed to participants as 'huddle:reaction')
//   huddle:invite  {channelId, userIds}                  -> {invited}
//   huddle:decline {channelId}                           -> {ok}
//   huddle:get     {channelId}                           -> {huddle|null}
//   huddle:list    {}                                    -> {huddles}
// Server -> client: huddle:update (view), huddle:ended {channelId, id}, huddle:ring, huddle:ring:stop,
//   huddle:declined {channelId, userId}, huddle:kicked {channelId, reason}, huddle:moved {channelId},
//   huddle:signal {channelId, from, fromNonce, data}, huddle:reaction {channelId, userId, emoji}.
// HTTP: GET /api/huddles/ice (participants' ICE servers), GET/PUT /api/admin/huddles (TURN settings, admins only).
//
// PostgreSQL: database work is async. The live state (who is in which huddle) is in memory, so every operation that
// reads-then-changes it runs inside `serial(...)` — one at a time, like the old synchronous code — so two people
// joining at once never start two huddles. Signaling / media-state handlers only touch memory and stay lock-free.
const crypto = require('crypto');

const MAX_PARTICIPANTS = 25; // audio-only mode above MAX_VIDEO
const MAX_VIDEO = 12; // mesh video: up to 12 people
const GRACE_MS = Number(process.env.HUDDLE_GRACE_MS) || 20000; // reconnect window after a dropped socket
const RING_MS = Number(process.env.HUDDLE_RING_MS) || 30000;
const HEARTBEAT_MS = 60000;
const DEFAULT_STUN = ['stun:stun.l.google.com:19302'];
const SDP_MAX = 60000;
const EMOJI_RE = /^[^\s<>"'`]{1,32}$/u;
const ICE_URL_RE = /^(stun|stuns|turn|turns):[^\s<>"'`]{1,250}$/i;

async function register(ctx) {
  const { on, db, access, views, messages, util, app, auth, http, audit, bus } = ctx;
  const { AppError } = util;
  const err = (msg, code = 'forbidden', status = 403) => new AppError(msg, { status, code });
  const io = () => ctx.rt.io || ctx.io;

  const live = new Map(); // channelId -> huddle
  const byUser = new Map(); // userId -> channelId of the huddle they are in

  // One state-changing operation at a time (entry points only: handlers, timers, bus listeners — never nested).
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(() => fn());
    chain = run.catch(() => {});
    return run;
  };
  const logErr = (where) => (e) => console.error(`[huddles] ${where}`, e);

  // ---------- persistence helpers ----------
  const parseJsonSafe = (s, f) => util.parseJson(s, f);

  function formatDuration(ms) {
    const min = Math.floor(ms / 60000);
    if (min < 1) return 'menos de 1 min';
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60); const m = min % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const endedText = (durationMs, n) => `Huddle finalizado · ${formatDuration(durationMs)} · ${n} ${n === 1 ? 'participante' : 'participantes'}`;

  // Rewrite the "Huddle iniciado" card once the huddle is over (no edited mark; FTS follows via triggers).
  async function finalizeMessage(messageId, text) {
    if (!messageId) return;
    const row = await db.get('SELECT id, channel_id, deleted FROM messages WHERE id = ?', [messageId]);
    if (!row || row.deleted) return;
    await db.run('UPDATE messages SET text = ? WHERE id = ?', [text, messageId]);
    const ch = await access.getChannel(row.channel_id);
    if (ch && io()) io().to(`c:${ch.id}`).emit('message:updated', await views.msgView(await db.get('SELECT * FROM messages WHERE id = ?', [messageId])));
  }

  // Huddles left open by a crash / restart end at their last heartbeat.
  async function closeStale() {
    for (const r of await db.all('SELECT * FROM huddles WHERE ended_at IS NULL')) {
      const end = Math.max(r.last_active_at, r.started_at);
      await db.run('UPDATE huddles SET ended_at = ? WHERE id = ?', [end, r.id]);
      await finalizeMessage(r.message_id, endedText(end - r.started_at, parseJsonSafe(r.participants, []).length || 1));
    }
  }
  await closeStale();

  // ---------- views ----------
  const partView = (p) => ({
    userId: p.userId, nonce: p.nonce, joinedAt: p.joinedAt, muted: p.muted, video: p.video, screen: p.screen,
    hand: p.hand, reconnecting: !!p.reconnecting,
  });
  function huddleView(h) {
    const parts = [...h.participants.values()];
    return {
      id: h.id,
      channelId: h.channelId,
      messageId: h.messageId,
      startedBy: h.startedBy,
      startedAt: h.startedAt,
      participants: parts.map(partView),
      count: parts.length,
      videoAllowed: parts.length <= MAX_VIDEO,
      limits: { video: MAX_VIDEO, participants: MAX_PARTICIPANTS },
    };
  }
  const liveSummary = (h) => ({ id: h.id, startedAt: h.startedAt, messageId: h.messageId, participants: [...h.participants.keys()] });

  const broadcastHuddle = (h) => { if (io()) io().to(`c:${h.channelId}`).emit('huddle:update', huddleView(h)); };
  const toUser = (userId, ev, payload) => { if (io()) io().to(`u:${userId}`).emit(ev, payload); };
  const toSocket = (sid, ev, payload) => { if (io() && sid) io().to(sid).emit(ev, payload); };

  // Channel views carry a small live summary for members (sidebar headphones + header avatars).
  views.extendChannel((user, chViews) => {
    if (!live.size) return;
    for (const v of chViews) {
      const h = live.get(v.id);
      v.huddle = h && v.isMember ? liveSummary(h) : null;
    }
  });
  // Bootstrap: every live huddle in the user's conversations (with participants' media state).
  views.extendBootstrap(async (user, payload) => {
    const mine = new Set(await access.memberChannelIds(user));
    payload.huddles = [...live.values()].filter((h) => mine.has(h.channelId)).map(huddleView);
  });
  // The "Huddle iniciado" message gets its huddle record (active or finished, duration, who joined).
  views.extendMessage(async (msgViews, rows) => {
    const idx = [];
    rows.forEach((r, i) => { if (r.subtype === 'huddle') idx.push(i); });
    if (!idx.length) return;
    const ids = idx.map((i) => rows[i].id);
    const recs = new Map((await db.all('SELECT * FROM huddles WHERE message_id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)])).map((r) => [r.message_id, r]));
    for (const i of idx) {
      const row = rows[i];
      const rec = recs.get(row.id);
      const h = rec ? live.get(rec.channel_id) : live.get(row.channel_id);
      const liveH = h && (h.messageId === row.id || (!h.messageId && !rec)) ? h : null;
      if (!rec && !liveH) { msgViews[i].huddle = null; continue; }
      const startedAt = rec ? rec.started_at : liveH.startedAt;
      const endedAt = rec ? rec.ended_at : null;
      msgViews[i].huddle = {
        id: rec ? rec.id : liveH.id,
        active: !!liveH && !endedAt,
        startedAt,
        endedAt: endedAt || null,
        duration: endedAt ? endedAt - startedAt : null,
        participants: (liveH ? liveH.ever : parseJsonSafe(rec.participants, [])).slice(0, 50),
        live: liveH ? [...liveH.participants.keys()] : [],
      };
    }
  });

  // ---------- ICE servers (STUN + optional TURN; static credentials or coturn REST shared secret) ----------
  async function settings() { return (await db.getSetting('huddles', {})) || {}; }
  async function iceServers(user) {
    const s = await settings();
    const envTurn = String(process.env.HUDDLE_TURN_URLS || process.env.TURN_URL || '').split(',').map((x) => x.trim()).filter(Boolean);
    const stun = Array.isArray(s.stunUrls) && s.stunUrls.length ? s.stunUrls : DEFAULT_STUN;
    const list = [{ urls: stun }];
    const turnUrls = envTurn.length ? envTurn : (Array.isArray(s.turnUrls) ? s.turnUrls : []);
    if (turnUrls.length) {
      const secret = process.env.HUDDLE_TURN_SECRET || s.turnSecret || '';
      if (secret) {
        const ttl = Math.min(Math.max(Number(s.turnTtl) || 12 * 3600, 600), 7 * 86400);
        const username = `${Math.floor(Date.now() / 1000) + ttl}:${user.id}`;
        const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
        list.push({ urls: turnUrls, username, credential });
      } else {
        list.push({ urls: turnUrls, username: process.env.HUDDLE_TURN_USERNAME || process.env.TURN_USERNAME || s.turnUsername || '', credential: process.env.HUDDLE_TURN_CREDENTIAL || process.env.TURN_CREDENTIAL || s.turnCredential || '' });
      }
    }
    return list;
  }

  // ---------- core operations ----------
  async function memberChannel(user, channelId) {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || !(await access.isMember(user, ch))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
    return ch;
  }
  // DMs / group DMs with a guest: the guest must still share a channel with everyone there (no ringing outsiders).
  async function guestDmCheck(ch) {
    if (ch.type !== 'dm' && ch.type !== 'group') return;
    const people = (await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [ch.id])).map((r) => r.user_id);
    if (!(await access.guestDmAllowed(people))) throw err('Ya no comparten ningún canal con esta persona, así que no pueden hacer un huddle aquí.', 'dm_not_allowed', 403);
  }

  async function persist(h) {
    await db.run('UPDATE huddles SET participants = ?, peak = ?, last_active_at = ? WHERE id = ?', [JSON.stringify(h.ever), h.peak, Date.now(), h.id]);
  }

  function stopRing(h, userId, reason = 'answered') {
    const r = h.ringing.get(userId);
    if (!r) return false;
    clearTimeout(r.timer);
    h.ringing.delete(userId);
    toUser(userId, 'huddle:ring:stop', { channelId: h.channelId, huddleId: h.id, reason });
    return r;
  }

  function ring(h, fromUser, userIds) {
    const invited = [];
    for (const uid of userIds) {
      if (h.participants.has(uid) || uid === fromUser.id) continue;
      const prev = h.ringing.get(uid);
      if (prev) clearTimeout(prev.timer);
      const timer = setTimeout(() => {
        if (h.ringing.get(uid)?.timer !== timer) return;
        h.ringing.delete(uid);
        toUser(uid, 'huddle:ring:stop', { channelId: h.channelId, huddleId: h.id, reason: 'timeout' });
      }, RING_MS);
      timer.unref?.();
      h.ringing.set(uid, { timer, by: fromUser.id });
      toUser(uid, 'huddle:ring', { channelId: h.channelId, huddleId: h.id, fromUserId: fromUser.id, participants: [...h.participants.keys()], expiresAt: Date.now() + RING_MS });
      invited.push(uid);
    }
    return invited;
  }

  async function createHuddle(user, ch) {
    const now = Date.now();
    const h = {
      id: util.newId('hdl'), channelId: ch.id, messageId: null, startedBy: user.id, startedAt: now,
      participants: new Map(), ever: [], ringing: new Map(), peak: 0,
    };
    await db.run('INSERT INTO huddles (id, channel_id, started_by, started_at, last_active_at) VALUES (?, ?, ?, ?, ?)', [h.id, ch.id, user.id, now, now]);
    live.set(ch.id, h);
    try {
      const msg = await messages.createMessage({ trusted: true }, { channelId: ch.id, userId: user.id, text: 'Huddle iniciado', subtype: 'huddle' });
      h.messageId = msg.id;
      await db.run('UPDATE huddles SET message_id = ? WHERE id = ?', [msg.id, h.id]);
    } catch (e) {
      console.error('[huddles] no se pudo crear el mensaje del huddle', e);
    }
    await audit(user.id, 'huddle.start', { channelId: ch.id, huddleId: h.id });
    return h;
  }

  async function endHuddle(h, { reason = 'empty' } = {}) {
    if (live.get(h.channelId) !== h) return;
    live.delete(h.channelId);
    for (const [uid, p] of h.participants) {
      clearTimeout(p.graceTimer);
      if (byUser.get(uid) === h.channelId) byUser.delete(uid);
      if (reason !== 'empty') toUser(uid, 'huddle:kicked', { channelId: h.channelId, reason });
    }
    h.participants.clear();
    for (const uid of [...h.ringing.keys()]) stopRing(h, uid, 'ended');
    clearInterval(h.heartbeat);
    const now = Date.now();
    if (db.isOpen) {
      await db.run('UPDATE huddles SET ended_at = ?, last_active_at = ?, participants = ?, peak = ? WHERE id = ?', [now, now, JSON.stringify(h.ever), h.peak, h.id]);
      if (await access.getChannel(h.channelId)) {
        await finalizeMessage(h.messageId, endedText(now - h.startedAt, h.ever.length || 1));
        if (io()) io().to(`c:${h.channelId}`).emit('huddle:ended', { channelId: h.channelId, id: h.id, messageId: h.messageId, duration: now - h.startedAt });
        await ctx.rt.emitChannel(h.channelId);
      }
    }
  }

  async function removeParticipant(userId, { reason = 'left', notify = false } = {}) {
    const chId = byUser.get(userId);
    const h = chId && live.get(chId);
    byUser.delete(userId);
    if (!h) return false;
    const p = h.participants.get(userId);
    if (!p) return false;
    clearTimeout(p.graceTimer);
    h.participants.delete(userId);
    if (notify) toUser(userId, 'huddle:kicked', { channelId: h.channelId, reason });
    if (!h.participants.size) { await endHuddle(h); return true; }
    broadcastHuddle(h);
    await persist(h);
    return true;
  }

  async function join(user, socket, d) {
    if (access.isBot(user)) throw err('Los bots no pueden unirse a huddles');
    const ch = await memberChannel(user, d.channelId);
    if (ch.archived) throw err('Este canal está archivado', 'archived', 403);
    await guestDmCheck(ch);
    if (!socket.connected) throw err('Se perdió la conexión', 'disconnected', 409); // dropped while we were checking
    let h = live.get(ch.id);
    if (!h && d.rejoin) throw err('El huddle ya terminó', 'huddle_ended', 410);
    // One huddle at a time: joining another one leaves the current one (the client asks first).
    const current = byUser.get(user.id);
    if (current && current !== ch.id) await removeParticipant(user.id, { reason: 'switched' });

    const already = h && h.participants.get(user.id);
    if (already && already.socketId === socket.id && !already.reconnecting) {
      return { huddle: huddleView(h), iceServers: await iceServers(user), nonce: already.nonce, created: false, limits: { video: MAX_VIDEO, participants: MAX_PARTICIPANTS } };
    }
    if (!already && h && h.participants.size >= MAX_PARTICIPANTS) {
      throw err(`Este huddle está lleno: admite hasta ${MAX_PARTICIPANTS} personas`, 'huddle_full', 409);
    }
    let created = false;
    if (!h) { h = await createHuddle(user, ch); created = true; }
    if (!socket.connected) { // the device dropped while the huddle was being created: never seat a dead socket
      if (!h.participants.size) await endHuddle(h);
      throw err('Se perdió la conexión', 'disconnected', 409);
    }
    const nonce = util.randomToken(8);
    if (already) {
      clearTimeout(already.graceTimer);
      if (already.socketId && already.socketId !== socket.id) toSocket(already.socketId, 'huddle:moved', { channelId: ch.id });
      Object.assign(already, { socketId: socket.id, nonce, reconnecting: false, graceTimer: null });
      if (d.muted !== undefined) already.muted = !!d.muted;
      already.screen = false; // a fresh connection never resumes a screen share by itself
      if (d.video !== undefined) already.video = !!d.video && h.participants.size <= MAX_VIDEO;
    } else {
      const count = h.participants.size + 1;
      h.participants.set(user.id, {
        userId: user.id, socketId: socket.id, nonce, joinedAt: Date.now(),
        muted: !!d.muted, video: !!d.video && count <= MAX_VIDEO, screen: false, hand: false, reconnecting: false, graceTimer: null,
      });
      if (!h.ever.includes(user.id)) h.ever.push(user.id);
      h.peak = Math.max(h.peak, h.participants.size);
      if (h.participants.size > MAX_VIDEO) {
        for (const p of h.participants.values()) { p.video = false; p.screen = false; }
      }
    }
    byUser.set(user.id, ch.id);
    stopRing(h, user.id, 'answered');
    if (!h.heartbeat) {
      h.heartbeat = setInterval(() => {
        if (db.isOpen && live.get(h.channelId) === h) void db.run('UPDATE huddles SET last_active_at = ? WHERE id = ?', [Date.now(), h.id]).catch(logErr('heartbeat'));
      }, HEARTBEAT_MS);
      h.heartbeat.unref?.();
    }
    await persist(h);
    // DMs and group DMs ring the other people when the huddle starts, like a call.
    if (created && (ch.type === 'dm' || ch.type === 'group')) {
      const others = (await db.all('SELECT cm.user_id FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ? AND cm.user_id <> ? AND u.deactivated = 0 AND u.is_bot = 0 ORDER BY cm.joined_at, cm.user_id LIMIT ?', [ch.id, user.id, MAX_PARTICIPANTS]))
        .map((r) => r.user_id);
      ring(h, user, others);
    }
    broadcastHuddle(h);
    if (created) await ctx.rt.emitChannel(ch.id);
    return { huddle: huddleView(h), iceServers: await iceServers(user), nonce, created, limits: { video: MAX_VIDEO, participants: MAX_PARTICIPANTS } };
  }

  // The participant record of this user, only when the request comes from the device that joined.
  function participantOf(user, socket) {
    const chId = byUser.get(user.id);
    const h = chId && live.get(chId);
    const p = h && h.participants.get(user.id);
    if (!p || p.socketId !== socket.id) throw err('No estás en un huddle', 'not_in_huddle', 400);
    return { h, p };
  }

  // ---------- signaling payload validation ----------
  const optStr = (v, max) => (v === null || v === undefined ? null : typeof v === 'string' && v.length <= max ? v : undefined);
  function cleanSignal(data) {
    if (!util.isObj(data)) return null;
    if (util.isObj(data.description)) {
      const { type, sdp } = data.description;
      if (!['offer', 'answer', 'pranswer', 'rollback'].includes(type)) return null;
      if (type !== 'rollback' && (typeof sdp !== 'string' || sdp.length > SDP_MAX)) return null;
      return { description: { type, sdp: type === 'rollback' ? '' : sdp } };
    }
    if ('candidate' in data) {
      const c = data.candidate;
      if (c === null) return { candidate: null };
      if (!util.isObj(c) || typeof c.candidate !== 'string' || c.candidate.length > 2000) return null;
      const sdpMid = optStr(c.sdpMid, 64);
      const usernameFragment = optStr(c.usernameFragment, 256);
      const idx = c.sdpMLineIndex === null || c.sdpMLineIndex === undefined ? null : Number(c.sdpMLineIndex);
      if (sdpMid === undefined || usernameFragment === undefined || (idx !== null && (!Number.isInteger(idx) || idx < 0 || idx > 64))) return null;
      return { candidate: { candidate: c.candidate, sdpMid, sdpMLineIndex: idx, usernameFragment } };
    }
    return null;
  }

  // ---------- socket handlers ----------
  on('huddle:join', (user, d, ack, socket) => serial(() => join(user, socket, d)), { rateLimit: { max: 20, windowMs: 10e3 } });

  on('huddle:leave', async (user) => {
    await serial(() => removeParticipant(user.id, { reason: 'left' }));
    return { ok: true };
  });

  on('huddle:state', (user, d, ack, socket) => {
    const { h, p } = participantOf(user, socket);
    const videoOk = h.participants.size <= MAX_VIDEO;
    if ((d.video === true || d.screen === true) && !videoOk) {
      throw err(`Con más de ${MAX_VIDEO} personas el huddle pasa a solo audio: el video y la pantalla compartida se desactivan`, 'audio_only', 409);
    }
    if (d.muted !== undefined) p.muted = !!d.muted;
    if (d.video !== undefined) p.video = !!d.video;
    if (d.screen !== undefined) p.screen = !!d.screen;
    if (d.hand !== undefined) p.hand = !!d.hand;
    broadcastHuddle(h);
    return { huddle: huddleView(h) };
  }, { rateLimit: { max: 40, windowMs: 10e3 } });

  on('huddle:signal', (user, d, ack, socket) => {
    const { h, p } = participantOf(user, socket);
    const target = h.participants.get(String(d.to || ''));
    if (!target || target.userId === user.id) throw err('Esa persona no está en el huddle', 'not_in_huddle', 400);
    if (d.nonce !== undefined && d.nonce !== target.nonce) return { ok: true, stale: true };
    const data = cleanSignal(d.data);
    if (!data) throw err('Señal inválida', 'bad_signal', 400);
    if (target.reconnecting || !target.socketId) return { ok: true, stale: true };
    toSocket(target.socketId, 'huddle:signal', { channelId: h.channelId, from: user.id, fromNonce: p.nonce, toNonce: target.nonce, data });
    return { ok: true };
  }, { rateLimit: { max: 600, windowMs: 10e3 } });

  on('huddle:reaction', (user, d, ack, socket) => {
    const { h } = participantOf(user, socket);
    const emoji = String(d.emoji || '').trim();
    if (!EMOJI_RE.test(emoji)) throw err('Emoji inválido', 'bad_emoji', 400);
    const payload = { channelId: h.channelId, userId: user.id, emoji, at: Date.now() };
    for (const q of h.participants.values()) toSocket(q.socketId, 'huddle:reaction', payload);
    return { ok: true };
  }, { rateLimit: { max: 20, windowMs: 10e3 } });

  on('huddle:invite', async (user, d) => {
    const ch = await memberChannel(user, d.channelId);
    await guestDmCheck(ch);
    const h = live.get(ch.id);
    if (!h || !h.participants.has(user.id)) throw err('Únete al huddle para invitar a otras personas', 'not_in_huddle', 400);
    const ids = [...new Set((Array.isArray(d.userIds) ? d.userIds : []).map(String))].slice(0, 100);
    if (!ids.length) throw err('Elige al menos una persona', 'empty', 400);
    const valid = [];
    for (const r of await db.all(`SELECT cm.user_id FROM channel_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.channel_id = ? AND u.deactivated = 0 AND u.is_bot = 0 AND cm.user_id IN (SELECT value FROM bz_each(?)) ORDER BY cm.user_id`, [ch.id, JSON.stringify(ids)])) {
      if (access.isActive(await access.getUser(r.user_id))) valid.push(r.user_id);
    }
    if (live.get(ch.id) !== h || !h.participants.has(user.id)) throw err('Únete al huddle para invitar a otras personas', 'not_in_huddle', 400);
    if (!valid.length) throw err('Solo puedes invitar a personas de esta conversación', 'not_member', 400);
    const invited = ring(h, user, valid);
    return { ok: true, invited };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  on('huddle:decline', async (user, d) => {
    const h = live.get(String(d.channelId || ''));
    if (!h || !(await access.isMember(user, h.channelId))) return { ok: true };
    const r = stopRing(h, user.id, 'declined');
    if (r && r.by) toUser(r.by, 'huddle:declined', { channelId: h.channelId, userId: user.id });
    return { ok: true };
  });

  on('huddle:get', async (user, d) => {
    const ch = await memberChannel(user, d.channelId);
    const h = live.get(ch.id);
    return { huddle: h ? huddleView(h) : null };
  });

  on('huddle:list', async (user) => {
    const mine = new Set(await access.memberChannelIds(user));
    return { huddles: [...live.values()].filter((h) => mine.has(h.channelId)).map(huddleView) };
  });

  // Dropped connection: keep the seat for GRACE_MS so the client can reconnect (huddle:join {rejoin:true}).
  function onDisconnect(socket) {
    const userId = socket.data && socket.data.userId;
    const chId = userId && byUser.get(userId);
    const h = chId && live.get(chId);
    const p = h && h.participants.get(userId);
    if (!p || p.socketId !== socket.id) return;
    p.socketId = null;
    p.reconnecting = true;
    p.screen = false;
    clearTimeout(p.graceTimer);
    p.graceTimer = setTimeout(() => {
      void serial(async () => {
        if (h.participants.get(userId) === p && p.reconnecting) await removeParticipant(userId, { reason: 'timeout' });
      }).catch(logErr('grace'));
    }, GRACE_MS);
    p.graceTimer.unref?.();
    broadcastHuddle(h);
  }
  const hookIo = io();
  if (hookIo) hookIo.on('connection', (socket) => socket.on('disconnect', () => { try { onDisconnect(socket); } catch (e) { console.error('[huddles] disconnect', e); } }));

  // ---------- membership / lifecycle hooks ----------
  bus.on('member.left', ({ channel, userId }) => serial(async () => {
    const h = channel && live.get(channel.id);
    if (!h) return;
    if (h.participants.has(userId) && byUser.get(userId) === h.channelId) await removeParticipant(userId, { reason: 'removed', notify: true });
    stopRing(h, userId, 'removed');
  }));
  // The huddle card is written by the server: a manual edit of it is reverted (clients do not offer it either).
  bus.on('message.updated', async ({ message, previous, user }) => {
    if (!message || message.subtype !== 'huddle' || !user || !previous) return;
    await db.run('UPDATE messages SET text = ?, edited_at = NULL WHERE id = ?', [previous.text, message.id]);
    await db.run('DELETE FROM message_mentions WHERE message_id = ?', [message.id]);
    if (io()) io().to(`c:${message.channelId}`).emit('message:updated', await views.msgView(await db.get('SELECT * FROM messages WHERE id = ?', [message.id])));
  });
  bus.on('channel.updated', ({ channel, changes }) => serial(async () => {
    const h = channel && live.get(channel.id);
    if (h && changes && changes.archived) await endHuddle(h, { reason: 'archived' });
  }));
  bus.on('channel.deleted', ({ channel }) => serial(async () => {
    const id = channel && (channel.id || channel);
    const h = id && live.get(id);
    if (h) await endHuddle(h, { reason: 'deleted' });
  }));
  bus.on('user.updated', async ({ user }) => {
    if (!user) return;
    const u = await access.getUser(user.id);
    if (u && !access.isActive(u)) {
      await serial(async () => {
        await removeParticipant(u.id, { reason: 'deactivated', notify: true });
        for (const h of live.values()) stopRing(h, u.id, 'removed');
      });
    }
  });

  // ---------- HTTP ----------
  app.get('/api/huddles/ice', auth.requireAuth, http.handler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!byUser.has(req.user.id)) throw err('No estás en un huddle', 'not_in_huddle', 403);
    return { iceServers: await iceServers(req.user) };
  }));

  const publicSettings = async () => {
    const s = await settings();
    return {
      stunUrls: Array.isArray(s.stunUrls) && s.stunUrls.length ? s.stunUrls : DEFAULT_STUN,
      turnUrls: Array.isArray(s.turnUrls) ? s.turnUrls : [],
      turnUsername: s.turnUsername || '',
      hasCredential: !!s.turnCredential,
      hasSecret: !!s.turnSecret,
      turnTtl: Number(s.turnTtl) || 12 * 3600,
      fromEnv: !!(process.env.HUDDLE_TURN_URLS || process.env.TURN_URL),
      limits: { video: MAX_VIDEO, participants: MAX_PARTICIPANTS },
    };
  };
  app.get('/api/admin/huddles', auth.requireAdmin, http.handler(async (req, res) => { res.setHeader('Cache-Control', 'no-store'); return publicSettings(); }));
  app.put('/api/admin/huddles', auth.requireAdmin, http.handler(async (req) => {
    const b = util.isObj(req.body) ? req.body : {};
    const urls = (v) => {
      const list = (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
      if (list.length > 10) throw err('Máximo 10 servidores', 'bad_request', 400);
      for (const x of list) if (!ICE_URL_RE.test(x)) throw err(`Dirección inválida: ${x.slice(0, 60)}`, 'bad_request', 400);
      return list;
    };
    const cur = await settings();
    const next = { ...cur };
    if (b.stunUrls !== undefined) next.stunUrls = urls(b.stunUrls);
    if (b.turnUrls !== undefined) next.turnUrls = urls(b.turnUrls);
    if (b.turnUsername !== undefined) next.turnUsername = util.clampStr(b.turnUsername, 200);
    if (b.turnCredential !== undefined && b.turnCredential !== null) next.turnCredential = util.clampStr(b.turnCredential, 500);
    if (b.turnSecret !== undefined && b.turnSecret !== null) next.turnSecret = util.clampStr(b.turnSecret, 500);
    if (b.turnTtl !== undefined) {
      const t = Number(b.turnTtl);
      if (!Number.isFinite(t) || t < 600 || t > 7 * 86400) throw err('La vigencia debe estar entre 10 minutos y 7 días', 'bad_request', 400);
      next.turnTtl = Math.round(t);
    }
    await db.setSetting('huddles', next);
    await audit(req.user.id, 'huddles.settings', { turnUrls: next.turnUrls || [], stunUrls: next.stunUrls || [] });
    return publicSettings();
  }));

  // Exposed for other features/tests (read-only helpers).
  ctx.huddles = {
    get: (channelId) => { const h = live.get(channelId); return h ? huddleView(h) : null; },
    list: () => [...live.values()].map(huddleView),
    userHuddle: (userId) => byUser.get(userId) || null,
    limits: { video: MAX_VIDEO, participants: MAX_PARTICIPANTS },
  };
}

module.exports = { register, MAX_PARTICIPANTS, MAX_VIDEO };
