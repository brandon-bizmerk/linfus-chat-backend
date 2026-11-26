// Shared operations for the Web API, MCP, webhooks, slash commands and interactivity:
// posting as an app/bot (with per-message identity), ephemeral messages, and channel access checks with scopes.
const { AsyncLocalStorage } = require('async_hooks');
const db = require('../../db');
const access = require('../../core/access');
const messages = require('../../core/messages');
const conversations = require('../../core/conversations');
const rt = require('../../core/realtime');
const bots = require('../../core/bots');
const { newId, AppError } = require('../../core/util');
const store = require('./store');
const blocksLib = require('./blocks');
const { linkNames } = require('./linknames');

// Slack-style API error (error code + optional Spanish message for our own UI).
class ApiError extends Error {
  constructor(code, message, extra = {}) { super(message || code); this.slack = code; Object.assign(this, extra); }
}
const fail = (code, message, extra) => { throw new ApiError(code, message, extra); };

// ---------- per-message bot identity ----------
// createMessage() builds the view (running views.extendMessage hooks) right after inserting the row and before the
// message is broadcast, so the identity is attached from inside that hook: the first new row authored by `userId`
// gets it. The pending identity lives in an AsyncLocalStorage context, so concurrent posts never mix identities.
const identityCtx = new AsyncLocalStorage();
function withIdentity(userId, meta, fn) {
  return identityCtx.run({ userId, meta, since: Date.now() - 5, applied: false }, fn);
}
async function applyPending(rows, out) {
  const pending = identityCtx.getStore();
  if (!pending || pending.applied) return;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.user_id !== pending.userId || r.created_at < pending.since) continue;
    if (await db.get('SELECT 1 AS x FROM int_message_meta WHERE message_id = ?', [r.id])) continue;
    if (pending.applied) return;
    pending.applied = true;
    await store.setMessageMeta(r.id, pending.meta);
    out[i].botProfile = profileOf(pending.meta);
    if (out[i].botProfile) out[i].botProfile.isBot = true;
    return;
  }
}
function profileOf(meta) {
  if (!meta) return null;
  const p = {};
  if (meta.app_id || meta.appId) p.appId = meta.app_id || meta.appId;
  if (meta.webhook_id || meta.webhookId) p.webhookId = meta.webhook_id || meta.webhookId;
  if (meta.username) p.name = meta.username;
  if (meta.icon_emoji || meta.iconEmoji) p.iconEmoji = meta.icon_emoji || meta.iconEmoji;
  if (meta.icon_url || meta.iconUrl) p.iconUrl = meta.icon_url || meta.iconUrl;
  return Object.keys(p).length ? p : null;
}
// views.extendMessage hook: adds msgView.botProfile {isBot, appId, webhookId, name, iconEmoji, iconUrl}.
// Messages are broadcast, so the app identity travels with the message: people who cannot see the bot user (clients
// outside its channels) still get the APP flag and a name, and never an anonymous "person".
async function extendMessages(out, rows) {
  await applyPending(rows, out);
  const ids = rows.filter((r, i) => !out[i].botProfile && r.user_id && r.user_id.startsWith('usr_')).map((r) => r.id);
  if (ids.length) {
    const meta = new Map((await db.all('SELECT * FROM int_message_meta WHERE message_id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)])).map((m) => [m.message_id, m]));
    out.forEach((v) => { const m = meta.get(v.id); if (m && !v.deleted) v.botProfile = profileOf(m); });
  }
  const authors = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
  if (!authors.length) return;
  const botNames = new Map((await db.all('SELECT id, COALESCE(NULLIF(display_name, \'\'), name) AS name FROM users WHERE is_bot = 1 AND id IN (SELECT value FROM bz_each(?))',
    [JSON.stringify(authors)])).map((u) => [u.id, u.name]));
  if (!botNames.size) return;
  out.forEach((v, i) => {
    const name = botNames.get(rows[i].user_id);
    if (name === undefined || v.deleted) return;
    v.botProfile = { ...(v.botProfile || {}), isBot: true, name: (v.botProfile && v.botProfile.name) || name };
  });
}

// ---------- channel access with scopes ----------
const needScope = (auth, scope) => { if (auth.scopes && !auth.scopes.has(scope)) fail('missing_scope', `Falta el permiso ${scope}`, { needed: scope }); };

/**
 * Slack-style conversation reference -> channel row or null: a conversation id, a channel name ('#general',
 * 'general', any case) among public/private channels the actor can see, or — when dm is set (posting) — a user id,
 * which opens the actor's DM with that person (bots need im:write; the DM rules of access.canDM apply).
 */
async function resolveConversationRef(auth, ref, { dm = false } = {}) {
  const raw = String(ref || '').trim();
  if (!raw) return null;
  if (/^cnv_/.test(raw)) return access.getChannel(raw);
  if (/^usr_/.test(raw)) {
    if (!dm) return null;
    if (auth.user.is_bot) needScope(auth, 'im:write');
    const target = await access.getUser(raw);
    if (!target || target.id === auth.user.id || !(await access.canDM(auth.user, [target.id]))) return null;
    try { return (await conversations.openDm(auth.user, [target.id])).channel; } catch (e) { if (e instanceof AppError) return null; throw e; }
  }
  const name = raw.replace(/^#/, '').toLowerCase();
  if (!name) return null;
  const f = access.visibleChannelsSql(auth.user, 'id');
  return (await db.get(`SELECT * FROM channels WHERE type IN ('public', 'private') AND lower(name) = ? AND ${f.sql} LIMIT 1`, [name, ...f.params])) || null;
}

/**
 * Load a conversation the actor may use. mode: 'read' (info/members), 'history', 'post'.
 * Guests and people only reach conversations they can see; bots only private/DM conversations they belong to.
 */
async function channelFor(auth, channelId, mode = 'read', { dm = false } = {}) {
  const ch = await resolveConversationRef(auth, channelId, { dm });
  if (!ch || !(await access.canSeeChannel(auth.user, ch))) fail('channel_not_found', 'Esa conversación no existe o no tienes acceso');
  const prefix = { public: 'channels', private: 'groups', dm: 'im', group: 'mpim' }[ch.type];
  if (mode === 'read') needScope(auth, `${prefix}:read`);
  if (mode === 'history') needScope(auth, `${prefix}:history`);
  return ch;
}

// ---------- posting ----------
/**
 * Post a message as the token's actor. o: {channelId, text, blocks, attachments, threadTs, replyBroadcast, username,
 * iconEmoji, iconUrl, files}. Bots need membership (or chat:write.public for public channels).
 */
async function post(auth, o) {
  needScope(auth, 'chat:write');
  const ch = await channelFor(auth, o.channelId, 'none', { dm: true });
  if (ch.archived) fail('is_archived', 'El canal está archivado');
  const blocks = blocksLib.sanitizeBlocks(o.blocks);
  const attachments = blocksLib.sanitizeAttachments(o.attachments);
  const stored = blocksLib.combine(blocks, attachments);
  let text = blocksLib.decodeEntities(o.text || '');
  if (o.linkNames) text = await linkNames(auth.user, ch, text);
  if (!text.trim() && !stored && !(o.files && o.files.length)) fail('no_text', 'El mensaje está vacío');
  const parentId = o.threadTs ? String(o.threadTs) : null;
  if (parentId) {
    const p = await db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', [parentId, ch.id]);
    if (!p) fail('thread_not_found', 'No existe ese hilo en esta conversación');
  }
  try {
    if (auth.user.is_bot) {
      const member = await access.isMember(auth.user, ch);
      if (!member) {
        if (!(ch.type === 'public' && auth.scopes.has('chat:write.public'))) fail('not_in_channel', 'La app no es miembro de esta conversación. Invítala con /invite');
      }
      const custom = auth.scopes.has('chat:write.customize') || o.trustedIdentity;
      const meta = {
        appId: auth.app ? auth.app.id : null, webhookId: o.webhookId || null,
        username: custom ? String(o.username || '').trim().slice(0, 80) : '',
        iconEmoji: custom ? String(o.iconEmoji || '').trim().slice(0, 64) : '',
        iconUrl: custom ? blocksLib.safeUrl(o.iconUrl, 2000) : '',
      };
      const hasMeta = meta.appId || meta.webhookId || meta.username || meta.iconEmoji || meta.iconUrl;
      const send = () => messages.createMessage({ trusted: true }, {
        channelId: ch.id, userId: auth.user.id, text, blocks: stored, parentId, alsoInChannel: !!o.replyBroadcast, files: o.files || [],
        subtype: o.subtype || null,
      });
      return await (hasMeta ? withIdentity(auth.user.id, meta, send) : send());
    }
    return await messages.createMessage({ user: auth.user }, {
      channelId: ch.id, userId: auth.user.id, text, blocks: stored, parentId, alsoInChannel: !!o.replyBroadcast, files: o.files || [],
      subtype: o.subtype === 'me_message' ? 'me_message' : null,
    });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e instanceof AppError) {
      const map = { not_member: 'not_in_channel', archived: 'is_archived', posting_restricted: 'restricted_action', bad_parent: 'thread_not_found', empty: 'no_text', too_large: 'msg_too_long', bad_blocks: 'invalid_blocks', invalid_blocks: 'invalid_blocks', bad_file: 'file_not_found' };
      fail(map[e.code] || 'invalid_arguments', e.message);
    }
    throw e;
  }
}

// ---------- ephemeral messages (never stored; delivered to one person) ----------
// In memory only (no database): ephemeral / deleteEphemeral / getEphemeral stay synchronous.
const ephemerals = new Map(); // id -> {appId, userId, channelId, parentId, blocks, botUserId, expires}
function sweepEphemerals() { const now = Date.now(); for (const [k, v] of ephemerals) if (v.expires < now) ephemerals.delete(k); }

/**
 * Send an ephemeral message to `userId` in a conversation. fromUserId = the bot (or null for the system identity).
 * Returns the ephemeral id. replaceId re-renders an existing ephemeral (response_url replace_original).
 */
function ephemeral({ userId, channelId, parentId = null, fromUserId = null, appId = null, text = '', blocks = null, attachments = null, replaceId = null, profile = null }) {
  const b = blocksLib.combine(blocksLib.sanitizeBlocks(blocks), blocksLib.sanitizeAttachments(attachments));
  const id = replaceId || newId('eph');
  if (ephemerals.size > 5000) sweepEphemerals();
  ephemerals.set(id, { appId, userId, channelId, parentId, blocks: b, botUserId: fromUserId, expires: Date.now() + 30 * 60e3 });
  rt.toUser(userId, 'message:ephemeral', {
    id, channelId, parentId: parentId || null, userId: fromUserId, text: blocksLib.decodeEntities(text || ''), blocks: b, at: Date.now(),
    ephemeral: true, replace: !!replaceId, ...(profile ? { botProfile: profile } : {}),
  });
  return id;
}
function deleteEphemeral(id) {
  const e = ephemerals.get(id);
  if (!e) return false;
  ephemerals.delete(id);
  rt.toUser(e.userId, 'message:ephemeral:delete', { id, channelId: e.channelId });
  return true;
}
const getEphemeral = (id) => { const e = ephemerals.get(String(id || '')); return e && e.expires > Date.now() ? e : null; };

// The "Bizmerk" system identity for command feedback, and the shared bot behind plain webhooks (async: bots.ensure).
const systemBot = async () => bots.ensure('bizmerk', { name: 'Bizmerk', title: 'Mensajes del sistema' });
const webhookBot = async () => bots.ensure('incoming-webhook', { name: 'Webhook entrante', title: 'Mensajes de integraciones externas' });

module.exports = {
  ApiError, fail, needScope, resolveConversationRef, channelFor, post, ephemeral, deleteEphemeral, getEphemeral, withIdentity, extendMessages, profileOf, systemBot, webhookBot,
};
