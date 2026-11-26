// Convert Bizmerk rows/views to Slack Web API shapes (users, conversations, messages) and parse Slack params.
// Ids are ours (usr_…, cnv_…); a message "ts" is the message id (thread_ts = parent message id).
const { AsyncLocalStorage } = require('async_hooks');
const db = require('../../db');
const access = require('../../core/access');
const views = require('../../core/views');
const config = require('../../config');
const { parseJson } = require('../../core/util');
const blocksLib = require('./blocks');
const emoji = require('./emoji');
const store = require('./store');

const secs = (ms) => (ms ? Math.floor(ms / 1000) : 0);
// Base URL of the current request (the host the caller used), per async context so concurrent requests never mix.
const baseCtx = new AsyncLocalStorage();
const withBase = (b, fn) => baseCtx.run({ base: b || null }, fn);
const base = () => (baseCtx.getStore() && baseCtx.getStore().base) || config.baseUrl(null);
const absUrl = (p) => (p ? `${base()}${p}` : '');

// Slack "ts"-ish values -> something messages.history understands (message id or ms timestamp).
function parseTs(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (/^msg_[a-z0-9]+$/i.test(s)) return s;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000);
  }
  return null;
}

async function slackUser(u, viewer, { email = false } = {}) {
  const pu = views.publicUser(u, viewer);
  const handle = String(u.email || '').split('@')[0] || u.id;
  const app = u.is_bot ? await store.appByBot(u.id) : null;
  const img = pu.avatarUrl ? absUrl(pu.avatarUrl) : '';
  const team = await store.teamId();
  return {
    id: u.id,
    team_id: team,
    name: u.is_bot ? (u.bot_key || handle) : handle,
    deleted: !!u.deactivated,
    real_name: u.name,
    tz: u.tz || undefined,
    is_admin: access.isAdmin(u),
    is_owner: access.isOwner(u),
    is_primary_owner: access.isOwner(u),
    is_restricted: access.isGuest(u),
    is_ultra_restricted: false,
    is_bot: !!u.is_bot,
    is_app_user: false,
    updated: secs(u.created_at),
    profile: {
      real_name: u.name,
      display_name: u.display_name || '',
      real_name_normalized: u.name,
      display_name_normalized: u.display_name || '',
      title: u.title || '',
      email: email && pu.email ? pu.email : undefined,
      status_text: pu.status ? pu.status.text : '',
      status_emoji: pu.status && pu.status.emoji ? `:${emoji.toName(pu.status.emoji)}:` : '',
      status_expiration: pu.status && pu.status.expiresAt ? secs(pu.status.expiresAt) : 0,
      image_72: img || undefined,
      image_192: img || undefined,
      ...(app ? { bot_id: `B${app.id}`, api_app_id: app.id } : {}),
      team,
    },
    ...(pu.company ? { bizmerk_company: pu.company } : {}),
  };
}

async function slackChannel(ch, viewer, { members = false } = {}) {
  const v = await views.chView(viewer, ch);
  const isDmLike = ch.type === 'dm' || ch.type === 'group';
  const out = {
    id: ch.id,
    name: isDmLike ? (ch.type === 'group' ? `mpdm-${v.members.length}` : '') : ch.name,
    is_channel: ch.type === 'public',
    is_group: ch.type === 'private',
    is_im: ch.type === 'dm',
    is_mpim: ch.type === 'group',
    is_private: ch.type !== 'public',
    created: secs(ch.created_at),
    creator: ch.created_by || '',
    is_archived: !!ch.archived,
    is_general: !!ch.is_default,
    is_member: v.isMember,
    num_members: v.memberCount,
    topic: { value: ch.topic || '', creator: '', last_set: 0 },
    purpose: { value: ch.description || '', creator: '', last_set: 0 },
    updated: ch.last_message_at || ch.created_at,
  };
  if (ch.type === 'dm') out.user = v.members.find((id) => id !== viewer.id) || viewer.id;
  if (!isDmLike) out.name_normalized = ch.name;
  if (members) out.members = v.members;
  return out;
}

function reactionsOut(map) {
  return Object.entries(map || {}).map(([e, users]) => ({ name: emoji.toName(e), users, count: users.length }));
}

// Batch-load bot identity for message views.
async function botMeta(ids) {
  if (!ids.length) return new Map();
  return new Map((await db.all('SELECT * FROM int_message_meta WHERE message_id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)])).map((r) => [r.message_id, r]));
}

async function slackMessages(list, { channel = false } = {}) {
  const meta = await botMeta(list.map((m) => m.id));
  const botCache = new Map();
  const appCache = new Map();
  const team = list.length ? await store.teamId() : null;
  const out = [];
  for (const v of list) {
    const { blocks, attachments } = blocksLib.split(v.blocks);
    const m = { type: 'message', ts: v.id, user: v.userId || undefined, text: v.text };
    if (v.subtype) m.subtype = v.subtype;
    if (channel) m.channel = v.channelId;
    let u = null;
    if (v.userId) {
      if (!botCache.has(v.userId)) botCache.set(v.userId, await access.getUser(v.userId));
      u = botCache.get(v.userId);
    }
    if (u && u.is_bot) {
      if (!appCache.has(u.id)) appCache.set(u.id, await store.appByBot(u.id));
      const app = appCache.get(u.id);
      const mm = meta.get(v.id);
      m.bot_id = app ? `B${app.id}` : `B${u.id}`;
      if (app) m.app_id = app.id;
      m.bot_profile = { id: m.bot_id, name: u.name, app_id: app ? app.id : undefined, deleted: !!u.deactivated, team_id: team };
      if (mm && mm.username) m.username = mm.username;
      if (mm && (mm.icon_emoji || mm.icon_url)) m.icons = { ...(mm.icon_emoji ? { emoji: mm.icon_emoji } : {}), ...(mm.icon_url ? { image_48: mm.icon_url } : {}) };
    }
    if (blocks.length) m.blocks = blocks;
    if (attachments.length) m.attachments = attachments;
    if (v.parentId) m.thread_ts = v.parentId;
    else if (v.replyCount) {
      m.thread_ts = v.id; m.reply_count = v.replyCount; m.reply_users = v.replyUsers; m.reply_users_count = v.replyUsers.length;
      const last = await db.get('SELECT id FROM messages WHERE parent_id = ? AND deleted = 0 ORDER BY created_at DESC, seq DESC LIMIT 1', [v.id]);
      if (last) m.latest_reply = last.id;
    }
    if (v.alsoInChannel && v.parentId) m.subtype = m.subtype || 'thread_broadcast';
    if (v.edited) m.edited = { user: v.userId, ts: String(secs(v.editedAt)) };
    const r = reactionsOut(v.reactions);
    if (r.length) m.reactions = r;
    if (v.files && v.files.length) {
      m.files = v.files.map((f) => ({
        id: f.id, name: f.name, title: f.name, mimetype: f.mime, size: f.size, original_w: f.width || undefined, original_h: f.height || undefined,
        url_private: absUrl(`/files/${f.id}`), url_private_download: absUrl(`/files/${f.id}?dl=1`),
      }));
    }
    if (v.pinned) m.pinned_to = [v.channelId];
    m.bizmerk_created_at = v.at;
    out.push(m);
  }
  return out;
}
const slackMessage = async (v, opts) => (await slackMessages([v], opts))[0];

function fileOut(f, channelId) {
  return {
    id: f.id, created: secs(f.created_at || Date.now()), name: f.name, title: f.name, mimetype: f.mime, size: f.size,
    user: f.user_id || undefined, channels: channelId ? [channelId] : [],
    url_private: absUrl(`/files/${f.id}`), url_private_download: absUrl(`/files/${f.id}?dl=1`),
  };
}

const cursorEncode = (s) => (s ? Buffer.from(`c:${s}`).toString('base64url') : '');
function cursorDecode(c) {
  if (!c) return null;
  try { const s = Buffer.from(String(c), 'base64url').toString('utf8'); return s.startsWith('c:') ? s.slice(2) : null; } catch { return null; }
}

module.exports = { withBase, parseTs, slackUser, slackChannel, slackMessages, slackMessage, fileOut, cursorEncode, cursorDecode, secs, absUrl, base, parseJson };
