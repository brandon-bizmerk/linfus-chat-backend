// Slash commands, server side:
//  - custom app commands: POST a Slack-style form payload (signed) to the app URL with a response_url; the reply is
//    shown only to the caller (ephemeral, default) or posted in the conversation (response_type "in_channel");
//  - response_url endpoint: POST /hooks/respond/<secret> (5 uses / 30 min) — also used by interactivity;
//  - built-ins that need the server: /remove, /away, /active, /dnd (the rest run in the web client).
// Socket: commands:list -> {commands}; command:run {channelId, parentId?, command, text} -> {ok}
const crypto = require('crypto');
const express = require('express');
const db = require('../../db');
const access = require('../../core/access');
const messages = require('../../core/messages');
const conversations = require('../../core/conversations');
const rt = require('../../core/realtime');
const bus = require('../../core/bus');
const audit = require('../../core/audit');
const { AppError, limiter } = require('../../core/util');
const store = require('./store');
const svc = require('./service');
const outbound = require('./outbound');
const blocksLib = require('./blocks');
const presence = require('./presence');

const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });
const COMMAND_RE = /^\/[a-z0-9áéíóúñü_-]{1,31}$/;
const BUILTIN_SERVER = new Set(['/remove', '/away', '/active', '/dnd']);
// Names apps can't take (handled by Bizmerk itself).
const RESERVED = new Set(['/invite', '/remove', '/kick', '/leave', '/topic', '/rename', '/archive', '/msg', '/dm', '/who', '/me', '/shrug', '/collapse',
  '/expand', '/status', '/away', '/active', '/dnd', '/mute', '/search', '/shortcuts', '/apps', '/join', '/open', '/feed', '/remind', '/giphy', '/ai', '/claude',
  // Spanish names and commands of other Bizmerk features
  '/invitar', '/estado', '/ausente', '/activo', '/pausar', '/recordar', '/buscar', '/huddle', '/votacion', '/votación', '/encuesta', '/poll', '/pendientes', '/tarea', '/tareas']);

const displayName = (u) => (u && (u.display_name || u.name)) || 'Alguien';
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

// Resolve people named in command text: <@usr_x> tokens or "@Nombre" (display name / full name / email handle).
async function resolveUsers(viewer, text) {
  const ids = new Set();
  const s = String(text || '');
  for (const m of s.matchAll(/<@(usr_[a-z0-9]+)(?:\|[^>]*)?>/gi)) ids.add(m[1]);
  const plain = s.replace(/<[^>]*>/g, ' ');
  const words = plain.split(/\s+/);
  const visible = new Set(await access.visibleUserIds(viewer));
  const people = await db.all(`SELECT id, name, display_name, email FROM users WHERE deactivated = 0 AND id IN (SELECT value FROM bz_each(?))`, [JSON.stringify([...visible])]);
  const keyOf = (u) => [norm(u.display_name), norm(u.name), norm(String(u.email).split('@')[0])].filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    if (!words[i].startsWith('@') || words[i].length < 2) continue;
    let found = null;
    for (let n = Math.min(4, words.length - i); n >= 1 && !found; n--) {
      const cand = norm(words.slice(i, i + n).join(' ').slice(1)).replace(/[.,;:!?]+$/, '');
      const hits = people.filter((u) => keyOf(u).includes(cand));
      if (hits.length === 1) found = hits[0];
    }
    if (found) ids.add(found.id);
  }
  return [...ids];
}

async function memberChannel(user, channelId) {
  const ch = await access.getChannel(String(channelId || ''));
  if (!ch || !(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
  return ch;
}

// Feedback shown only to the caller, from the "Bizmerk" identity.
async function notice(user, ch, parentId, text) {
  svc.ephemeral({ userId: user.id, channelId: ch.id, parentId, fromUserId: (await svc.systemBot()).id, text });
}

// ---------- built-ins ----------
async function builtinRemove(user, ch, text, parentId) {
  if (access.isGuest(user)) throw err('Los invitados no pueden quitar personas de un canal', 'forbidden', 403);
  if (ch.type === 'dm' || ch.type === 'group') throw err('No puedes quitar personas de un mensaje directo');
  if (ch.is_default) throw err('Nadie puede salir de este canal');
  if (ch.type === 'public' && !access.isAdmin(user) && ch.created_by !== user.id) throw err('Solo quien creó el canal o un administrador puede quitar personas', 'forbidden', 403);
  const ids = (await resolveUsers(user, text)).filter((id) => id !== user.id);
  if (!ids.length) { await notice(user, ch, parentId, 'Uso: `/remove @persona` — escribe a quién quieres quitar del canal.'); return { ok: true }; }
  const removed = []; const notMember = [];
  for (const id of ids) {
    const target = await access.getUser(id);
    if (!target) continue;
    if (!(await access.isMember(target, ch))) { notMember.push(displayName(target)); continue; }
    if (access.isOwner(target) && !access.isOwner(user)) throw err('No puedes quitar a la persona dueña del espacio de trabajo', 'forbidden', 403);
    await conversations.removeMember(ch, id, { actorId: user.id });
    removed.push(id);
  }
  if (removed.length) await audit(user.id, 'channel.remove', { channelId: ch.id, userIds: removed, via: 'slash' });
  if (notMember.length) await notice(user, ch, parentId, `${notMember.join(', ')} no ${notMember.length > 1 ? 'son miembros' : 'es miembro'} de este canal.`);
  return { ok: true, removed };
}

function parseDuration(s) {
  const t = norm(s);
  if (!t) return 60;
  if (/^(off|apagar|desactivar|no|terminar|fin)$/.test(t)) return 0;
  const m = /^(\d+(?:[.,]\d+)?)\s*(m|min|mins|minuto|minutos|h|hr|hrs|hora|horas|d|dia|dias)?$/.exec(t);
  if (!m) return null;
  const n = parseFloat(m[1].replace(',', '.'));
  const unit = m[2] || 'min';
  const mins = unit.startsWith('h') ? n * 60 : unit.startsWith('d') ? n * 1440 : n;
  return Math.max(1, Math.min(Math.round(mins), 7 * 1440));
}

async function builtinDnd(user, ch, text, parentId, socket) {
  const mins = parseDuration(text);
  if (mins === null) { await notice(user, ch, parentId, 'Uso: `/dnd 30 minutos`, `/dnd 2 horas` o `/dnd off`.'); return { ok: true }; }
  const cur = await presence.get(user.id);
  if (mins === 0 || (!text.trim() && cur.dndUntil && cur.dndUntil > Date.now())) {
    await presence.setDnd(user.id, null, socket);
    await notice(user, ch, parentId, 'Las notificaciones están activadas de nuevo.');
    return { ok: true, dndUntil: null };
  }
  const until = await presence.setDnd(user.id, Date.now() + mins * 60e3, socket);
  const hhmm = new Date(until).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', timeZone: user.tz || undefined });
  await notice(user, ch, parentId, `:no_bell: Pausaste las notificaciones hasta las ${hhmm}.`);
  return { ok: true, dndUntil: until };
}

// ---------- custom commands ----------
function formBody(obj) {
  return Object.entries(obj).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
}

function channelNameFor(ch) {
  if (ch.type === 'dm') return 'directmessage';
  if (ch.type === 'group') return 'mpdm';
  if (ch.type === 'private') return ch.name || 'privategroup';
  return ch.name;
}

// Handle a JSON/text reply from an app (slash command body or response_url POST).
async function applyReply(ctx0, reply) {
  const { app, user, ch, parentId, messageId, ephemeralId } = ctx0;
  const bot = await access.getUser(app.bot_user_id);
  const r = reply && typeof reply === 'object' ? reply : { text: String(reply || '') };
  const replaceOriginal = r.replace_original === true || r.replace_original === 'true';
  const deleteOriginal = r.delete_original === true || r.delete_original === 'true';
  if (deleteOriginal) {
    if (ephemeralId) svc.deleteEphemeral(ephemeralId);
    else if (messageId) {
      const m = await db.get('SELECT id, user_id, deleted FROM messages WHERE id = ?', [messageId]);
      if (m && m.user_id === bot.id && !m.deleted) await messages.deleteMessage({ trusted: true }, { id: m.id });
    }
    return;
  }
  const text = typeof r.text === 'string' ? r.text : '';
  let stored;
  try { stored = blocksLib.combine(blocksLib.sanitizeBlocks(r.blocks), blocksLib.sanitizeAttachments(r.attachments)); } catch { stored = null; }
  if (!text.trim() && !stored) return;
  if (replaceOriginal && ephemeralId) {
    svc.ephemeral({ userId: user.id, channelId: ch.id, parentId, fromUserId: bot.id, appId: app.id, text, blocks: stored ? stored.filter((b) => b.type !== 'attachment') : null, attachments: stored ? stored.filter((b) => b.type === 'attachment') : null, replaceId: ephemeralId, profile: { appId: app.id } });
    return;
  }
  if (replaceOriginal && messageId) {
    const m = await db.get('SELECT id, user_id, deleted FROM messages WHERE id = ?', [messageId]);
    if (m && m.user_id === bot.id && !m.deleted) {
      await messages.updateMessage({ trusted: true }, { id: m.id, text: blocksLib.decodeEntities(text), blocks: stored });
      return;
    }
  }
  const threadTs = r.thread_ts ? String(r.thread_ts) : parentId;
  if (r.response_type === 'in_channel') {
    if (ch.archived) return;
    const parent = threadTs ? await db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', [threadTs, ch.id]) : null;
    await svc.withIdentity(bot.id, { appId: app.id }, () => messages.createMessage({ trusted: true }, {
      channelId: ch.id, userId: bot.id, text: blocksLib.decodeEntities(text), blocks: stored, parentId: parent ? parent.id : null,
    }));
    return;
  }
  svc.ephemeral({
    userId: user.id, channelId: ch.id, parentId: threadTs || null, fromUserId: bot.id, appId: app.id, text,
    blocks: stored ? stored.filter((b) => b.type !== 'attachment') : null, attachments: stored ? stored.filter((b) => b.type === 'attachment') : null, profile: { appId: app.id },
  });
}

async function runCustom(user, ch, cmd, text, parentId, baseUrl) {
  const app = await store.appRow(cmd.app_id);
  if (!app || app.disabled) throw err('Esta app está desactivada', 'app_disabled');
  const responseSecret = await store.createResponseUrl({ appId: app.id, userId: user.id, channelId: ch.id, parentId, command: cmd.command });
  const payload = {
    token: app.verification_token, team_id: await store.teamId(), team_domain: await store.teamDomain(), channel_id: ch.id, channel_name: channelNameFor(ch),
    user_id: user.id, user_name: String(user.email || '').split('@')[0], command: cmd.command, text: String(text || '').slice(0, 4000),
    api_app_id: app.id, is_enterprise_install: 'false', response_url: `${baseUrl}/hooks/respond/${responseSecret}`,
    trigger_id: `${Date.now()}.${crypto.randomBytes(8).toString('hex')}`, ...(parentId ? { thread_ts: parentId } : {}),
  };
  const deliveryId = await store.logDelivery({ appId: app.id, kind: 'command', eventType: cmd.command });
  const ctx0 = { app, user, ch, parentId };
  const failNotice = (code) => notice(user, ch, parentId, `\`${cmd.command}\` falló con el error "${code}".`);
  let r;
  // outgoing HTTP: this runs outside any db.tx (socket handler), so no write lock is held while the app answers
  try {
    r = await outbound.postSigned(cmd.url, app.signing_secret, formBody(payload), { contentType: 'application/x-www-form-urlencoded', timeoutMs: 3000 });
  } catch (e) {
    await store.updateDelivery(deliveryId, { status: 'failed', attempts: 1, error: e.message });
    await failNotice(e.code === 'timeout' ? 'operation_timeout' : 'dispatch_failed');
    return { ok: false };
  }
  if (r.status < 200 || r.status >= 300) {
    await store.updateDelivery(deliveryId, { status: 'failed', httpStatus: r.status, attempts: 1, error: `HTTP ${r.status}` });
    await failNotice(r.status === 404 ? 'http_service_error' : 'dispatch_failed');
    return { ok: false };
  }
  await store.updateDelivery(deliveryId, { status: 'ok', httpStatus: r.status, attempts: 1 });
  const body = r.text.trim();
  if (!body) return { ok: true };
  let reply = body;
  if (/json/i.test(String(r.headers['content-type'] || '')) || body.startsWith('{')) { try { reply = JSON.parse(body); } catch { reply = body; } }
  if (reply && typeof reply === 'object' && reply.response_type === 'in_channel' && !ch.archived && (await access.canPost(user, ch, { threadReply: !!parentId }))) {
    // Slack shows the invocation too when the answer is public
    await messages.createMessage({ user }, { channelId: ch.id, userId: user.id, text: `${cmd.command}${text ? ` ${text}` : ''}`, parentId });
  }
  await applyReply(ctx0, reply);
  return { ok: true };
}

function register(ctx) {
  const { app, on, config } = ctx;

  // Guests (clients) only get commands of apps they can see, i.e. apps that share a channel with them.
  const usableBy = async (user, c) => !access.isGuest(user) || (await access.canSeeUser(user, c.bot_user_id));
  on('commands:list', async (user) => {
    const rows = await db.all(`SELECT c.*, a.name AS app_name, a.bot_user_id FROM int_commands c JOIN int_apps a ON a.id = c.app_id
      WHERE a.deleted_at IS NULL AND a.disabled = 0 ORDER BY c.command`);
    const commands = [];
    for (const c of rows) {
      if (!(await usableBy(user, c))) continue;
      commands.push({ command: c.command, description: c.description, usageHint: c.usage_hint, appId: c.app_id, appName: c.app_name });
    }
    return { commands };
  });

  on('command:run', async (user, d, ack, socket) => {
    const command = String(d.command || '').trim().toLowerCase();
    if (!COMMAND_RE.test(command)) throw err('Comando inválido');
    const ch = await memberChannel(user, d.channelId);
    const parentId = d.parentId ? String(d.parentId).slice(0, 64) : null;
    const text = String(d.text || '').slice(0, 4000);
    if (command === '/remove') return builtinRemove(user, ch, text, parentId);
    if (command === '/away') { await presence.setAway(user.id, true, socket); await notice(user, ch, parentId, 'Tu estado ahora es *ausente*. Escribe `/active` para volver.'); return { ok: true }; }
    if (command === '/active') { await presence.setAway(user.id, false, socket); await notice(user, ch, parentId, 'Tu estado ahora es *activo*.'); return { ok: true }; }
    if (command === '/dnd') return builtinDnd(user, ch, text, parentId, socket);
    const cmd = await store.commandByName(command);
    const cmdApp = cmd ? await store.appRow(cmd.app_id) : null;
    if (!cmd || (cmdApp && !(await usableBy(user, cmdApp)))) throw err(`${command} no es un comando válido`, 'unknown_command', 404);
    const headers = socket && socket.handshake && socket.handshake.headers ? socket.handshake.headers : {};
    const baseUrl = config.baseUrl({ headers, protocol: headers['x-forwarded-proto'] === 'https' || socket?.handshake?.secure ? 'https' : 'http' });
    return runCustom(user, ch, cmd, text, parentId, baseUrl);
  }, { rateLimit: { max: 20, windowMs: 10e3 } });

  // response_url
  const respLimiter = limiter({ max: 60, windowMs: 60e3 });
  app.post('/hooks/respond/:secret', express.urlencoded({ extended: false, limit: '1mb' }), async (req, res) => {
    if (respLimiter(`ip:${req.ip}`)) return res.status(429).json({ ok: false, error: 'rate_limited' });
    const row = await store.useResponseUrl(String(req.params.secret || ''));
    if (!row) return res.status(404).json({ ok: false, error: 'expired_url' });
    let body = req.body;
    if (body && typeof body.payload === 'string') { try { body = JSON.parse(body.payload); } catch { body = null; } }
    if (!body || typeof body !== 'object') return res.status(400).json({ ok: false, error: 'invalid_payload' });
    const a = await store.appRow(row.app_id);
    const user = await access.getUser(row.user_id);
    const ch = await access.getChannel(row.channel_id);
    if (!a || a.disabled || !user || !access.isActive(user) || !ch || !(await access.canSeeChannel(user, ch))) return res.status(404).json({ ok: false, error: 'expired_url' });
    try {
      await applyReply({ app: a, user, ch, parentId: row.parent_id, messageId: row.message_id, ephemeralId: row.ephemeral_id }, body);
      return res.json({ ok: true });
    } catch (e) {
      if (e instanceof AppError) return res.status(400).json({ ok: false, error: e.code || 'invalid_payload', detail: e.message });
      console.error('[response_url]', e);
      return res.status(500).json({ ok: false, error: 'internal_error' });
    }
  });

  void bus; void rt;
}

module.exports = { register, RESERVED, COMMAND_RE, BUILTIN_SERVER, resolveUsers, applyReply, parseDuration };
