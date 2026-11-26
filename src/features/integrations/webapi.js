// Slack-compatible Web API: POST|GET /api/slack/<method> with "Authorization: Bearer xoxb-…|xoxp-…" (or a "token"
// field), JSON / form-encoded / multipart bodies, responses {ok:true,…} | {ok:false, error}. Every call runs with the
// permissions of the token's user (the app's bot user, or the person for personal tokens) plus the token's scopes.
const fs = require('fs');
const express = require('express');
const db = require('../../db');
const config = require('../../config');
const access = require('../../core/access');
const messages = require('../../core/messages');
const conversations = require('../../core/conversations');
const storage = require('../../core/storage');
const search = require('../../core/search');
const views = require('../../core/views');
const audit = require('../../core/audit');
const { limiter, AppError, newId, isEmail, normEmail, safeEqual } = require('../../core/util');
const store = require('./store');
const fmt = require('./slackfmt');
const svc = require('./service');
const emoji = require('./emoji');
const { TYPE_MAP } = require('./scopes');

const { fail, needScope, channelFor } = svc;
const tokenLimiter = limiter({ max: 150, windowMs: 60e3 });
const postLimiter = limiter({ max: 60, windowMs: 60e3 });
const badTokenLimiter = limiter({ max: 30, windowMs: 60e3 });

const bool = (v) => v === true || v === 'true' || v === '1' || v === 1;
const int = (v, def, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def; };
const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((s) => String(s).trim()).filter(Boolean);

function bearer(req, body) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (m) return m[1];
  return body && typeof body.token === 'string' ? body.token : '';
}

async function authenticate(req, body) {
  const raw = bearer(req, body);
  if (!raw) fail('not_authed', 'Falta el token');
  const auth = await store.resolveToken(raw);
  if (badTokenLimiter(`ip:${req.ip}`) && !auth) fail('ratelimited', 'Demasiados intentos');
  if (!auth) {
    badTokenLimiter(`ip:${req.ip}`);
    fail('invalid_auth', 'Token inválido o revocado');
  }
  badTokenLimiter.reset(`ip:${req.ip}`);
  return auth;
}

// raw row for checks only (has seq/fts): never sent to the client — answers go through views.msgView / slackfmt
const msgOf = async (id) => (id ? db.get('SELECT * FROM messages WHERE id = ?', [String(id)]) : null);

// ---------------------------------------------------------------- methods
const M = {};

M['api.test'] = { auth: false, run: async (a, p) => ({ args: p }) };

M['auth.test'] = {
  run: async (a) => ({
    url: `${fmt.base()}/`, team: await store.teamName(), user: a.user.is_bot ? (a.user.bot_key || a.user.name) : String(a.user.email).split('@')[0],
    team_id: await store.teamId(), user_id: a.user.id, ...(a.app ? { bot_id: `B${a.app.id}`, app_id: a.app.id, app_name: a.app.name } : {}),
    is_enterprise_install: false,
  }),
};

// ---- chat
M['chat.postMessage'] = {
  post: true,
  run: async (a, p) => {
    const v = await svc.post(a, {
      channelId: p.channel, text: p.text, blocks: p.blocks, attachments: p.attachments, threadTs: p.thread_ts, replyBroadcast: bool(p.reply_broadcast),
      username: p.username, iconEmoji: p.icon_emoji, iconUrl: p.icon_url, linkNames: bool(p.link_names),
    });
    return { channel: v.channelId, ts: v.id, message: await fmt.slackMessage(await views.msgView(await msgOf(v.id))) };
  },
};

M['chat.meMessage'] = {
  post: true,
  run: async (a, p) => {
    if (a.user.is_bot) fail('invalid_arguments', 'Solo disponible con token personal');
    const v = await svc.post(a, { channelId: p.channel, text: p.text, subtype: 'me_message' });
    return { channel: v.channelId, ts: v.id };
  },
};

M['chat.update'] = {
  post: true,
  run: async (a, p) => {
    needScope(a, 'chat:write');
    const ch = await channelFor(a, p.channel, 'none');
    const m = await msgOf(p.ts);
    if (!m || m.channel_id !== ch.id || m.deleted) fail('message_not_found', 'No existe ese mensaje');
    if (m.user_id !== a.user.id) fail('cant_update_message', 'Solo puedes editar mensajes propios');
    const b = require('./blocks');
    const text = p.text !== undefined ? b.decodeEntities(p.text) : undefined;
    let blocks;
    if (p.blocks !== undefined || p.attachments !== undefined) {
      const cur = b.split(fmt.parseJson(m.blocks, []));
      blocks = b.combine(p.blocks !== undefined ? b.sanitizeBlocks(p.blocks) : cur.blocks, p.attachments !== undefined ? b.sanitizeAttachments(p.attachments) : b.sanitizeAttachments(cur.attachments));
    }
    try {
      const v = await messages.updateMessage(a.user.is_bot ? { trusted: true, user: a.user } : { user: a.user }, { id: m.id, text, ...(blocks !== undefined ? { blocks } : {}) });
      return { channel: ch.id, ts: v.id, text: v.text, message: await fmt.slackMessage(v) };
    } catch (e) {
      if (e instanceof AppError) fail(e.code === 'archived' ? 'is_archived' : 'cant_update_message', e.message);
      throw e;
    }
  },
};

M['chat.delete'] = {
  post: true,
  run: async (a, p) => {
    needScope(a, 'chat:write');
    const ch = await channelFor(a, p.channel, 'none');
    const m = await msgOf(p.ts);
    if (!m || m.channel_id !== ch.id || m.deleted) fail('message_not_found', 'No existe ese mensaje');
    if (a.user.is_bot && m.user_id !== a.user.id) fail('cant_delete_message', 'La app solo puede eliminar sus propios mensajes');
    try {
      await messages.deleteMessage(a.user.is_bot ? { trusted: true, user: a.user } : { user: a.user }, { id: m.id });
    } catch (e) {
      if (e instanceof AppError) fail('cant_delete_message', e.message);
      throw e;
    }
    return { channel: ch.id, ts: m.id };
  },
};

M['chat.postEphemeral'] = {
  post: true,
  run: async (a, p) => {
    needScope(a, 'chat:write');
    const ch = await channelFor(a, p.channel, 'none');
    if (a.user.is_bot && !(await access.isMember(a.user, ch))) fail('not_in_channel', 'La app no es miembro de esta conversación');
    const target = await access.getUser(String(p.user || ''));
    if (!target || !access.isActive(target) || !(await access.isMember(target, ch))) fail('user_not_in_channel', 'Esa persona no está en la conversación');
    if (!(await access.canSeeUser(a.user, target.id))) fail('user_not_found', 'Persona no encontrada');
    const id = svc.ephemeral({
      userId: target.id, channelId: ch.id, parentId: p.thread_ts || null, fromUserId: a.user.id, appId: a.app ? a.app.id : null,
      text: p.text, blocks: p.blocks, attachments: p.attachments,
      profile: svc.profileOf({ appId: a.app ? a.app.id : null, username: a.scopes.has('chat:write.customize') ? p.username : '', iconEmoji: a.scopes.has('chat:write.customize') ? p.icon_emoji : '' }),
    });
    return { message_ts: id };
  },
};

M['chat.getPermalink'] = {
  run: async (a, p) => {
    const ch = await channelFor(a, p.channel, 'none');
    const m = await msgOf(p.message_ts);
    if (!m || m.channel_id !== ch.id) fail('message_not_found', 'No existe ese mensaje');
    return { channel: ch.id, permalink: `${fmt.base()}/c/${ch.id}/p/${m.parent_id || m.id}${m.parent_id ? `?thread=${m.id}` : ''}` };
  },
};

// ---- conversations
function typesFilter(p) {
  const want = list(p.types || 'public_channel').map((t) => TYPE_MAP[t]).filter(Boolean);
  return want.length ? want : ['public'];
}

M['conversations.list'] = {
  run: async (a, p) => {
    const types = typesFilter(p);
    const prefix = { public: 'channels', private: 'groups', dm: 'im', group: 'mpim' };
    for (const t of types) needScope(a, `${prefix[t]}:read`);
    const f = access.visibleChannelsSql(a.user, 'id');
    const excludeArchived = bool(p.exclude_archived);
    const limit = int(p.limit, 100, 1, 1000);
    const after = fmt.cursorDecode(p.cursor);
    const rows = await db.all(`SELECT * FROM channels WHERE ${f.sql} AND type IN (SELECT value FROM bz_each(?)) ${excludeArchived ? 'AND archived = 0' : ''}
      AND (?::text IS NULL OR id > ?::text) ORDER BY id LIMIT ?`, [...f.params, JSON.stringify(types), after, after, limit + 1]);
    const page = rows.slice(0, limit);
    return {
      channels: await Promise.all(page.map((c) => fmt.slackChannel(c, a.user))),
      response_metadata: { next_cursor: rows.length > limit ? fmt.cursorEncode(page[page.length - 1].id) : '' },
    };
  },
};

M['users.conversations'] = {
  run: async (a, p) => {
    const types = typesFilter(p);
    const rows = await db.all(`SELECT c.* FROM channels c JOIN channel_members cm ON cm.channel_id = c.id WHERE cm.user_id = ?
      AND c.type IN (SELECT value FROM bz_each(?)) ${bool(p.exclude_archived) ? 'AND c.archived = 0' : ''} ORDER BY c.id LIMIT 1000`, [a.user.id, JSON.stringify(types)]);
    const prefix = { public: 'channels', private: 'groups', dm: 'im', group: 'mpim' };
    for (const t of types) needScope(a, `${prefix[t]}:read`);
    return { channels: await Promise.all(rows.map((c) => fmt.slackChannel(c, a.user))), response_metadata: { next_cursor: '' } };
  },
};

M['conversations.info'] = {
  run: async (a, p) => ({ channel: await fmt.slackChannel(await channelFor(a, p.channel, 'read'), a.user, { members: false }) }),
};

M['conversations.members'] = {
  run: async (a, p) => {
    const ch = await channelFor(a, p.channel, 'read');
    const limit = int(p.limit, 100, 1, 1000);
    const after = fmt.cursorDecode(p.cursor);
    const rows = await db.all('SELECT user_id FROM channel_members WHERE channel_id = ? AND (?::text IS NULL OR user_id > ?::text) ORDER BY user_id LIMIT ?', [ch.id, after, after, limit + 1]);
    const page = rows.slice(0, limit).map((r) => r.user_id);
    return { members: page, response_metadata: { next_cursor: rows.length > limit ? fmt.cursorEncode(page[page.length - 1]) : '' } };
  },
};

M['conversations.history'] = {
  run: async (a, p) => {
    const ch = await channelFor(a, p.channel, 'history');
    const limit = int(p.limit, 100, 1, 200);
    const cur = fmt.cursorDecode(p.cursor);
    const latest = cur || fmt.parseTs(p.latest);
    const oldest = fmt.parseTs(p.oldest);
    const inclusive = bool(p.inclusive);
    const r = await messages.history(ch.id, latest ? { before: latest, limit } : { limit });
    let msgs = r.messages;
    if (inclusive && latest && typeof latest === 'string' && !cur) {
      const own = await msgOf(latest);
      if (own && own.channel_id === ch.id && !own.deleted) msgs = [...msgs, await views.msgView(own)];
    }
    if (oldest !== null) {
      const o = typeof oldest === 'string' ? await msgOf(oldest) : null;
      const t = o ? o.created_at : oldest;
      msgs = msgs.filter((m) => (inclusive ? m.at >= t : m.at > t) && (!o || m.id !== o.id || inclusive));
    }
    const out = (await fmt.slackMessages(msgs.filter((m) => !m.deleted))).reverse();
    const hasMore = r.hasMore && msgs.length === r.messages.length;
    return { messages: out, has_more: hasMore, pin_count: 0, response_metadata: { next_cursor: hasMore && r.messages.length ? fmt.cursorEncode(r.messages[0].id) : '' } };
  },
};

M['conversations.replies'] = {
  run: async (a, p) => {
    const ch = await channelFor(a, p.channel, 'history');
    const m = await msgOf(p.ts);
    if (!m || m.channel_id !== ch.id) fail('thread_not_found', 'No existe ese hilo');
    const t = await messages.thread(m.id);
    const all = [t.parent, ...t.replies].filter((x) => !x.deleted || x.id === t.parent.id);
    const limit = int(p.limit, 200, 1, 1000);
    const after = fmt.cursorDecode(p.cursor);
    let start = 0;
    if (after) { const i = all.findIndex((x) => x.id === after); start = i >= 0 ? i + 1 : 0; }
    const page = all.slice(start, start + limit);
    const more = start + limit < all.length;
    return { messages: await fmt.slackMessages(page), has_more: more, response_metadata: { next_cursor: more ? fmt.cursorEncode(page[page.length - 1].id) : '' } };
  },
};

M['conversations.create'] = {
  post: true,
  run: async (a, p) => {
    const priv = bool(p.is_private);
    needScope(a, priv ? 'groups:write' : 'channels:manage');
    if (access.isGuest(a.user)) fail('restricted_action', 'Los invitados no pueden crear canales');
    try {
      const ch = await conversations.createChannel({ name: p.name, type: priv ? 'private' : 'public', createdBy: a.user.id, description: String(p.description || '').replace(/\u0000/g, '') });
      await audit(a.user.id, 'channel.create', { channelId: ch.id, name: ch.name, type: ch.type, via: 'api' });
      return { channel: await fmt.slackChannel(await access.getChannel(ch.id), a.user) };
    } catch (e) {
      if (e instanceof AppError) fail(e.code === 'name_taken' ? 'name_taken' : 'invalid_name', e.message);
      throw e;
    }
  },
};

M['conversations.join'] = {
  post: true,
  run: async (a, p) => {
    needScope(a, 'channels:join');
    const ch = await access.getChannel(String(p.channel || ''));
    if (!ch || !(await access.canSeeChannel(a.user, ch))) fail('channel_not_found', 'Esa conversación no existe');
    if (ch.type !== 'public') fail('method_not_supported_for_channel_type', 'Solo puedes unirte a canales públicos');
    if (ch.archived) fail('is_archived', 'El canal está archivado');
    const already = await access.isMember(a.user, ch);
    if (!already) await conversations.addMembers(ch, [a.user.id], { actorId: a.user.id });
    return { channel: await fmt.slackChannel(await access.getChannel(ch.id), a.user), ...(already ? { warning: 'already_in_channel' } : {}) };
  },
};

M['conversations.invite'] = {
  post: true,
  run: async (a, p) => {
    const ch = await channelFor(a, p.channel, 'none');
    needScope(a, ch.type === 'private' ? 'groups:write' : 'channels:manage');
    if (ch.type === 'dm' || ch.type === 'group') fail('method_not_supported_for_channel_type', 'No puedes agregar personas a un mensaje directo');
    if (!(await access.isMember(a.user, ch))) fail('not_in_channel', 'Debes ser miembro de la conversación');
    if (access.isGuest(a.user)) fail('restricted_action', 'Los invitados no pueden agregar personas');
    if (ch.archived) fail('is_archived', 'El canal está archivado');
    const ids = list(p.users).slice(0, 1000);
    if (!ids.length) fail('no_user', 'Indica a quién invitar');
    if (!(await access.canDM(a.user, ids))) fail('user_not_found', 'Alguna persona no existe o no está activa');
    const added = await conversations.addMembers(ch, ids, { actorId: a.user.id });
    if (added.length) await audit(a.user.id, 'channel.add', { channelId: ch.id, userIds: added, via: 'api' });
    return { channel: await fmt.slackChannel(await access.getChannel(ch.id), a.user) };
  },
};

M['conversations.leave'] = {
  post: true,
  run: async (a, p) => {
    const ch = await channelFor(a, p.channel, 'none');
    if (!(await access.isMember(a.user, ch))) return { not_in_channel: true };
    if (ch.is_default || ch.type === 'dm' || ch.type === 'group') fail('cant_leave_general', 'No puedes salir de esta conversación');
    await conversations.removeMember(ch, a.user.id, { actorId: a.user.id });
    return {};
  },
};

M['conversations.open'] = {
  post: true,
  run: async (a, p) => {
    needScope(a, a.user.is_bot ? 'im:write' : 'chat:write');
    const ids = list(p.users);
    if (!ids.length && p.channel) return { channel: { id: (await channelFor(a, p.channel, 'none')).id } };
    if (!ids.length) fail('users_list_not_supplied', 'Indica con quién abrir la conversación');
    try {
      const { channel, created } = await conversations.openDm(a.user, ids);
      return { channel: bool(p.return_im) ? await fmt.slackChannel(channel, a.user) : { id: channel.id }, ...(created ? {} : { already_open: true }) };
    } catch (e) {
      if (e instanceof AppError) fail(e.code === 'too_many' ? 'too_many_users' : 'cannot_dm_user', e.message);
      throw e;
    }
  },
};

// ---- users
M['users.list'] = {
  run: async (a, p) => {
    needScope(a, 'users:read');
    const email = a.scopes.has('users:read.email');
    const limit = int(p.limit, 200, 1, 1000);
    const after = fmt.cursorDecode(p.cursor);
    // guests (clients) only list the people they can see
    const visible = access.isGuest(a.user) ? JSON.stringify([...(await access.visibleUserIds(a.user))]) : null;
    const rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE (?::text IS NULL OR id IN (SELECT value FROM bz_each(?))) AND (?::text IS NULL OR id > ?::text)
      ORDER BY id LIMIT ?`, [visible, visible || '[]', after, after, limit + 1]);
    const page = rows.slice(0, limit);
    return {
      members: await Promise.all(page.map((u) => fmt.slackUser(u, a.user, { email }))), cache_ts: Math.floor(Date.now() / 1000),
      response_metadata: { next_cursor: rows.length > limit ? fmt.cursorEncode(page[page.length - 1].id) : '' },
    };
  },
};

M['users.info'] = {
  run: async (a, p) => {
    needScope(a, 'users:read');
    const id = String(p.user || '');
    if (!(await access.canSeeUser(a.user, id))) fail('user_not_found', 'Persona no encontrada');
    return { user: await fmt.slackUser(await access.getUser(id), a.user, { email: a.scopes.has('users:read.email') }) };
  },
};

M['users.lookupByEmail'] = {
  run: async (a, p) => {
    needScope(a, 'users:read.email');
    const email = normEmail(p.email);
    if (!isEmail(email)) fail('invalid_email', 'Correo inválido');
    const u = await access.getUserByEmail(email);
    if (!u || u.is_bot || access.isGuest(a.user) || !(await access.canSeeUser(a.user, u.id))) fail('users_not_found', 'Nadie tiene ese correo');
    return { user: await fmt.slackUser(u, a.user, { email: true }) };
  },
};

// ---- reactions & pins
async function reactionTarget(a, p) {
  const ch = await channelFor(a, p.channel, 'none');
  const m = await msgOf(p.timestamp || p.ts);
  if (!m || m.channel_id !== ch.id || m.deleted) fail('message_not_found', 'No existe ese mensaje');
  if (!(await access.isMember(a.user, ch))) fail('not_in_channel', 'Debes ser miembro de la conversación');
  return { ch, m };
}
async function react(a, p, want) {
  needScope(a, 'reactions:write');
  const { m } = await reactionTarget(a, p);
  const e = emoji.fromName(p.name);
  if (!e) fail('invalid_name', 'Emoji inválido');
  const has = !!(await db.get('SELECT 1 AS x FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [m.id, a.user.id, e]));
  if (has === want) fail(want ? 'already_reacted' : 'no_reaction', want ? 'Ya reaccionaste con ese emoji' : 'No hay esa reacción');
  try { await messages.toggleReaction(a.user, { id: m.id, emoji: e }); } catch (err) {
    if (err instanceof AppError) fail(err.code === 'too_many' ? 'too_many_reactions' : 'invalid_name', err.message);
    throw err;
  }
  return {};
}
M['reactions.add'] = { post: true, run: (a, p) => react(a, p, true) };
M['reactions.remove'] = { post: true, run: (a, p) => react(a, p, false) };
M['reactions.get'] = {
  run: async (a, p) => {
    needScope(a, 'reactions:read');
    const ch = await channelFor(a, p.channel, 'history');
    const m = await msgOf(p.timestamp || p.ts);
    if (!m || m.channel_id !== ch.id || m.deleted) fail('message_not_found', 'No existe ese mensaje');
    return { type: 'message', channel: ch.id, message: await fmt.slackMessage(await views.msgView(m)) };
  },
};

async function pin(a, p, pinned) {
  needScope(a, 'pins:write');
  const { m } = await reactionTarget(a, p);
  try { await messages.setPinned(a.user, { id: m.id, pinned }); } catch (err) {
    if (err instanceof AppError) fail('restricted_action', err.message);
    throw err;
  }
  return {};
}
M['pins.add'] = { post: true, run: (a, p) => pin(a, p, true) };
M['pins.remove'] = { post: true, run: (a, p) => pin(a, p, false) };

// ---- search (personal tokens)
M['search.messages'] = {
  run: async (a, p) => {
    if (a.user.is_bot) fail('not_allowed_token_type', 'Usa un token personal para buscar');
    needScope(a, 'search:read');
    const count = int(p.count, 20, 1, 100);
    const page = int(p.page, 1, 1, 100);
    const r = await search.query(a.user, String(p.query || ''), { limit: count, offset: (page - 1) * count, sort: p.sort === 'score' ? 'relevance' : 'timestamp' });
    const slack = await fmt.slackMessages(r.results);
    return {
      query: String(p.query || ''),
      messages: {
        total: r.total,
        matches: r.results.map((v, i) => ({ ...slack[i], channel: v.channel ? { id: v.channel.id, name: v.channel.name } : null, permalink: `${fmt.base()}/c/${v.channelId}/p/${v.parentId || v.id}` })),
        paging: { count, total: r.total, page, pages: Math.max(1, Math.ceil(r.total / count)) },
      },
    };
  },
};

// ---- files
const pendingUploads = new Map(); // id -> {userId, tokenId, filename, length, disk, size, expires}
function sweepUploads() {
  const now = Date.now();
  for (const [k, v] of pendingUploads) if (v.expires < now) { if (v.disk) storage.remove(v.disk); pendingUploads.delete(k); }
}

async function shareFiles(a, rows, p) {
  const channels = list(p.channels || p.channel_id || p.channel);
  if (!channels.length) return null;
  const ch = await channelFor(a, channels[0], 'none');
  if (!(await access.isMember(a.user, ch))) fail('not_in_channel', 'La app no es miembro de esta conversación');
  if (ch.archived) fail('is_archived', 'El canal está archivado');
  for (const f of rows) await db.run('UPDATE files SET channel_id = ? WHERE id = ? AND message_id IS NULL', [ch.id, f.id]);
  const v = await svc.post(a, { channelId: ch.id, text: p.initial_comment || '', threadTs: p.thread_ts, files: rows.map((f) => f.id) });
  return { ch, v };
}

M['files.upload'] = {
  post: true,
  multipart: true,
  run: async (a, p, req) => {
    needScope(a, 'files:write');
    const up = (req.files || [])[0];
    let row;
    try {
      if (up) {
        row = await storage.createFile({ disk: up.filename, name: p.filename || up.originalname, size: up.size, mime: p.filetype && /\//.test(p.filetype) ? p.filetype : up.mimetype, userId: a.user.id });
      } else if (p.content !== undefined) {
        const buf = Buffer.from(String(p.content));
        if (buf.length > config.MAX_UPLOAD_BYTES) fail('file_too_large', 'El archivo supera el límite');
        row = await storage.saveBuffer(buf, { name: p.filename || p.title || 'fragmento.txt', mime: 'text/plain', userId: a.user.id });
      } else fail('no_file_data', 'No llegó ningún archivo');
      const shared = await shareFiles(a, [row], p);
      return { file: fmt.fileOut(await storage.getFile(row.id), shared ? shared.ch.id : null) };
    } catch (e) {
      if (row && !(await storage.getFile(row.id))?.message_id) { await db.run('DELETE FROM files WHERE id = ? AND message_id IS NULL', [row.id]); storage.remove(row.disk); } else if (up && !row) storage.remove(up.filename);
      throw e;
    }
  },
};

M['files.getUploadURLExternal'] = {
  post: true,
  run: async (a, p) => {
    needScope(a, 'files:write');
    const length = int(p.length, 0, 0, config.MAX_UPLOAD_BYTES + 1);
    if (!p.filename) fail('invalid_arguments', 'Falta filename');
    if (!length || length > config.MAX_UPLOAD_BYTES) fail('invalid_arguments', 'Tamaño inválido (máximo 50 MB)');
    sweepUploads();
    if (pendingUploads.size > 1000) fail('ratelimited', 'Demasiadas cargas pendientes');
    const id = newId('upl');
    const secret = store.rand(24);
    pendingUploads.set(id, { userId: a.user.id, tokenId: a.token.id, secret, filename: String(p.filename).slice(0, 200), length, disk: null, size: 0, expires: Date.now() + 60 * 60e3 });
    return { upload_url: `${fmt.base()}/api/slack/upload/${id}/${secret}`, file_id: id };
  },
};

M['files.completeUploadExternal'] = {
  post: true,
  run: async (a, p) => {
    needScope(a, 'files:write');
    let items = p.files;
    if (typeof items === 'string') { try { items = JSON.parse(items); } catch { fail('invalid_arguments', 'files inválido'); } }
    if (!Array.isArray(items) || !items.length || items.length > 10) fail('invalid_arguments', 'files inválido');
    const rows = [];
    for (const it of items) {
      const up = pendingUploads.get(String(it && it.id));
      if (!up || up.userId !== a.user.id || !up.disk) fail('file_not_found', 'Ese archivo no se subió');
    }
    for (const it of items) {
      const up = pendingUploads.get(String(it.id));
      pendingUploads.delete(String(it.id));
      rows.push(await storage.createFile({ disk: up.disk, name: it.title || up.filename, size: up.size, mime: 'application/octet-stream', userId: a.user.id }));
    }
    const shared = await shareFiles(a, rows, p);
    const files = [];
    for (const r of rows) files.push(fmt.fileOut(await storage.getFile(r.id), shared ? shared.ch.id : null));
    return { files };
  },
};

// Raw upload target for files.getUploadURLExternal (the URL itself is the credential, 1 h, single use).
function uploadTarget(req, res) {
  const up = pendingUploads.get(String(req.params.id));
  if (!up || up.disk || up.expires < Date.now() || !safeEqual(String(req.params.secret), up.secret)) return res.status(404).type('text').send('not_found');
  const ct = String(req.headers['content-type'] || '');
  const finishDisk = (disk, size) => { up.disk = disk; up.size = size; res.status(200).type('text').send(`OK - ${size}`); };
  if (ct.startsWith('multipart/form-data')) {
    return storage.uploader({ maxFiles: 1 }).single('file')(req, res, (e) => {
      if (e || !req.file) { if (req.file) storage.remove(req.file.filename); return res.status(400).type('text').send('invalid_upload'); }
      if (req.file.size > up.length + 1024) { storage.remove(req.file.filename); return res.status(413).type('text').send('file_too_large'); }
      finishDisk(req.file.filename, req.file.size);
    });
  }
  storage.ensureDir();
  const disk = require('crypto').randomBytes(16).toString('hex');
  const out = fs.createWriteStream(storage.pathOf(disk));
  let size = 0; let aborted = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > Math.min(up.length + 1024, config.MAX_UPLOAD_BYTES) && !aborted) {
      aborted = true; req.unpipe(out); out.destroy(); storage.remove(disk);
      res.status(413).type('text').send('file_too_large');
    }
  });
  req.pipe(out);
  out.on('finish', () => { if (!aborted) finishDisk(disk, size); });
  out.on('error', () => { if (!aborted) { aborted = true; storage.remove(disk); res.status(500).type('text').send('upload_failed'); } });
  return undefined;
}

// ---------------------------------------------------------------- HTTP wiring
function register(ctx) {
  const { app } = ctx;
  const form = express.urlencoded({ extended: false, limit: '2mb' });

  const run = async (req, res) => {
    const name = String(req.params.method || '');
    res.setHeader('Cache-Control', 'no-store');
    const def = Object.prototype.hasOwnProperty.call(M, name) ? M[name] : null;
    if (!def) return res.status(404).json({ ok: false, error: 'unknown_method' });
    const p = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
    delete p.token;
    try {
      let a = null;
      if (def.auth !== false) {
        a = await authenticate(req, req.body);
        if (tokenLimiter(a.token.id) || (def.post && name.startsWith('chat.') && postLimiter(a.token.id))) {
          res.setHeader('Retry-After', '30');
          return res.status(429).json({ ok: false, error: 'ratelimited' });
        }
      }
      const out = (await def.run(a, p, req)) || {};
      const body = { ok: true, ...out };
      if (a) res.setHeader('X-OAuth-Scopes', [...a.scopes].join(','));
      return res.json(body);
    } catch (e) {
      if (req.files) for (const f of req.files) if (!(await db.get('SELECT 1 AS x FROM files WHERE disk = ?', [f.filename]))) storage.remove(f.filename);
      if (e instanceof svc.ApiError) {
        const extra = e.needed ? { needed: e.needed } : {};
        return res.status(200).json({ ok: false, error: e.slack, ...extra, detail: e.message });
      }
      if (e instanceof AppError) return res.status(200).json({ ok: false, error: e.code || 'invalid_arguments', detail: e.message });
      console.error(`[slack api ${name}]`, e);
      return res.status(200).json({ ok: false, error: 'internal_error' });
    }
  };
  // the base URL (host the caller used) travels in an async context: concurrent requests never mix it
  const handle = (req, res) => fmt.withBase(config.baseUrl(req), () => run(req, res));

  const maybeMultipart = (req, res, next) => {
    const def = M[req.params.method];
    if (def && def.multipart && String(req.headers['content-type'] || '').startsWith('multipart/form-data')) {
      return storage.uploader({ maxFiles: 1 }).any()(req, res, (e) => {
        if (e) return res.status(200).json({ ok: false, error: e.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'invalid_form_data' });
        next();
      });
    }
    next();
  };

  app.post('/api/slack/upload/:id/:secret', uploadTarget);
  app.all('/api/slack/:method', form, maybeMultipart, handle);
}

module.exports = { register, methods: M, pendingUploads };
